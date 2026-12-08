-- =====================================================================
-- AIPOT 2급 모의고사 CBT  |  SQL 1/4  테이블 + 보안(RLS)
-- 실행 위치: Supabase > SQL Editor > New query
-- 이 파일은 "한 번만" 실행하세요. (다시 실행해도 되도록 만들어 두었지만,
--  drop policy 때문에 "위험한 작업" 경고창이 뜰 수 있습니다. 그땐 Run this query 선택)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) 관리자 목록 (여기에 이메일이 등록된 사람만 관리자)
-- ---------------------------------------------------------------------
create table if not exists public.admins (
  email text primary key check (email = lower(email))
);

-- ---------------------------------------------------------------------
-- 2) 회차(exams)
--    ※ 문제 수와 제한시간은 저장하지 않고, questions 개수 x minutes_per_question 으로 계산합니다.
-- ---------------------------------------------------------------------
create table if not exists public.exams (
  id                   uuid primary key default gen_random_uuid(),
  title                text not null,                                   -- 예: AIPOT 2급 1회
  exam_date            date not null,                                   -- 시험일
  minutes_per_question numeric(4,1) not null default 1
                       check (minutes_per_question > 0),                -- 문제당 시간(분), 기본 1
  is_active            boolean not null default false,                  -- 활성화(응시 가능) 여부
  answers_open         boolean not null default false,                  -- 답안 공개 여부
  created_at           timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 3) 문제(questions)
--    q_no : 문항 번호(1, 2, 3 ...)
--    choices : 보기 4개  [{"text":"보기1","image":""}, ... ]  (text/image 둘 다 선택 입력)
-- ---------------------------------------------------------------------
create table if not exists public.questions (
  id          uuid primary key default gen_random_uuid(),
  exam_id     uuid not null references public.exams(id) on delete cascade,
  q_no        integer not null check (q_no > 0),
  question    text not null,
  passage     text,                                                     -- 추가 지문(선택)
  images      text[] not null default '{}',                             -- 문제 이미지 주소들(선택)
  choices     jsonb not null
              check (jsonb_typeof(choices) = 'array' and jsonb_array_length(choices) = 4),
  answer      integer not null check (answer between 1 and 4),          -- 정답 번호
  score       numeric(5,1) not null default 5 check (score >= 0),       -- 배점
  explanation text,                                                     -- 해설(선택)
  created_at  timestamptz not null default now(),
  -- 문항 번호가 같은 회차에서 겹치지 않게. "deferrable"은 순서 바꾸기를 가능하게 합니다.
  constraint questions_exam_qno_key unique (exam_id, q_no) deferrable initially deferred
);
create index if not exists questions_exam_idx on public.questions (exam_id, q_no);

-- ---------------------------------------------------------------------
-- 4) 응시 기록(submissions)
-- ---------------------------------------------------------------------
create table if not exists public.submissions (
  id             uuid primary key default gen_random_uuid(),
  exam_id        uuid not null references public.exams(id) on delete cascade,
  name           text not null,
  email          text not null check (email = lower(email)),            -- 항상 소문자로 저장
  token          uuid not null default gen_random_uuid(),               -- 응시 중 본인 확인용 비밀 값
  answers        jsonb not null default '{}'::jsonb,                    -- {"1":2,"2":null,"3":4}  (문항번호: 선택한 보기)
  started_at     timestamptz not null default now(),
  ends_at        timestamptz not null,                                  -- 시험 종료 시각(서버 기준)
  submitted_at   timestamptz,                                           -- 제출 시각 (비어 있으면 미제출)
  total_score    numeric(6,1),
  max_score      numeric(6,1),
  auto_submitted boolean not null default false,                        -- 시간 종료로 자동 제출되었는지
  created_at     timestamptz not null default now(),
  unique (exam_id, email)                                               -- 같은 회차 중복 응시 방지
);
create index if not exists submissions_exam_idx on public.submissions (exam_id);

-- ---------------------------------------------------------------------
-- 5) "지금 로그인한 사람이 관리자인가?" 판별 함수
-- ---------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admins a
    where a.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;

-- ---------------------------------------------------------------------
-- 6) 문제가 하나도 없는 회차는 활성화할 수 없게 막기
-- ---------------------------------------------------------------------
create or replace function public.exams_check_activation()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.is_active and not exists (select 1 from public.questions where exam_id = new.id) then
    raise exception 'NO_QUESTIONS_CANNOT_ACTIVATE';
  end if;
  return new;
end;
$$;

create or replace trigger exams_check_activation
  before insert or update on public.exams
  for each row execute function public.exams_check_activation();

-- ---------------------------------------------------------------------
-- 7) 보안(RLS): 모든 표를 잠그고, 관리자만 직접 읽고 쓸 수 있게 합니다.
--    학생은 표를 직접 못 보고, 02번 파일의 함수(RPC)로만 접근합니다.
--    => 학생 브라우저에는 정답/배점이 절대 내려가지 않습니다.
-- ---------------------------------------------------------------------
alter table public.admins      enable row level security;   -- 정책 없음 = 아무도 직접 접근 불가
alter table public.exams       enable row level security;
alter table public.questions   enable row level security;
alter table public.submissions enable row level security;

drop policy if exists "admin full access" on public.exams;
create policy "admin full access" on public.exams
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admin full access" on public.questions;
create policy "admin full access" on public.questions
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admin full access" on public.submissions;
create policy "admin full access" on public.submissions
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- ---------------------------------------------------------------------
-- 8) 표 접근 권한: 비로그인(anon)은 전부 차단, 로그인한 사람(authenticated)만 허용
--    (허용되어도 위 RLS 정책 때문에 관리자만 실제로 가능)
-- ---------------------------------------------------------------------
revoke all on public.admins, public.exams, public.questions, public.submissions
  from anon, authenticated;
grant select, insert, update, delete
  on public.exams, public.questions, public.submissions
  to authenticated;
