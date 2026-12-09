-- =====================================================================
-- AIPOT 모의고사 CBT  |  SQL 10  연도·기수를 "관리자가 따로 선택"하는 방식으로 변경
-- 01 ~ 09번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전합니다)
--
-- 바뀌는 것
--   app_settings 표(한 줄짜리 설정): 관리자가 선택한 "현재 연도·기수"를 저장
--   get_current_cohort()  : 학생 화면 맨 위에 보여 줄 연도·기수 (누구나 읽기)
--   admin_set_cohort()    : 관리자만 연도·기수를 바꿀 수 있음
--   start_exam            : 학생이 시험을 시작하는 순간의 "현재 연도·기수"가 응시 기록에 저장됨
--   9번에서 만든 "회차별 연도·기수" 칸과 동기화 장치는 삭제합니다. (이미 저장된 응시 기록의 연도·기수는 그대로 유지)
-- =====================================================================

create table if not exists public.app_settings (
  id          integer primary key check (id = 1),
  cohort_year smallint,
  cohort_no   smallint,
  updated_at  timestamptz not null default now(),
  constraint app_settings_cohort_check check (
    (cohort_year is null and cohort_no is null)
    or (cohort_year is not null and cohort_no is not null
        and cohort_year between 2000 and 2100 and cohort_no between 1 and 99)
  )
);
insert into public.app_settings (id) values (1) on conflict (id) do nothing;

alter table public.app_settings enable row level security;
drop policy if exists "admin full access" on public.app_settings;
create policy "admin full access" on public.app_settings
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.app_settings from public, anon, authenticated;
grant select, insert, update on public.app_settings to authenticated;

-- 9번에서 만든 회차별 연도·기수 제거
drop trigger  if exists exams_sync_cohort on public.exams;
drop function if exists public._sync_exam_cohort();
drop function if exists public.start_exam(uuid, text, text);
drop function if exists public.get_active_exams();
drop function if exists public.get_released_exams();
drop function if exists public.admin_exam_summary();
alter table public.exams drop constraint if exists exams_cohort_check;
alter table public.exams drop column if exists cohort_year;
alter table public.exams drop column if exists cohort_no;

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
  v_year    smallint;
  v_no      smallint;
begin
  if v_name = '' or char_length(v_name) > 50 then
    raise exception 'INVALID_NAME';
  end if;
  if char_length(v_email) > 100 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'INVALID_EMAIL';
  end if;

  select cohort_year, cohort_no into v_year, v_no from public.app_settings where id = 1;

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
  values (p_exam_id, v_name, v_email, v_year, v_no, now() + make_interval(secs => v_seconds))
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
  level               smallint
)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date, e.minutes_per_question,
         count(q.id)::int,
         round(count(q.id) * e.minutes_per_question, 1),
         e.level
    from public.exams e
    left join public.questions q on q.exam_id = e.id
   where e.is_active
   group by e.id
   order by e.exam_date desc, e.created_at desc;
$$;

create function public.get_released_exams()
returns table (id uuid, title text, exam_date date, level smallint)
language sql
stable
security definer
set search_path = public
as $$
  select e.id, e.title, e.exam_date, e.level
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
  level                smallint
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
         e.level
    from public.exams e
   order by e.exam_date desc, e.created_at desc;
end;
$$;


-- 학생 화면 맨 위에 보여 줄 현재 연도·기수
create or replace function public.get_current_cohort()
returns json
language sql
stable
security definer
set search_path = public
as $$
  select json_build_object('year', s.cohort_year, 'no', s.cohort_no)
    from public.app_settings s where s.id = 1;
$$;

-- 관리자만: 현재 연도·기수 바꾸기 (둘 다 null 이면 "지정 안 함")
create or replace function public.admin_set_cohort(p_year integer, p_no integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'FORBIDDEN';
  end if;
  if (p_year is null) <> (p_no is null) then
    raise exception 'INVALID_COHORT';
  end if;
  insert into public.app_settings (id, cohort_year, cohort_no, updated_at)
  values (1, p_year, p_no, now())
  on conflict (id) do update
     set cohort_year = excluded.cohort_year, cohort_no = excluded.cohort_no, updated_at = now();
end;
$$;

revoke execute on function public.start_exam(uuid, text, text) from public;
revoke execute on function public.get_active_exams()    from public;
revoke execute on function public.get_released_exams()  from public;
revoke execute on function public.admin_exam_summary()  from public;
revoke execute on function public.get_current_cohort()  from public;
revoke execute on function public.admin_set_cohort(integer, integer) from public;
grant execute on function public.start_exam(uuid, text, text) to anon, authenticated;
grant execute on function public.get_active_exams()    to anon, authenticated;
grant execute on function public.get_released_exams()  to anon, authenticated;
grant execute on function public.admin_exam_summary()  to authenticated;
grant execute on function public.get_current_cohort()  to anon, authenticated;
grant execute on function public.admin_set_cohort(integer, integer) to authenticated;
