-- =====================================================================
-- AIPOT 2급 모의고사 CBT  |  SQL 2/4  함수(RPC)
-- 반드시 01_tables_security.sql 실행 "후에" 실행하세요.
--
-- 오류 코드 (화면에서 안내 문구로 바꿔 보여주면 됩니다)
--   INVALID_NAME / INVALID_EMAIL         이름·이메일 형식 오류
--   EXAM_NOT_ACTIVE                      활성화되지 않은 회차
--   NO_QUESTIONS                         문제가 없는 회차
--   ALREADY_SUBMITTED                    이미 제출한 응시자
--   EMAIL_USED_BY_OTHER_NAME             같은 이메일로 다른 이름이 이미 시작함
--   INVALID_SUBMISSION                   응시 정보(토큰) 불일치
--   TIME_OVER                            제한시간이 지남
--   INVALID_ANSWERS / CANNOT_SAVE        답안 형식 오류 / 저장 불가
--   NOT_FOUND / NOT_SUBMITTED            결과 조회 시 기록 없음 / 미제출
--   FORBIDDEN                            관리자가 아님
--
-- 시간 규칙: 제한시간 = 문제 수 x minutes_per_question(분)
--            종료 후 2분(통신 지연 여유)까지만 제출 답안을 인정,
--            그 이후는 서버에 임시저장된 답안으로 채점합니다.
-- =====================================================================

