-- =====================================================================
-- AIPOT 모의고사 CBT  |  SQL 7  급수(1급 / 2급) 구분 추가
-- 01 ~ 06번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전합니다)
--
-- 바뀌는 것
--   exams 표에 level(급수: 1 또는 2) 칸 추가 → 기존 회차는 모두 2급으로 자동 설정됩니다.
--   회차 목록 함수 3개(학생용 2개, 관리자용 1개)가 급수(level)를 함께 돌려줍니다.
-- =====================================================================

alter table public.exams add column if not exists level smallint not null default 2;
alter table public.exams drop constraint if exists exams_level_check;
alter table public.exams add constraint exams_level_check check (level in (1, 2));

-- 반환 항목이 늘어나므로 기존 함수를 지우고 다시 만듭니다.
drop function if exists public.get_active_exams();
drop function if exists public.get_released_exams();
drop function if exists public.admin_exam_summary();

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

revoke execute on function public.get_active_exams()    from public;
revoke execute on function public.get_released_exams()  from public;
revoke execute on function public.admin_exam_summary()  from public;
grant execute on function public.get_active_exams()    to anon, authenticated;
grant execute on function public.get_released_exams()  to anon, authenticated;
grant execute on function public.admin_exam_summary()  to authenticated;
