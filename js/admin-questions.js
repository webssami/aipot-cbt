/* =====================================================================
   AIPOT 2급 모의고사 - 관리자 화면: 문제 등록
   ---------------------------------------------------------------------
   기능: 문제 목록 / 추가·수정·삭제 / 순서 변경 / 이미지 업로드(문제·보기 각각)
         / 학생 화면 미리보기 / CSV 양식 받기 / CSV 일괄 등록
   ※ admin.js 의 공용 도구(h, $, fmtNum, state, showConfirm, showNotice, loadExams ...)를 같이 씁니다.
   ※ 응시 기록이 있는 회차는 응시자 답안이 문항 번호(q_no)에 묶여 있어서
      - 순서 변경은 막고, 삭제해도 번호를 다시 매기지 않습니다.
   ===================================================================== */
'use strict';

const QuestionsView = (() => {
  const BUCKET = 'question-images';
  const MAX_IMAGES = 5;                       // 문제 이미지 최대 장수
  const MAX_UPLOAD = 5 * 1024 * 1024;         // 파일당 5MB (SQL 03번 설정과 같음)
  const RESIZE_OVER = 1400;                   // 가로가 이 값보다 크면 줄여서 올림
  const ALLOWED = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
  const MARKS = ['①', '②', '③', '④'];
  const CSV_MAX_ROWS = 500;

  const Q = {
    examId: null,
    list: [],          // 현재 회차의 문제들 (정답 포함 - 관리자만 읽을 수 있음)
    busy: false,
    editor: null,      // 편집 중인 문제 상태
    uploading: 0,
    csvRows: null
  };

  /* ---------------------------------------------------------------
     작은 도구들
     --------------------------------------------------------------- */
  function safeImg(src) {
    return typeof src === 'string' && /^(https:\/\/|data:image\/)/i.test(src.trim()) ? src.trim() : null;
  }

  // 자식 요소를 통째로 바꿉니다. (null/false 는 무시. replaceChildren 에 null 을 그대로 넣으면 "null" 글자가 찍힘)
  function fill(el, ...kids) {
    el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  }

  function examInfo() {
    return state.exams.find((e) => e.id === Q.examId) || null;
  }
  function subCount() {
    const e = examInfo();
    return e ? Number(e.submission_count) || 0 : 0;
  }
  function hasGap() {
    return Q.list.some((q, i) => q.q_no !== i + 1);
  }
  function newId() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
  }

  /* ---------------------------------------------------------------
     열기 / 목록 불러오기
     --------------------------------------------------------------- */
  function syncSelect() {
    fillExamSelect($('#q-exam'));
    Q.examId = state.currentExamId;
  }

  async function open() {
    syncSelect();
    $('#q-btn-add').disabled = !Q.examId;
    $('#q-btn-csv').disabled = !Q.examId;
    if (!Q.examId) {
      Q.list = [];
      $('#q-summary').replaceChildren(h('span', { class: 'muted', text: '먼저 [회차 관리]에서 회차를 만들어 주세요.' }));
      $('#q-warn').classList.add('hidden');
      $('#q-list').replaceChildren();
      return;
    }
    await reload();
  }

  async function reload() {
    const examId = Q.examId;
    const { data, error } = await db.from('questions').select('*').eq('exam_id', examId).order('q_no');
    if (examId !== Q.examId) return;   // 불러오는 동안 다른 회차로 바뀐 경우
    if (error) {
      await handleFailure(error);
      $('#q-list').replaceChildren(h('p', { class: 'empty-box' }, '문제를 불러오지 못했습니다. ',
        h('button', { type: 'button', class: 'btn small', onclick: reload }, '다시 시도')));
      return;
    }
    Q.list = data || [];
    render();
  }

  // 회차 목록이 바뀔 때(응시자 수 등) 요약만 새로 그림
  examHooks.push(() => {
    if (state.section !== 'questions') return;
    Q.examId = state.currentExamId;
    render();
  });

  /* ---------------------------------------------------------------
     화면 그리기
     --------------------------------------------------------------- */
  function render() {
    const e = examInfo();
    const total = Q.list.reduce((s, q) => s + Number(q.score || 0), 0);
    const minutes = e ? Q.list.length * Number(e.minutes_per_question) : 0;
    const subs = subCount();

    fill($('#q-summary'),
      h('strong', { text: `총 ${Q.list.length}문제` }),
      h('span', { text: `제한시간 ${fmtNum(Math.round(minutes * 10) / 10)}분` }),
      h('span', { text: `배점 합계 ${fmtNum(total)}점` }),
      e ? h('span', { class: 'chip ' + (e.is_active ? 'on' : ''), text: e.is_active ? '활성화됨' : '비활성' }) : null,
      subs > 0 ? h('span', { class: 'chip warn', text: `응시 기록 ${subs}건` }) : null
    );

    const warn = $('#q-warn');
    const parts = [];
    if (subs > 0) {
      parts.push(`이 회차에는 ${subs}건의 응시 기록이 있습니다. 응시자 답안은 문항 번호에 묶여 있어서 `
        + '순서 변경은 막혀 있고, 문제를 삭제해도 번호를 다시 매기지 않습니다. '
        + '정답·배점을 고친 뒤에는 [응시자 점수]에서 "전체 재채점"을 실행해 점수를 맞춰 주세요.');
    }
    const fix = (subs === 0 && hasGap())
      ? h('button', { type: 'button', class: 'btn small', onclick: onRenumber }, '번호 정리')
      : null;
    if (subs === 0 && hasGap()) parts.push('문제 번호가 중간에 비어 있습니다. ');
    fill(warn, ...parts.map((t) => h('span', { text: t })), fix);
    warn.classList.toggle('hidden', parts.length === 0);

    if (Q.list.length === 0) {
      $('#q-list').replaceChildren(h('div', { class: 'empty-box' },
        h('p', { text: '아직 등록된 문제가 없습니다.' }),
        h('p', { class: 'muted', text: '[+ 문제 추가]로 한 문제씩 등록하거나, [CSV 일괄 등록]으로 여러 문제를 한 번에 올릴 수 있습니다.' })));
      return;
    }
    $('#q-list').replaceChildren(...Q.list.map(renderRow));
  }

  function renderRow(q, idx) {
    const imgCount = (q.images || []).length + (q.q_type === 'short' ? [] : (q.choices || [])).filter((c) => c && c.image).length;
    const subs = subCount();
    return h('div', { class: 'q-row' },
      h('div', { class: 'q-row-no', text: String(q.q_no) }),
      h('div', { class: 'q-row-body' },
        h('div', { class: 'q-row-text', text: q.question }),
        h('div', { class: 'q-row-meta' },
          q.q_type === 'short'
            ? h('span', { class: 'chip', text: '주관식' })
            : null,
          q.q_type === 'short'
            ? h('span', { class: 'chip ok', text: `정답 ${(q.accepted_answers || []).slice(0, 2).join(' / ')}${(q.accepted_answers || []).length > 2 ? ' 외' : ''}` })
            : h('span', { class: 'chip ok', text: `정답 ${MARKS[q.answer - 1] || q.answer}` }),
          h('span', { class: 'chip', text: `${fmtNum(q.score)}점` }),
          imgCount ? h('span', { class: 'chip', text: `이미지 ${imgCount}` }) : null,
          q.passage ? h('span', { class: 'chip', text: '추가 지문' }) : null,
          q.explanation ? h('span', { class: 'chip', text: '해설' }) : null)),
      h('div', { class: 'q-row-actions' },
        h('button', {
          type: 'button', class: 'btn small icon', 'aria-label': '위로', title: subs ? '응시 기록이 있어 순서를 바꿀 수 없습니다' : '위로',
          disabled: idx === 0 || subs > 0, onclick: () => onMove(idx, -1)
        }, '↑'),
        h('button', {
          type: 'button', class: 'btn small icon', 'aria-label': '아래로', title: subs ? '응시 기록이 있어 순서를 바꿀 수 없습니다' : '아래로',
          disabled: idx === Q.list.length - 1 || subs > 0, onclick: () => onMove(idx, 1)
        }, '↓'),
        h('button', { type: 'button', class: 'btn small', onclick: () => openPreview(q) }, '미리보기'),
        h('button', { type: 'button', class: 'btn small', onclick: () => openEditor(q) }, '수정'),
        h('button', { type: 'button', class: 'btn small danger-line', onclick: () => onDelete(q) }, '삭제'))
    );
  }

  /* ---------------------------------------------------------------
     순서 변경 / 삭제 / 번호 정리
     --------------------------------------------------------------- */
  async function onMove(idx, delta) {
    if (Q.busy || subCount() > 0) return;
    const to = idx + delta;
    if (to < 0 || to >= Q.list.length) return;
    Q.busy = true;
    const ids = Q.list.map((q) => q.id);
    [ids[idx], ids[to]] = [ids[to], ids[idx]];
    const { error } = await db.rpc('admin_reorder_questions', { p_exam_id: Q.examId, p_ids: ids });
    Q.busy = false;
    if (error) { await handleFailure(error); }
    await reload();
  }

  async function onDelete(q) {
    const subs = subCount();
    const lines = [`${q.q_no}번 문제를 삭제합니다.`, { warn: false, text: q.question.slice(0, 80) + (q.question.length > 80 ? '…' : '') }];
    if (subs > 0) {
      lines.push({ warn: true, text: `이 회차에는 ${subs}건의 응시 기록이 있습니다. 응시자 답안 보호를 위해 삭제 후에도 번호를 다시 매기지 않습니다. 이미 저장된 점수도 자동으로 바뀌지 않으니, 삭제 후 [응시자 점수]에서 "전체 재채점"을 실행하세요.` });
    } else {
      lines.push('삭제하면 뒤의 문제 번호가 앞당겨집니다.');
    }
    const ok = await showConfirm({ title: '문제를 삭제할까요?', lines, confirmText: '삭제', danger: true });
    if (!ok || Q.busy) return;

    Q.busy = true;
    showNotice('');
    const { data, error } = await db.from('questions').delete().eq('id', q.id).select('id');
    if (error || !data || data.length === 0) {
      Q.busy = false;
      await handleFailure(error || { message: 'FORBIDDEN' });
      await reload();
      return;
    }
    let msg = `${q.q_no}번 문제를 삭제했습니다.`;
    if (subs === 0) {
      const r = await db.rpc('admin_renumber_questions', { p_exam_id: Q.examId });
      if (r.error) msg += ' (번호 정리에는 실패했습니다. [번호 정리]를 눌러 주세요.)';
    }
    // 마지막 문제를 지워서 0문제가 되면, 켜져 있던 회차는 자동으로 끔 (문제 없는 회차는 시작할 수 없으므로)
    const e = examInfo();
    if (Q.list.length === 1 && e && e.is_active) {
      await db.from('exams').update({ is_active: false }).eq('id', Q.examId);
      msg += ' 문제가 모두 없어져 이 회차를 비활성화했습니다.';
    }
    Q.busy = false;
    await loadExams();
    await reload();
    showNotice(msg);
  }

  async function onRenumber() {
    if (Q.busy) return;
    Q.busy = true;
    const { error } = await db.rpc('admin_renumber_questions', { p_exam_id: Q.examId });
    Q.busy = false;
    if (error) { await handleFailure(error); return; }
    await reload();
    showNotice('문제 번호를 1번부터 다시 매겼습니다.');
  }

  /* ---------------------------------------------------------------
     이미지 업로드
     --------------------------------------------------------------- */
  function pickFiles(multiple) {
    return new Promise((resolve) => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = ALLOWED.join(',');
      inp.multiple = !!multiple;
      inp.addEventListener('change', () => resolve(Array.from(inp.files || [])));
      inp.addEventListener('cancel', () => resolve([]));
      inp.click();
    });
  }

  // 가로가 너무 크면 줄여서(품질 유지) 올립니다. gif 는 그대로 올립니다.
  async function prepareImage(file) {
    if (!ALLOWED.includes(file.type)) throw new Error('png, jpg, webp, gif 이미지만 올릴 수 있습니다.');
    let blob = file;
    if (file.type !== 'image/gif' && window.createImageBitmap) {
      try {
        const bmp = await createImageBitmap(file);
        if (bmp.width > RESIZE_OVER) {
          const scale = RESIZE_OVER / bmp.width;
          const canvas = document.createElement('canvas');
          canvas.width = RESIZE_OVER;
          canvas.height = Math.max(1, Math.round(bmp.height * scale));
          canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
          const out = await new Promise((res) => canvas.toBlob(res, file.type, 0.9));
          if (out && out.size > 0) blob = out;
        }
        if (bmp.close) bmp.close();
      } catch (e) { /* 줄이기에 실패하면 원본을 그대로 사용 */ }
    }
    if (blob.size > MAX_UPLOAD) throw new Error(`이미지가 너무 큽니다. (최대 5MB, 현재 ${(blob.size / 1048576).toFixed(1)}MB)`);
    return blob;
  }

  async function uploadImage(file) {
    const blob = await prepareImage(file);
    const path = `${Q.examId}/${newId()}.${EXT[blob.type] || 'png'}`;
    const { error } = await db.storage.from(BUCKET).upload(path, blob, {
      contentType: blob.type, cacheControl: '31536000', upsert: false
    });
    if (error) {
      const m = (error.message || '');
      if (/bucket not found/i.test(m)) throw new Error('이미지 저장소(question-images)가 없습니다. SQL 03번을 실행했는지 확인해 주세요.');
      if (/row-level security|unauthorized|not allowed|403/i.test(m)) throw new Error('이미지를 올릴 권한이 없습니다. 관리자 계정으로 로그인했는지 확인해 주세요.');
      throw new Error('업로드에 실패했습니다: ' + m);
    }
    return db.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
  }

  async function withUpload(files, onUrl) {
    const status = $('#qe-status');
    for (const f of files) {
      Q.uploading++;
      status.textContent = `이미지 업로드 중… (${f.name})`;
      status.classList.remove('bad');
      try {
        onUrl(await uploadImage(f));
        status.textContent = '';
      } catch (e) {
        status.textContent = e.message;
        status.classList.add('bad');
      } finally {
        Q.uploading--;
      }
    }
  }

  /* ---------------------------------------------------------------
     문제 추가/수정 창
     --------------------------------------------------------------- */
  function openEditor(q) {
    const E = {
      id: q ? q.id : null,
      qNo: q ? q.q_no : null,
      images: q ? (q.images || []).slice() : [],
      choices: [0, 1, 2, 3].map((i) => {
        const c = q && q.choices && q.choices[i] ? q.choices[i] : {};
        return { text: c.text || '', image: c.image || '' };
      }),
      answer: q ? q.answer : null,
      type: q && q.q_type === 'short' ? 'short' : 'choice',
      orig: q || null
    };
    Q.editor = E;

    $('#q-modal-title').textContent = q ? `${q.q_no}번 문제 수정` : '문제 추가';
    $('#qe-question').value = q ? q.question : '';
    $('#qe-passage').value = q && q.passage ? q.passage : '';
    $('#qe-score').value = q ? fmtNum(q.score) : '5';
    $('#qe-explanation').value = q && q.explanation ? q.explanation : '';
    $('#qe-error').textContent = '';
    $('#qe-status').textContent = '';

    renderQuestionImages();
    renderChoiceEditors();
    renderAnswerRadios();
    $('#qe-accepted').value = q && q.q_type === 'short' ? (q.accepted_answers || []).join('\n') : '';
    applyType();
    $('#q-modal').classList.remove('hidden');
    $('#qe-question').focus();
  }

  function thumb(src, onRemove, label) {
    const ok = safeImg(src);
    return h('div', { class: 'thumb' },
      ok ? h('img', { src: ok, alt: label }) : h('div', { class: 'thumb-fail', text: '미리보기 불가' }),
      h('button', { type: 'button', class: 'thumb-x', 'aria-label': `${label} 삭제`, title: '삭제', onclick: onRemove }, '×'));
  }

  function renderQuestionImages() {
    const E = Q.editor;
    const box = $('#qe-images');
    const items = E.images.map((src, i) => thumb(src, () => { E.images.splice(i, 1); renderQuestionImages(); }, `문제 이미지 ${i + 1}`));
    const add = h('button', {
      type: 'button', class: 'btn small add-img', disabled: E.images.length >= MAX_IMAGES,
      onclick: async () => {
        const files = (await pickFiles(true)).slice(0, MAX_IMAGES - E.images.length);
        if (!files.length) return;
        await withUpload(files, (url) => { E.images.push(url); renderQuestionImages(); });
      }
    }, '+ 이미지 추가');
    box.replaceChildren(...items, add);
  }

  function renderChoiceEditors() {
    const E = Q.editor;
    $('#qe-choices').replaceChildren(...E.choices.map((c, i) => {
      const slot = h('div', { class: 'ce-img' });
      const draw = () => {
        const cur = E.choices[i];
        slot.replaceChildren(cur.image
          ? thumb(cur.image, () => { cur.image = ''; draw(); }, `보기 ${i + 1} 이미지`)
          : h('button', {
              type: 'button', class: 'btn small add-img',
              onclick: async () => {
                const files = await pickFiles(false);
                if (!files.length) return;
                await withUpload(files.slice(0, 1), (url) => { cur.image = url; draw(); });
              }
            }, '+ 이미지'));
      };
      draw();
      const input = h('input', {
        type: 'text', class: 'ce-text', maxlength: '500', value: c.text,
        placeholder: `보기 ${i + 1} 글자`, 'aria-label': `보기 ${i + 1} 글자`
      });
      input.addEventListener('input', () => { E.choices[i].text = input.value; });
      return h('div', { class: 'choice-edit' },
        h('span', { class: 'ce-no', text: MARKS[i] }),
        h('div', { class: 'ce-body' }, input, slot));
    }));
  }

  function renderAnswerRadios() {
    const E = Q.editor;
    $('#qe-answer').replaceChildren(...[1, 2, 3, 4].map((n) => {
      const input = h('input', { type: 'radio', name: 'qe-ans', value: String(n) });
      input.checked = E.answer === n;
      input.addEventListener('change', () => { E.answer = n; });
      return h('label', { class: 'ans-radio' }, input, h('span', { text: MARKS[n - 1] }));
    }));
  }

  // 문제 유형에 맞게 입력 칸을 보였다/숨겼다 합니다.
  function applyType() {
    const isShort = Q.editor.type === 'short';
    $$('input[name="qe-type"]').forEach((r) => { r.checked = r.value === Q.editor.type; });
    $('#qe-choice-part').classList.toggle('hidden', isShort);
    $('#qe-answer-part').classList.toggle('hidden', isShort);
    $('#qe-short-part').classList.toggle('hidden', !isShort);
  }

  // 한 줄에 하나씩 적은 정답을 정리합니다. (빈 줄 제거, 같은 답(공백·대소문자 무시) 중복 제거)
  function parseAccepted(text) {
    const seen = new Set(), out = [];
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const k = normAnswer(t);
      if (k && !seen.has(k)) { seen.add(k); out.push(t); }
    }
    return out;
  }

  function closeEditor() {
    $('#q-modal').classList.add('hidden');
    Q.editor = null;
  }

  // 편집창의 현재 입력을 한 문제 데이터로 모읍니다. (검사 오류가 있으면 { error } 반환)
  function collectEditor() {
    const E = Q.editor;
    const question = $('#qe-question').value.trim();
    const passage = $('#qe-passage').value.trim();
    const explanation = $('#qe-explanation').value.trim();
    const score = Number($('#qe-score').value);

    if (!question) return { error: '문제 지문을 입력해 주세요.', focus: '#qe-question' };
    let accepted = [];
    if (E.type === 'short') {
      accepted = parseAccepted($('#qe-accepted').value);
      if (accepted.length === 0) return { error: '인정하는 정답을 한 줄에 하나씩 1개 이상 입력해 주세요.', focus: '#qe-accepted' };
      if (accepted.length > 10) return { error: '인정하는 정답은 최대 10개까지입니다.', focus: '#qe-accepted' };
      if (accepted.some((a) => a.length > 100)) return { error: '정답 한 줄은 100자 이내로 입력해 주세요.', focus: '#qe-accepted' };
    } else {
      for (let i = 0; i < 4; i++) {
        const c = E.choices[i];
        if (!c.text.trim() && !c.image) return { error: `보기 ${i + 1}번에 글자나 이미지를 넣어 주세요.` };
      }
      if (!E.answer) return { error: '정답 번호를 선택해 주세요.' };
    }
    if (!Number.isFinite(score) || score < 0 || score > 100 || Math.round(score * 10) / 10 !== score) {
      return { error: '배점은 0~100 사이로, 소수 첫째 자리까지만 입력해 주세요.', focus: '#qe-score' };
    }
    return {
      value: {
        question,
        passage: passage || null,
        images: E.images.slice(),
        q_type: E.type,
        choices: E.type === 'short' ? [] : E.choices.map((c) => ({ text: c.text.trim(), image: c.image || '' })),
        answer: E.type === 'short' ? null : E.answer,
        accepted_answers: E.type === 'short' ? accepted : [],
        score,
        explanation: explanation || null
      }
    };
  }

  async function onEditorSave(ev) {
    ev.preventDefault();
    if (Q.busy) return;
    const err = $('#qe-error');
    err.textContent = '';
    if (Q.uploading > 0) { err.textContent = '이미지 업로드가 끝난 뒤 저장해 주세요.'; return; }

    const r = collectEditor();
    if (r.error) { err.textContent = r.error; if (r.focus) $(r.focus).focus(); return; }

    const E = Q.editor;
    const subs = subCount();
    if (subs > 0) {
      const ok = await showConfirm({
        title: '응시 기록이 있는 회차입니다',
        lines: [
          `이 회차에는 ${subs}건의 응시 기록이 있습니다.`,
          '정답이나 배점을 바꾸거나 문제를 추가해도 이미 저장된 점수는 자동으로 바뀌지 않습니다.',
          '저장 후 [응시자 점수]에서 "전체 재채점"을 실행하면 현재 정답과 배점 기준으로 다시 계산됩니다.'
        ],
        confirmText: '그래도 저장'
      });
      if (!ok) return;
    }

    Q.busy = true;
    const btn = $('#qe-save');
    setBusy(btn, true, '저장 중…');

    let error = null;
    if (E.id) {
      const res = await db.from('questions').update(r.value).eq('id', E.id).select('id');
      error = res.error || ((!res.data || res.data.length === 0) ? { message: 'FORBIDDEN' } : null);
    } else {
      const nextNo = Q.list.reduce((m, q) => Math.max(m, q.q_no), 0) + 1;
      const res = await db.from('questions').insert({ ...r.value, exam_id: Q.examId, q_no: nextNo }).select('id');
      error = res.error || ((!res.data || res.data.length === 0) ? { message: 'FORBIDDEN' } : null);
    }

    Q.busy = false;
    setBusy(btn, false);

    if (error) {
      if (error.code === '23505') { err.textContent = '다른 곳에서 문제가 바뀌었습니다. 창을 닫고 다시 시도해 주세요.'; await reload(); return; }
      await handleFailure(error, err);
      return;
    }
    const wasNew = !E.id;
    closeEditor();
    await loadExams();
    await reload();
    showNotice(wasNew ? '문제를 추가했습니다.' : '문제를 수정했습니다.');
  }

  /* ---------------------------------------------------------------
     미리보기 (학생 화면과 같은 모양)
     --------------------------------------------------------------- */
  function previewNode(d, correct) {
    const images = (d.images || []).map(safeImg).filter(Boolean)
      .map((src, i) => h('img', { class: 'q-img', src, alt: `문제 이미지 ${i + 1}` }));
    const hasImage = (d.choices || []).some((c) => c && safeImg(c.image));
    const choices = (d.choices || []).map((c, i) => {
      const src = safeImg(c && c.image);
      return h('div', { class: 'choice-wrap' },
        h('div', { class: 'choice' + (correct === i + 1 ? ' selected' : '') },
          h('span', { class: 'choice-no', text: MARKS[i] }),
          h('span', { class: 'choice-body' },
            c && c.text ? h('span', { class: 'choice-text', text: c.text }) : null,
            src ? h('img', { class: 'choice-img', src, alt: `보기 ${i + 1} 이미지` }) : null)));
    });
    const body = d.q_type === 'short'
      ? h('div', { class: 'short-wrap' },
          h('input', { type: 'text', class: 'short-input', placeholder: '정답을 입력하세요', disabled: true }),
          h('p', { class: 'short-hint', text: `인정하는 정답: ${(d.accepted_answers || []).join('  /  ')}` }))
      : h('div', { class: 'choices' + (hasImage ? ' has-image' : '') }, choices);
    return h('article', { class: 'q-card' },
      h('div', { class: 'q-head' }, h('span', { class: 'q-no', text: d.q_no ? `문제 ${d.q_no}` : '문제' })),
      h('p', { class: 'q-text', text: d.question }),
      d.passage ? h('div', { class: 'q-passage', text: d.passage }) : null,
      images.length ? h('div', { class: 'q-images' }, images) : null,
      body,
      d.explanation ? h('div', { class: 'explain' }, h('strong', { text: '해설 (시험 다음날 공개)' }), h('p', { text: d.explanation })) : null);
  }

  function openPreview(q) {
    $('#preview-body').replaceChildren(previewNode(q, q.answer));
    $('#preview-modal').classList.remove('hidden');
  }

  function onEditorPreview() {
    const r = collectEditor();
    if (r.error) { $('#qe-error').textContent = r.error; return; }
    $('#qe-error').textContent = '';
    const E = Q.editor;
    $('#preview-body').replaceChildren(previewNode({ ...r.value, q_no: E.qNo }, r.value.answer));
    $('#preview-modal').classList.remove('hidden');
  }

  /* ---------------------------------------------------------------
     CSV: 양식 / 읽기 / 등록
     --------------------------------------------------------------- */
  const CSV_HEADERS = ['지문', '추가지문', '문제이미지', '보기1', '보기2', '보기3', '보기4',
    '보기1이미지', '보기2이미지', '보기3이미지', '보기4이미지', '정답', '배점', '해설', '유형'];

  function csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toCsv(rows) {
    return '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';   // 엑셀에서 한글이 깨지지 않게 BOM 포함
  }
  function download(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function onCsvTemplate() {
    download('aipot-question-template.csv', toCsv([   // 파일 이름은 영문으로 (한글 이름은 일부 환경에서 깨질 수 있음)
      CSV_HEADERS,
      ['인공지능(AI)에 대한 설명으로 알맞은 것은?', '', '', '사람의 지능적 활동을 컴퓨터로 구현한 기술', '저장 공간을 늘리는 기술', '인터넷 속도를 높이는 기술', '문서를 인쇄하는 기술', '', '', '', '', '1', '5', '인공지능은 인간의 학습·추론 능력을 컴퓨터로 구현한 기술입니다.', '객관식'],
      ['다음 프롬프트에 대한 설명으로 알맞은 것은?', '"아래 글을 3줄로 요약해줘"\n(줄바꿈이 있는 지문은 따옴표로 감쌉니다)', '', '출력 분량을 지정했다', '역할을 지정했다', '예시를 제시했다', '아무 조건이 없다', '', '', '', '', '1', '5', '', '객관식'],
      ['이미지가 있는 문제 예시 (이미지 칸에는 https 주소만 넣을 수 있습니다. 여러 장은 | 로 구분)', '', 'https://example.com/q3.png', 'A', 'B', 'C', 'D', '', '', '', '', '2', '5', '', '객관식'],
      ['주관식 예시: 생성형 AI에게 원하는 결과를 얻기 위해 지시문을 설계하는 일을 무엇이라 하는가? (보기 칸은 비웁니다. 정답 칸에 인정할 답을 | 로 구분해 적습니다)', '', '', '', '', '', '', '', '', '', '', '프롬프트 엔지니어링|프롬프트엔지니어링|Prompt Engineering', '5', '띄어쓰기와 영문 대소문자는 구분하지 않습니다.', '주관식']
    ]));
  }

  // 따옴표, 쉼표, 줄바꿈이 섞인 CSV 를 읽습니다.
  function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false;
        } else cell += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); cell = '';
        rows.push(row); row = [];
      } else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  // 엑셀 기본 "CSV" 는 한글이 EUC-KR(CP949)로 저장됩니다. UTF-8 이 아니면 EUC-KR 로 다시 읽습니다.
  function decodeCsv(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
    catch (e) { return new TextDecoder('euc-kr').decode(buf); }
  }

  const HEADER_ALIASES = {
    question: ['지문', '문제', '문제지문', 'question'],
    passage: ['추가지문', '보기지문', 'passage'],
    images: ['문제이미지', '이미지', 'images'],
    c1: ['보기1'], c2: ['보기2'], c3: ['보기3'], c4: ['보기4'],
    i1: ['보기1이미지'], i2: ['보기2이미지'], i3: ['보기3이미지'], i4: ['보기4이미지'],
    answer: ['정답', 'answer'],
    score: ['배점', 'score'],
    explanation: ['해설', 'explanation'],
    type: ['유형', '문제유형', 'type']
  };

  function convertCsv(rows) {
    const errors = [];
    if (rows.length === 0) return { errors: ['파일이 비어 있습니다.'], items: [] };
    const header = rows[0].map((x) => String(x).replace(/\s+/g, ''));
    const col = {};
    for (const [key, names] of Object.entries(HEADER_ALIASES)) {
      const idx = header.findIndex((x) => names.includes(x));
      if (idx >= 0) col[key] = idx;
    }
    const need = [['question', '지문'], ['answer', '정답']];
    const miss = need.filter(([k]) => col[k] === undefined).map(([, n]) => n);
    if (miss.length) return { errors: [`첫 줄(제목 줄)에 다음 칸이 없습니다: ${miss.join(', ')}. [CSV 양식 받기]의 양식을 사용해 주세요.`], items: [] };

    const body = rows.slice(1).map((r, i) => ({ r, line: i + 2 })).filter(({ r }) => r.some((x) => String(x).trim() !== ''));
    if (body.length === 0) return { errors: ['등록할 문제가 없습니다. (제목 줄 아래에 문제를 적어 주세요)'], items: [] };
    if (body.length > CSV_MAX_ROWS) return { errors: [`한 번에 ${CSV_MAX_ROWS}문제까지 등록할 수 있습니다. (현재 ${body.length}문제)`], items: [] };

    const get = (r, k) => (col[k] === undefined ? '' : String(r[col[k]] === undefined ? '' : r[col[k]]).trim());
    const urlOk = (u) => /^https:\/\//i.test(u);
    const items = [];

    for (const { r, line } of body) {
      const e = [];
      const question = get(r, 'question');
      if (!question) e.push('지문이 비어 있습니다');

      const typeRaw = get(r, 'type').replace(/\s+/g, '').toLowerCase();
      let qType = 'choice';
      if (typeRaw === '주관식' || typeRaw === '주관' || typeRaw === 'short') qType = 'short';
      else if (typeRaw !== '' && typeRaw !== '객관식' && typeRaw !== '객관' && typeRaw !== 'choice') e.push('유형은 "객관식" 또는 "주관식"이어야 합니다');

      let choices = [], answer = null, accepted = [];
      if (qType === 'short') {
        accepted = parseAccepted(get(r, 'answer').split('|').join('\n'));
        if (accepted.length === 0) e.push('주관식은 정답 칸에 인정할 답을 적어 주세요 (여러 개는 | 로 구분)');
        if (accepted.length > 10) e.push('인정하는 정답은 최대 10개까지입니다');
        if (accepted.some((a) => a.length > 100)) e.push('정답 하나는 100자 이내여야 합니다');
      } else {
        choices = [1, 2, 3, 4].map((n) => {
          const text = get(r, 'c' + n), image = get(r, 'i' + n);
          if (!text && !image) e.push(`보기${n}이 비어 있습니다`);
          if (image && !urlOk(image)) e.push(`보기${n}이미지는 https:// 주소여야 합니다`);
          return { text, image };
        });
        const ansRaw = get(r, 'answer');
        const ansMap = { '①': 1, '②': 2, '③': 3, '④': 4 };
        answer = ansMap[ansRaw] || Number(ansRaw);
        if (!Number.isInteger(answer) || answer < 1 || answer > 4) e.push('정답은 1~4 중 하나여야 합니다');
      }

      const scoreRaw = get(r, 'score');
      let score = 5;
      if (scoreRaw !== '') {
        score = Number(scoreRaw);
        if (!Number.isFinite(score) || score < 0 || score > 100 || Math.round(score * 10) / 10 !== score) e.push('배점은 0~100 사이 숫자(소수 첫째 자리까지)여야 합니다');
      }

      const images = get(r, 'images').split('|').map((x) => x.trim()).filter(Boolean);
      if (images.length > MAX_IMAGES) e.push(`문제 이미지는 ${MAX_IMAGES}장까지입니다`);
      if (images.some((u) => !urlOk(u))) e.push('문제이미지는 https:// 주소여야 합니다');

      if (e.length) { errors.push(`${line}행: ${e.join(', ')}`); continue; }
      items.push({
        question, passage: get(r, 'passage') || null, images, q_type: qType, choices, answer, accepted_answers: accepted, score,
        explanation: get(r, 'explanation') || null
      });
    }
    return { errors, items };
  }

  function openCsv() {
    Q.csvRows = null;
    $('#csv-file').value = '';
    $('#csv-result').replaceChildren();
    $('#csv-import').disabled = true;
    $('#csv-modal').classList.remove('hidden');
  }

  async function onCsvFile() {
    const file = $('#csv-file').files[0];
    Q.csvRows = null;
    $('#csv-import').disabled = true;
    const box = $('#csv-result');
    if (!file) { box.replaceChildren(); return; }
    if (file.size > 3 * 1024 * 1024) { box.replaceChildren(h('p', { class: 'error', text: '파일이 너무 큽니다. (3MB 이하)' })); return; }

    let rows;
    try { rows = parseCsv(decodeCsv(await file.arrayBuffer())); }
    catch (e) { box.replaceChildren(h('p', { class: 'error', text: '파일을 읽지 못했습니다. CSV 형식인지 확인해 주세요.' })); return; }

    const { errors, items } = convertCsv(rows);
    const nodes = [];
    if (errors.length) {
      nodes.push(h('div', { class: 'csv-errors' },
        h('strong', { text: `고쳐야 할 곳이 ${errors.length}건 있습니다. 모두 고친 뒤 파일을 다시 선택해 주세요.` }),
        h('ul', null, errors.slice(0, 30).map((t) => h('li', { text: t })),
          errors.length > 30 ? h('li', { text: `… 외 ${errors.length - 30}건` }) : null)));
    }
    if (!errors.length && items.length) {
      nodes.push(h('p', { class: 'csv-ok', text: `검사 통과: ${items.length}문제를 등록할 수 있습니다. (현재 ${Q.list.length}문제 뒤에 ${Q.list.length + 1}번부터 이어서 추가)` }));
      nodes.push(h('div', { class: 'table-wrap' }, h('table', { class: 'table compact' },
        h('thead', null, h('tr', null, h('th', { text: '새 번호' }), h('th', { text: '지문' }), h('th', { class: 'ctr', text: '정답' }), h('th', { class: 'num', text: '배점' }))),
        h('tbody', null, items.slice(0, 8).map((it, i) => h('tr', null,
          h('td', { text: String(Q.list.length + i + 1) }),
          h('td', { text: it.question.length > 50 ? it.question.slice(0, 50) + '…' : it.question }),
          h('td', { class: 'ctr', text: it.q_type === 'short' ? `${it.accepted_answers[0]}${it.accepted_answers.length > 1 ? ' 외' : ''} (주관식)` : MARKS[it.answer - 1] }),
          h('td', { class: 'num', text: fmtNum(it.score) })))))));
      if (items.length > 8) nodes.push(h('p', { class: 'hint', text: `미리보기는 8문제까지만 보여 줍니다. (전체 ${items.length}문제)` }));
      Q.csvRows = items;
      $('#csv-import').disabled = false;
      $('#csv-import').textContent = `${items.length}문제 등록하기`;
    }
    box.replaceChildren(...nodes);
  }

  async function onCsvImport() {
    if (!Q.csvRows || Q.busy) return;
    const subs = subCount();
    if (subs > 0) {
      const ok = await showConfirm({
        title: '응시 기록이 있는 회차입니다',
        lines: [`이 회차에는 ${subs}건의 응시 기록이 있습니다.`, '문제를 추가하면 만점(배점 합계)이 달라지지만, 이미 저장된 점수는 [응시자 점수]의 "전체 재채점"을 해야 반영됩니다.'],
        confirmText: '그래도 등록'
      });
      if (!ok) return;
    }
    Q.busy = true;
    const btn = $('#csv-import');
    setBusy(btn, true, '등록 중…');
    const start = Q.list.reduce((m, q) => Math.max(m, q.q_no), 0);
    const rows = Q.csvRows.map((it, i) => ({
      exam_id: Q.examId, q_no: start + i + 1,
      question: it.question, passage: it.passage, images: it.images,
      q_type: it.q_type, choices: it.choices, answer: it.answer, accepted_answers: it.accepted_answers,
      score: it.score, explanation: it.explanation
    }));
    const { error } = await db.from('questions').insert(rows);    // 한 번에 넣기 때문에 실패하면 하나도 등록되지 않습니다.
    Q.busy = false;
    setBusy(btn, false);
    if (error) {
      const box = $('#csv-result');
      box.prepend(h('p', { class: 'error', text: '등록하지 못했습니다. (한 문제도 등록되지 않았습니다) ' + errText(error) }));
      if (isAuthExpired(error)) await handleFailure(error);
      return;
    }
    const n = rows.length;
    $('#csv-modal').classList.add('hidden');
    await loadExams();
    await reload();
    showNotice(`${n}문제를 등록했습니다.`);
  }

  /* ---------------------------------------------------------------
     이벤트 연결
     --------------------------------------------------------------- */
  $('#q-exam').addEventListener('change', (e) => {
    state.currentExamId = e.target.value;
    Q.examId = state.currentExamId;
    reload();
  });
  $('#q-btn-add').addEventListener('click', () => openEditor(null));
  $('#q-btn-csv').addEventListener('click', openCsv);
  $('#q-btn-csv-template').addEventListener('click', onCsvTemplate);

  $$('input[name="qe-type"]').forEach((r) => r.addEventListener('change', () => {
    if (!Q.editor || !r.checked) return;
    Q.editor.type = r.value;
    applyType();
  }));
  $('#q-form').addEventListener('submit', onEditorSave);
  $('#qe-cancel').addEventListener('click', closeEditor);
  $('#qe-preview').addEventListener('click', onEditorPreview);
  $('#preview-close').addEventListener('click', () => $('#preview-modal').classList.add('hidden'));

  $('#csv-file').addEventListener('change', onCsvFile);
  $('#csv-import').addEventListener('click', onCsvImport);
  $('#csv-cancel').addEventListener('click', () => $('#csv-modal').classList.add('hidden'));

  return { open };
})();
