-- =====================================================================
-- AIPOT 2급 모의고사 CBT  |  SQL 6  주관식(단답형) 문제 추가
-- 01 ~ 05번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전하고, 기존 문제·응시 기록은 그대로 유지됩니다)
--
-- 바뀌는 것
--   questions 표   : q_type('choice' 객관식 / 'short' 주관식), accepted_answers(인정하는 정답들) 칸 추가
--                    주관식은 보기 없이(choices = []), 정답 번호도 없이(answer = null) 저장합니다.
--   채점 규칙(주관식): 학생 답과 "인정하는 정답" 중 하나가 같으면 정답
--                    · 띄어쓰기, 영문 대소문자는 구분하지 않습니다.  예) "프롬프트 엔지니어링" = "프롬프트엔지니어링", "ai" = "AI"
--                    · 정답은 문제마다 최대 10개까지 등록할 수 있습니다. (예: "인공지능", "AI")
--   함수 수정       : 답안 형식 검사, 채점, 시험 문제 불러오기(정답은 내려주지 않음), 내 결과 확인, 전체 재채점
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) questions 표 확장
-- ---------------------------------------------------------------------
alter table public.questions add column if not exists q_type text not null default 'choice';
alter table public.questions add column if not exists accepted_answers text[] not null default '{}';

-- 객관식 전용이던 제한(보기 4개, 정답 1~4, 정답 필수)을 풀고, 유형별 규칙 하나로 합칩니다.
alter table public.questions drop constraint if exists questions_choices_check;
alter table public.questions drop constraint if exists questions_answer_check;
alter table public.questions alter column answer drop not null;
alter table public.questions drop constraint if exists questions_type_check;
alter table public.questions add constraint questions_type_check check (
  (q_type = 'choice'
     and jsonb_typeof(choices) = 'array' and jsonb_array_length(choices) = 4
     and answer between 1 and 4)
  or
  (q_type = 'short'
     and answer is null
     and cardinality(accepted_answers) between 1 and 10)
);

-- ---------------------------------------------------------------------
-- 2) [내부용] 주관식 비교용 글자 정리: 유니코드 정리 + 소문자 + 공백 모두 제거
--    ※ 관리자 화면(admin.js 의 normAnswer)과 같은 규칙입니다. 한쪽만 바꾸지 마세요.
-- ---------------------------------------------------------------------
create or replace function public._norm_answer(p text)
returns text
language sql
immutable
set search_path = public
as $$
  select lower(regexp_replace(normalize(coalesce(p, ''), NFC), '[ \t\r\n 　​﻿]+', '', 'g'));
$$;

-- ---------------------------------------------------------------------
-- 3) [내부용] 한 문제의 정답 여부 (객관식/주관식 공통)
--    p_ans : 응시자 답안 전체 {"1":2,"2":"프롬프트","3":null ...}
-- ---------------------------------------------------------------------
create or replace function public._is_correct(
  p_type     text,
  p_answer   integer,
  p_accepted text[],
  p_q_no     integer,
  p_ans      jsonb
)
returns boolean
language sql
stable
set search_path = public
as $$
  select case
    when p_type = 'short' then
      public._norm_answer(p_ans ->> p_q_no::text) <> ''
      and public._norm_answer(p_ans ->> p_q_no::text)
          in (select public._norm_answer(x) from unnest(p_accepted) as x)
    else
      coalesce((p_ans ->> p_q_no::text) = p_answer::text, false)
  end;
$$;

-- ---------------------------------------------------------------------
-- 4) [내부용] 답안 형식 검사: 보기 번호(1~4) / 글자(200자 이하) / null
-- ---------------------------------------------------------------------
create or replace function public._valid_answers(p jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select case
    when p is null or jsonb_typeof(p) <> 'object' then false
    when length(p::text) > 100000 then false
    else coalesce((
      select bool_and(
        e.key ~ '^[0-9]{1,4}$'
        and (
          jsonb_typeof(e.value) = 'null'
          or (jsonb_typeof(e.value) = 'number' and e.value::text ~ '^[1-4]$')
          or (jsonb_typeof(e.value) = 'string' and char_length(e.value #>> '{}') <= 200)
        )
      )
      from jsonb_each(p) e
    ), true)
  end;
$$;

-- ---------------------------------------------------------------------
-- 5) [내부용] 채점하고 제출 처리 (주관식 반영)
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
    coalesce(sum(case when public._is_correct(q.q_type, q.answer, q.accepted_answers, q.q_no, p_answers) then q.score else 0 end), 0),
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
-- 6) 시험 문제 불러오기: 문제 유형(q_type)을 함께 내려줌. 정답/인정 답안/배점/해설은 계속 내려주지 않음
-- ---------------------------------------------------------------------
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
               'q_type',   q.q_type,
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

-- ---------------------------------------------------------------------
-- 7) 내 결과 확인: 주관식은 내가 쓴 답(my_text)과 인정 정답들(accepted_answers)을 함께 돌려줌
--    (답안이 공개되기 전에는 이전처럼 점수만 돌려줍니다)
-- ---------------------------------------------------------------------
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
             q.q_type,
             q.question,
             q.passage,
             q.images,
             q.choices,
             case when q.q_type = 'choice' and (v_sub.answers ->> q.q_no::text) ~ '^[1-4]$'
                  then (v_sub.answers ->> q.q_no::text)::int end                        as my_answer,
             case when q.q_type = 'short'
                  then nullif(btrim(v_sub.answers ->> q.q_no::text), '') end             as my_text,
             q.answer                                                                    as correct_answer,
             q.accepted_answers,
             public._is_correct(q.q_type, q.answer, q.accepted_answers, q.q_no, v_sub.answers) as is_correct,
             case when public._is_correct(q.q_type, q.answer, q.accepted_answers, q.q_no, v_sub.answers)
                  then q.score else 0 end                                                as score_earned,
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

-- ---------------------------------------------------------------------
-- 8) 전체 재채점 (주관식 반영)
-- ---------------------------------------------------------------------
create or replace function public.admin_regrade_exam(p_exam_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;

  with upd as (
    update public.submissions s
       set total_score = (
             select coalesce(sum(case when public._is_correct(q.q_type, q.answer, q.accepted_answers, q.q_no, s.answers) then q.score else 0 end), 0)
               from public.questions q
              where q.exam_id = s.exam_id),
           max_score = (
             select coalesce(sum(q.score), 0)
               from public.questions q
              where q.exam_id = s.exam_id)
     where s.exam_id = p_exam_id
       and s.submitted_at is not null
    returning 1
  )
  select count(*)::int into n from upd;

  return n;
end;
$$;

-- ---------------------------------------------------------------------
-- 9) 실행 권한: 내부용 함수는 아무도 직접 실행할 수 없게 막기
--    (기존 함수는 create or replace 로 기존 권한이 그대로 유지됩니다)
-- ---------------------------------------------------------------------
revoke execute on function public._norm_answer(text)                                   from public, anon, authenticated;
revoke execute on function public._is_correct(text, integer, text[], integer, jsonb)   from public, anon, authenticated;