-- ---------------------------------------------------------------------
-- [내부용] 답안 형식 검사: {"1":2,"2":null,"3":4} 처럼 보기는 1~4 또는 null
-- ---------------------------------------------------------------------
create or replace function public._valid_answers(p jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case
    when p is null or jsonb_typeof(p) <> 'object' then false
    when length(p::text) > 20000 then false
    else coalesce((
      select bool_and(
        e.key ~ '^[0-9]{1,4}$'
        and (jsonb_typeof(e.value) = 'null'
             or (jsonb_typeof(e.value) = 'number' and e.value::text ~ '^[1-4]$'))
      )
      from jsonb_each(p) e
    ), true)
  end;
$$;

-- ---------------------------------------------------------------------
-- [내부용] 채점하고 제출 처리
-- ---------------------------------------------------------------------
create or replace function public._grade_submission(p_sub_id uuid, p_answers jsonb, p_auto boolean)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_exam_id uuid;
  v_total   numeric;
  v_max     numeric;
begin
  select s.exam_id into v_exam_id from public.submissions s where s.id = p_sub_id;

  select
    coalesce(sum(case when (p_answers ->> q.q_no::text) = q.answer::text then q.score else 0 end), 0),
    coalesce(sum(q.score), 0)
  into v_total, v_max
  from public.questions q
  where q.exam_id = v_exam_id;

  update public.submissions
     set answers        = coalesce(p_answers, '{}'::jsonb),
         submitted_at   = now(),
         total_score    = v_total,
         max_score      = v_max,
         auto_submitted = p_auto
   where id = p_sub_id;

  return json_build_object('total_score', v_total, 'max_score', v_max);
end;
$$;

-- ---------------------------------------------------------------------
-- [내부용] 시간이 지났는데 제출 안 한 응시 기록을 자동 제출 처리
-- ---------------------------------------------------------------------
create or replace function public._finalize_if_expired(p_sub_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ans jsonb;
begin
  select s.answers into v_ans
    from public.submissions s
   where s.id = p_sub_id
     and s.submitted_at is null
     and s.ends_at + interval '2 minutes' < now();
  if found then
    perform public._grade_submission(p_sub_id, v_ans, true);
  end if;
end;
$$;

-- =====================================================================
-- 학생(응시자)용 함수
-- =====================================================================

-- 1) 응시 가능한 회차 목록 (활성화된 회차만)
create or replace function public.get_active_exams()
returns table (
  id                  uuid,
  title               text,
  exam_date           date,
  minutes_per_question numeric,
  question_count      integer,
  time_limit_minutes  numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date, e.minutes_per_question,
         count(q.id)::int,
         round(count(q.id) * e.minutes_per_question, 1)
    from public.exams e
    left join public.questions q on q.exam_id = e.id
   where e.is_active
   group by e.id
   order by e.exam_date desc, e.created_at desc;
$$;

-- 2) 결과 확인 화면에 보여줄 회차 목록 (답안이 공개된 회차)
--    공개 조건: 관리자가 답안 공개를 켰거나, 시험일 다음날(한국 시간) 0시 이후
create or replace function public.get_released_exams()
returns table (id uuid, title text, exam_date date)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date
    from public.exams e
   where e.answers_open
      or (now() at time zone 'Asia/Seoul')::date > e.exam_date
   order by e.exam_date desc;
$$;

-- 3) 시험 시작 (이름+이메일). 같은 사람이 이어서 시작하면 이어 풀기.
create or replace function public.start_exam(p_exam_id uuid, p_name text, p_email text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_exam    public.exams%rowtype;
  v_sub     public.submissions%rowtype;
  v_count   integer;
  v_seconds integer;
  v_name    text := btrim(coalesce(p_name, ''));
  v_email   text := lower(btrim(coalesce(p_email, '')));
begin
  if v_name = '' or char_length(v_name) > 50 then
    raise exception 'INVALID_NAME';
  end if;
  if char_length(v_email) > 100 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'INVALID_EMAIL';
  end if;

  select * into v_exam from public.exams where id = p_exam_id and is_active;
  if not found then
    raise exception 'EXAM_NOT_ACTIVE';
  end if;

  select count(*) into v_count from public.questions where exam_id = p_exam_id;
  if v_count = 0 then
    raise exception 'NO_QUESTIONS';
  end if;

  -- 제한시간(초) = 문제 수 x 문제당 시간(분) x 60
  v_seconds := round(v_count * v_exam.minutes_per_question * 60);

  -- 처음 응시하면 기록 생성, 이미 있으면 아무 것도 안 함(동시 클릭에도 안전)
  insert into public.submissions (exam_id, name, email, ends_at)
  values (p_exam_id, v_name, v_email, now() + make_interval(secs => v_seconds))
  on conflict (exam_id, email) do nothing;

  select * into v_sub from public.submissions
   where exam_id = p_exam_id and email = v_email;

  if lower(v_sub.name) <> lower(v_name) then
    raise exception 'EMAIL_USED_BY_OTHER_NAME';
  end if;

  perform public._finalize_if_expired(v_sub.id);
  select * into v_sub from public.submissions where id = v_sub.id;

  if v_sub.submitted_at is not null then
    raise exception 'ALREADY_SUBMITTED';
  end if;

  return json_build_object(
    'submission_id',      v_sub.id,
    'token',              v_sub.token,
    'started_at',         v_sub.started_at,
    'ends_at',            v_sub.ends_at,
    'server_now',         now(),
    'question_count',     v_count,
    'time_limit_minutes', round(v_count * v_exam.minutes_per_question, 1),
    'answers',            v_sub.answers
  );
end;
$$;

-- 4) 시험 문제 불러오기 (정답/배점/해설은 포함하지 않음)
create or replace function public.get_exam_questions(p_submission_id uuid, p_token uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub public.submissions%rowtype;
begin
  select * into v_sub from public.submissions
   where id = p_submission_id and token = p_token;
  if not found then
    raise exception 'INVALID_SUBMISSION';
  end if;

  perform public._finalize_if_expired(v_sub.id);
  select * into v_sub from public.submissions where id = v_sub.id;

  if v_sub.submitted_at is not null then
    raise exception 'ALREADY_SUBMITTED';
  end if;

  return json_build_object(
    'server_now', now(),
    'ends_at',    v_sub.ends_at,
    'exam_title', (select e.title from public.exams e where e.id = v_sub.exam_id),
    'answers',    v_sub.answers,
    'questions',  (
      select coalesce(json_agg(json_build_object(
               'q_no',     q.q_no,
               'question', q.question,
               'passage',  q.passage,
               'images',   q.images,
               'choices',  q.choices
             ) order by q.q_no), '[]'::json)
        from public.questions q
       where q.exam_id = v_sub.exam_id
    )
  );
end;
$$;

-- 5) 선택한 답 임시저장 (선택할 때마다 호출. 새로고침/접속 끊김 대비)
create or replace function public.save_progress(p_submission_id uuid, p_token uuid, p_answers jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public._valid_answers(p_answers) then
    raise exception 'INVALID_ANSWERS';
  end if;

  update public.submissions
     set answers = p_answers
   where id = p_submission_id
     and token = p_token
     and submitted_at is null
     and now() <= ends_at + interval '2 minutes';

  if not found then
    raise exception 'CANNOT_SAVE';
  end if;
end;
$$;

-- 6) 제출 + 채점 (점수만 돌려줌. 문제별 정답은 알려주지 않음)
create or replace function public.submit_exam(
  p_submission_id uuid,
  p_token         uuid,
  p_answers       jsonb,
  p_auto          boolean default false
)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_sub     public.submissions%rowtype;
  v_answers jsonb;
  v_late    boolean;
