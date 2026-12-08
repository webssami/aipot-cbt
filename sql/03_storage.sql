-- =====================================================================
-- AIPOT 2급 모의고사 CBT  |  SQL 3/4  이미지 저장소(Storage)
-- 01, 02번 실행 후 실행하세요.
--
-- 만들어지는 것
--   question-images 버킷 (공개 읽기)  : 학생 화면에서 이미지가 보이도록 공개
--   업로드/수정/삭제 : 관리자만 가능
--   허용 형식 : png, jpg, webp, gif  /  파일당 최대 5MB
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'question-images',
  'question-images',
  true,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
)
on conflict (id) do nothing;

drop policy if exists "question-images admin select" on storage.objects;
create policy "question-images admin select" on storage.objects
  for select to authenticated
  using (bucket_id = 'question-images' and public.is_admin());

drop policy if exists "question-images admin insert" on storage.objects;
create policy "question-images admin insert" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'question-images' and public.is_admin());

drop policy if exists "question-images admin update" on storage.objects;
create policy "question-images admin update" on storage.objects
  for update to authenticated
  using (bucket_id = 'question-images' and public.is_admin())
  with check (bucket_id = 'question-images' and public.is_admin());

drop policy if exists "question-images admin delete" on storage.objects;
create policy "question-images admin delete" on storage.objects
  for delete to authenticated
  using (bucket_id = 'question-images' and public.is_admin());
