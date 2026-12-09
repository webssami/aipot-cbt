-- =====================================================================
-- AIPOT 모의고사 CBT  |  SQL 9  연도·기수를 "관리자가 회차에 지정"하는 방식으로 변경
-- 01 ~ 08번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전합니다)
--
-- 바뀌는 것
--   exams 표에 cohort_year(연도), cohort_no(기수) 칸 추가 → 관리자가 회차를 만들거나 수정할 때 지정합니다.
--   응시자는 연도·기수를 고르지 않고, 회차에 지정된 값을 보기만 합니다.
--   start_exam 은 다시 이름·이메일 두 가지만 받고, 응시 기록의 연도·기수는 회차 값을 그대로 복사해 저장합니다.
--   회차 목록 함수 3개가 연도·기수를 함께 돌려줍니다.
--   ※ 8번에서 응시자가 직접 고른 기존 기록은 그대로 유지됩니다.
-- =====================================================================

alter table public.exams add column if not exists cohort_year smallint;
alter table public.exams add column if not exists cohort_no   smallint;
alter table public.exams drop constraint if exists exams_cohort_check;
alter table public.exams add constraint exams_cohort_check check (
  (cohort_year is null and cohort_no is null)
  or (cohort_year is not null and cohort_no is not null
      and cohort_year between 2000 and 2100 and cohort_no between 1 and 99)
);

-- 이미 응시 기록이 있는 회차에 연도·기수를 지정/수정하면 그 회차의 응시 기록에도 같이 반영합니다.
create or replace function public._sync_exam_cohort()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.submissions
     set cohort_year = new.cohort_year, cohort_no = new.cohort_no
   where exam_id = new.id;
  return new;
end;
$$;
drop trigger if exists exams_sync_cohort on public.exams;
create trigger exams_sync_cohort
  after update of cohort_year, cohort_no on public.exams
  for each row
  when (old.cohort_year is distinct from new.cohort_year or old.cohort_no is distinct from new.cohort_no)
  execute function public._sync_exam_cohort();
revoke execute on function public._sync_exam_cohort() from public, anon, authenticated;

drop function if exists public.start_exam(uuid, text, text, integer, integer);
drop function if exists public.start_exam(uuid, text, text);
drop function if exists public.get_active_exams();
drop function if exists public.get_released_exams();
drop function if exists public.admin_exam_summary();

create function public.start_exam(p_exam_id uuid, p_name text, p_email text)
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
  insert into public.submissions (exam_id, name, email, cohort_year, cohort_no, ends_at)
  values (p_exam_id, v_name, v_email, v_exam.cohort_year, v_exam.cohort_no, now() + make_interval(secs => v_seconds))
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


create function public.get_active_exams()
returns table (
  id                  uuid,
  title               text,
  exam_date           date,
  minutes_per_question numeric,
  question_count      integer,
  time_limit_minutes  numeric,
  level               smallint,
  cohort_year         smallint,
  cohort_no           smallint
)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date, e.minutes_per_question,
         count(q.id)::int,
         round(count(q.id) * e.minutes_per_question, 1),
         e.level, e.cohort_year, e.cohort_no
    from public.exams e
    left join public.questions q on q.exam_id = e.id
   where e.is_active
   group by e.id
   order by e.exam_date desc, e.created_at desc;
$$;

create function public.get_released_exams()
returns table (id uuid, title text, exam_date date, level smallint, cohort_year smallint, cohort_no smallint)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date, e.level, e.cohort_year, e.cohort_no
    from public.exams e
   where e.answers_open
      or (now() at time zone 'Asia/Seoul')::date > e.exam_date
   order by e.exam_date desc;
$$;

create function public.admin_exam_summary()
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
  submission_count     integer,
  level                smallint,
  cohort_year          smallint,
  cohort_no            smallint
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
         (select count(*)::int from public.submissions s where s.exam_id = e.id),
         e.level, e.cohort_year, e.cohort_no
    from public.exams e
   order by e.exam_date desc, e.created_at desc;
end;
$$;


revoke execute on function public.start_exam(uuid, text, text) from public;
revoke execute on function public.get_active_exams()    from public;
revoke execute on function public.get_released_exams()  from public;
revoke execute on function public.admin_exam_summary()  from public;
grant execute on function public.start_exam(uuid, text, text) to anon, authenticated;
grant execute on function public.get_active_exams()    to anon, authenticated;
grant execute on function public.get_released_exams()  to anon, authenticated;
grant execute on function public.admin_exam_summary()  to authenticated;