begin
  select * into v_sub from public.submissions
   where id = p_submission_id and token = p_token
   for update;
  if not found then
    raise exception 'INVALID_SUBMISSION';
  end if;

  -- 이미 제출했다면(중복 클릭 등) 기존 점수를 그대로 돌려줌
  if v_sub.submitted_at is not null then
    return json_build_object('total_score', v_sub.total_score, 'max_score', v_sub.max_score, 'already', true);
  end if;

  v_late := now() > v_sub.ends_at + interval '2 minutes';
  if v_late then
    v_answers := v_sub.answers;           -- 시간 초과: 서버에 저장된 답안으로 채점
  else
    if not public._valid_answers(p_answers) then
      raise exception 'INVALID_ANSWERS';
    end if;
    v_answers := p_answers;
  end if;

  return public._grade_submission(v_sub.id, v_answers, coalesce(p_auto, false) or v_late);
end;
$$;

-- 7) 내 결과 확인 (시험 다음날~): 이름+이메일이 일치하고 답안이 공개된 경우에만 상세 반환
create or replace function public.get_my_result(p_exam_id uuid, p_name text, p_email text)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_exam     public.exams%rowtype;
  v_sub      public.submissions%rowtype;
  v_released boolean;
  v_items    json;
begin
  select * into v_exam from public.exams where id = p_exam_id;
  if not found then
    raise exception 'NOT_FOUND';
  end if;

  select * into v_sub from public.submissions
   where exam_id = p_exam_id
     and email = lower(btrim(coalesce(p_email, '')))
     and lower(name) = lower(btrim(coalesce(p_name, '')));
  if not found then
    raise exception 'NOT_FOUND';
  end if;

  perform public._finalize_if_expired(v_sub.id);
  select * into v_sub from public.submissions where id = v_sub.id;
  if v_sub.submitted_at is null then
    raise exception 'NOT_SUBMITTED';
  end if;

  v_released := v_exam.answers_open
                or (now() at time zone 'Asia/Seoul')::date > v_exam.exam_date;

  if not v_released then
    return json_build_object(
      'released', false,
      'exam_title', v_exam.title,
      'name', v_sub.name,
      'total_score', v_sub.total_score,
      'max_score', v_sub.max_score
    );
  end if;

  select coalesce(json_agg(row_to_json(t) order by t.q_no), '[]'::json)
    into v_items
    from (
      select q.q_no,
             q.question,
             q.passage,
             q.images,
             q.choices,
             case when (v_sub.answers ->> q.q_no::text) ~ '^[1-4]$'
                  then (v_sub.answers ->> q.q_no::text)::int end            as my_answer,
             q.answer                                                        as correct_answer,
             coalesce((v_sub.answers ->> q.q_no::text) = q.answer::text, false) as is_correct,
             case when (v_sub.answers ->> q.q_no::text) = q.answer::text
                  then q.score else 0 end                                    as score_earned,
             q.score,
             q.explanation
        from public.questions q
       where q.exam_id = p_exam_id
    ) t;

  return json_build_object(
    'released', true,
    'exam_title', v_exam.title,
    'name', v_sub.name,
    'total_score', v_sub.total_score,
    'max_score', v_sub.max_score,
    'items', v_items
  );
