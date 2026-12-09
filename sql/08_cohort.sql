-- =====================================================================
-- AIPOT 모의고사 CBT  |  SQL 8  연도·기수별 응시자 구분
-- 01 ~ 07번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전합니다)
--
-- 바뀌는 것
--   submissions 표에 cohort_year(연도), cohort_no(기수) 칸 추가
--     → 이전에 응시한 기록은 비어 있고(관리자 화면에는 "-"로 표시), 새로 응시하는 학생부터 연도·기수를 선택해 저장됩니다.
--   start_exam 함수가 연도·기수를 함께 받습니다. (없으면 INVALID_COHORT 오류)
-- =====================================================================

alter table public.submissions add column if not exists cohort_year smallint;
alter table public.submissions add column if not exists cohort_no   smallint;
create index if not exists submissions_cohort_idx on public.submissions (exam_id, cohort_year, cohort_no);

-- 매개변수가 늘어나므로 기존 함수를 지우고 다시 만듭니다.
drop function if exists public.start_exam(uuid, text, text);
drop function if exists public.start_exam(uuid, text, text, integer, integer);

create function public.start_exam(p_exam_id uuid, p_name text, p_email text, p_year integer default null, p_cohort integer default null)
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
  if p_year is null or p_year < 2000 or p_year > 2100 or p_cohort is null or p_cohort < 1 or p_cohort > 99 then
    raise exception 'INVALID_COHORT';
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
  values (p_exam_id, v_name, v_email, p_year, p_cohort, now() + make_interval(secs => v_seconds))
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


revoke execute on function public.start_exam(uuid, text, text, integer, integer) from public;
grant  execute on function public.start_exam(uuid, text, text, integer, integer) to anon, authenticated;
