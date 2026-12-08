-- =====================================================================
-- AIPOT 2급 모의고사 CBT  |  SQL 5  관리자 추가 함수 (3단계: 문제 등록 / 응시자 점수)
-- 01 ~ 04번 실행 후 "한 번만" 실행하세요. (다시 실행해도 안전합니다)
--
-- admin_regrade_exam(회차 id)
--   정답이나 배점을 고친 뒤, 이미 제출된 모든 응시자의 점수를 현재 정답/배점 기준으로 다시 계산합니다.
--   (제출 시각, 응시자 답안은 바꾸지 않고 점수와 만점만 갱신)
--   반환값: 다시 계산한 응시자 수
-- =====================================================================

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
             select coalesce(sum(case when (s.answers ->> q.q_no::text) = q.answer::text then q.score else 0 end), 0)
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

-- 실행 권한: 로그인한 사용자만 (함수 안에서 한 번 더 관리자 확인)
revoke execute on function public.admin_regrade_exam(uuid) from public, anon, authenticated;
grant  execute on function public.admin_regrade_exam(uuid) to authenticated;