end;
$$;

-- =====================================================================
-- 관리자용 함수 (관리자가 아니면 FORBIDDEN)
-- =====================================================================

-- 회차 목록 + 문제 수 + 제한시간 + 배점 합계 + 응시자 수
create or replace function public.admin_exam_summary()
returns table (
  id                   uuid,
  title                text,
  exam_date            date,
  minutes_per_question numeric,
  is_active            boolean,
  answers_open         boolean,
  question_count       integer,
  total_score          numeric,
  time_limit_minutes   numeric,
  submission_count     integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  return query
  select e.id, e.title, e.exam_date, e.minutes_per_question, e.is_active, e.answers_open,
         (select count(*)::int from public.questions q where q.exam_id = e.id),
         (select coalesce(sum(q.score), 0) from public.questions q where q.exam_id = e.id),
         round((select count(*) from public.questions q where q.exam_id = e.id) * e.minutes_per_question, 1),
         (select count(*)::int from public.submissions s where s.exam_id = e.id)
    from public.exams e
   order by e.exam_date desc, e.created_at desc;
end;
$$;

-- 문제 순서 바꾸기: 원하는 순서대로 문제 id 배열을 넘기면 1,2,3... 번호가 다시 매겨짐
create or replace function public.admin_reorder_questions(p_exam_id uuid, p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  update public.questions q
     set q_no = t.ord::int
    from unnest(p_ids) with ordinality as t(qid, ord)
   where q.id = t.qid
     and q.exam_id = p_exam_id;
end;
$$;

-- 문제를 삭제한 뒤 번호를 1부터 빈틈없이 다시 매기기
create or replace function public.admin_renumber_questions(p_exam_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  update public.questions q
     set q_no = r.rn
    from (
      select x.id, (row_number() over (order by x.q_no))::int as rn
        from public.questions x
       where x.exam_id = p_exam_id
    ) r
   where q.id = r.id;
end;
$$;

-- 시간이 지났는데 제출하지 않은 응시자를 자동 제출 처리 (응시자 목록 열기 전에 호출)
create or replace function public.admin_finalize_expired(p_exam_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  n integer := 0;
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  for r in
    select s.id, s.answers
      from public.submissions s
     where s.exam_id = p_exam_id
       and s.submitted_at is null
       and s.ends_at + interval '2 minutes' < now()
  loop
    perform public._grade_submission(r.id, r.answers, true);
    n := n + 1;
  end loop;

  return n;
end;
$$;

-- =====================================================================
-- 함수 실행 권한 정리
--  1) 먼저 모든 함수의 실행 권한을 회수하고
--  2) 필요한 함수만 다시 열어 줍니다. ( _ 로 시작하는 내부용 함수는 아무도 직접 실행 불가 )
-- =====================================================================
revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function public.is_admin()                                         to anon, authenticated;

-- 학생용 (로그인 없이 사용)
grant execute on function public.get_active_exams()                                 to anon, authenticated;
grant execute on function public.get_released_exams()                               to anon, authenticated;
grant execute on function public.start_exam(uuid, text, text)                       to anon, authenticated;
grant execute on function public.get_exam_questions(uuid, uuid)                     to anon, authenticated;
grant execute on function public.save_progress(uuid, uuid, jsonb)                   to anon, authenticated;
grant execute on function public.submit_exam(uuid, uuid, jsonb, boolean)            to anon, authenticated;
grant execute on function public.get_my_result(uuid, text, text)                    to anon, authenticated;

-- 관리자용 (로그인한 사용자만 호출 가능, 함수 안에서 한 번 더 관리자 확인)
grant execute on function public.admin_exam_summary()                               to authenticated;
grant execute on function public.admin_reorder_questions(uuid, uuid[])              to authenticated;
grant execute on function public.admin_renumber_questions(uuid)                     to authenticated;
grant execute on function public.admin_finalize_expired(uuid)                       to authenticated;
