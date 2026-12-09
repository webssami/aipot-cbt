/* =====================================================================
   AIPOT 2급 모의고사 - 응시자 화면 동작 코드
   ---------------------------------------------------------------------
   흐름: 회차 선택 + 이름/이메일 → 시험 시작(start_exam)
         → 문제 불러오기(get_exam_questions) → 5문제씩 풀기(+임시저장 save_progress)
         → 제출(submit_exam, 점수만 표시) → (다음날) 내 결과 확인(get_my_result)
   ※ 정답과 배점은 서버에만 있어서 이 파일에서는 절대 알 수 없습니다.
   ===================================================================== */
'use strict';

const PAGE_SIZE = 5;                    // 한 페이지에 보여줄 문제 수
const LS_SESSION = 'cbt:session';       // 진행 중인 응시 정보(이어 풀기용)
const LS_ANSWERS = 'cbt:answers:';      // 선택한 답 임시 저장(뒤에 응시 번호가 붙음)
const MARKS = ['①', '②', '③', '④'];

// 응시자 화면은 로그인이 필요 없으므로 로그인 정보를 저장하지 않습니다.
const db = createDb({ persistSession: false, autoRefreshToken: false, detectSessionInUrl: false });

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ---------- 화면 상태 ---------- */
const state = {
  exams: [],            // 응시 가능한 회차 목록
  selectedExamId: null,
  session: null,        // { examId, examTitle, name, submissionId, token }
  questions: [],        // 문제 목록 (정답 없음)
  answers: {},          // { "1": 2, "3": 4 }  문항번호 -> 선택한 보기
  page: 0,
  endsAtMs: 0,          // 종료 시각(서버 기준)
  offsetMs: 0,          // 서버 시간 - 내 PC 시간
  timerId: null,
  submitting: false,
  finished: false,
  nextAutoTry: 0,
  saveTimer: null,
  saving: false,
  dirty: false
};

/* =====================================================================
   작은 도구들
   ===================================================================== */

// 화면 요소를 만드는 도우미: h('div', {class:'a'}, '글자', 자식요소)
// 글자는 textContent 로만 넣기 때문에 문제 내용에 특수문자/태그가 있어도 안전합니다.
function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

function fmtNum(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return '-';
  return Number.isInteger(x) ? String(x) : x.toFixed(1);
}

function fmtDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : (s || '');
}

function fmtClock(totalSec) {
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  const p = (n) => String(n).padStart(2, '0');
  return hh > 0 ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

// 서버 오류 코드 → 학생에게 보여줄 안내 문구
const ERRORS = {
  INVALID_NAME: '이름을 확인해 주세요. (1~50자)',
  INVALID_EMAIL: '이메일 형식이 올바르지 않습니다.',
  EXAM_NOT_ACTIVE: '지금은 응시할 수 없는 회차입니다. 화면을 새로고침한 뒤 다시 선택해 주세요.',
  NO_QUESTIONS: '아직 문제가 등록되지 않은 회차입니다.',
  ALREADY_SUBMITTED: '이미 제출을 완료했습니다. 같은 회차는 한 번만 응시할 수 있습니다. (점수는 [내 결과 확인]에서 볼 수 있습니다)',
  EMAIL_USED_BY_OTHER_NAME: '이 이메일로 다른 이름의 응시 기록이 있습니다. 이름을 정확히 입력해 주세요.',
  INVALID_SUBMISSION: '응시 정보를 확인할 수 없습니다. 처음 화면에서 이름과 이메일로 다시 시작해 주세요.',
  TIME_OVER: '시험 시간이 종료되었습니다.',
  INVALID_ANSWERS: '답안 형식에 문제가 있습니다. 화면을 새로고침해 주세요.',
  CANNOT_SAVE: '답안을 저장할 수 없습니다. 시험 시간이 종료되었을 수 있습니다.',
  NOT_FOUND: '입력하신 이름과 이메일의 응시 기록을 찾을 수 없습니다. 응시할 때 입력한 정보와 똑같이 입력해 주세요.',
  NOT_SUBMITTED: '아직 제출하지 않은 응시 기록입니다. 시험 시간이 끝나면 자동으로 제출 처리되니, 그 뒤에 다시 확인해 주세요.'
};

function errCode(error) {
  const msg = (error && error.message) || '';
  return Object.keys(ERRORS).find((k) => msg.includes(k)) || null;
}

function errText(error) {
  const code = errCode(error);
  if (code) return ERRORS[code];
  const msg = (error && error.message) || '';
  if (/fetch|network|load failed/i.test(msg)) return '인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
  return '오류가 발생했습니다. 잠시 후 다시 시도해 주세요.';
}

// 브라우저 저장소(localStorage)는 사용이 막혀 있을 수 있어서 항상 try/catch 로 감쌉니다.
function lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function lsSet(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* 무시 */ } }
function lsDel(key) { try { localStorage.removeItem(key); } catch (e) { /* 무시 */ } }

function loadSession() {
  try { return JSON.parse(lsGet(LS_SESSION)); } catch (e) { return null; }
}
function saveSession(s) { lsSet(LS_SESSION, JSON.stringify(s)); }
function clearSession(s) {
  lsDel(LS_SESSION);
  if (s && s.submissionId) lsDel(LS_ANSWERS + s.submissionId);
}

function setBusy(btn, busy, busyText) {
  if (!btn) return;
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
  } else {
    btn.disabled = false;
    if (btn.dataset.label) btn.textContent = btn.dataset.label;
  }
}

/* ---------- 화면 전환 ---------- */
const VIEWS = ['view-home', 'view-exam', 'view-done', 'view-result'];
function showView(id) {
  VIEWS.forEach((v) => $('#' + v).classList.toggle('hidden', v !== id));
  window.scrollTo(0, 0);
}

function setTab(name) {
  $$('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $('#tab-take').classList.toggle('hidden', name !== 'take');
  $('#tab-result').classList.toggle('hidden', name !== 'result');
}

function showNotice(msg, warn) {
  const el = $('#home-notice');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('warn', !!warn);
}

/* ---------- 확인창(모달) ---------- */
let modalResolve = null;

function showModal({ title, lines = [], confirmText = '확인', cancelText = '취소', hideCancel = false }) {
  return new Promise((resolve) => {
    closeModal(false);
    $('#modal-title').textContent = title;
    $('#modal-body').replaceChildren(...lines.map((l) => h('p', { text: l })));
    $('#modal-ok').textContent = confirmText;
    $('#modal-cancel').textContent = cancelText;
    $('#modal-cancel').classList.toggle('hidden', hideCancel);
    modalResolve = resolve;
    $('#modal').classList.remove('hidden');
    $('#modal-ok').focus();
  });
}

function closeModal(result) {
  $('#modal').classList.add('hidden');
  if (modalResolve) {
    const r = modalResolve;
    modalResolve = null;
    r(result);
  }
}

/* ---------- 이미지 ---------- */
// 주소가 https:// 또는 data:image/ 로 시작하는 이미지만 허용합니다. (안전장치)
function safeSrc(src) {
  return typeof src === 'string' && /^(https:\/\/|data:image\/)/i.test(src.trim()) ? src.trim() : null;
}

function makeImage(src, alt, className, zoomOnClick) {
  const ok = safeSrc(src);
  if (!ok) return null;
  const img = h('img', { class: className, alt, loading: 'lazy' });
  img.src = ok;
  img.addEventListener('error', () => {
    img.replaceWith(h('div', { class: 'img-fail', text: '이미지를 불러올 수 없습니다' }));
  });
  if (zoomOnClick) img.addEventListener('click', () => openLightbox(ok, alt));
  return img;
}

function openLightbox(src, alt) {
  const img = $('#lb-img');
  img.src = src;
  img.alt = alt || '';
  $('#lightbox').classList.remove('hidden');
}
function closeLightbox() {
  $('#lightbox').classList.add('hidden');
  $('#lb-img').removeAttribute('src');
}

/* =====================================================================
   1. 시작 화면
   ===================================================================== */

// 주소의 ?level=1 또는 ?level=2 로 급수를 정합니다. (없으면 전체)
const LEVEL = (() => {
  try {
    const v = new URLSearchParams(location.search).get('level');
    return v === '1' || v === '2' ? Number(v) : null;
  } catch (e) { return null; }
})();
const byLevel = (e) => LEVEL === null || Number(e.level || 2) === LEVEL;

async function loadActiveExams() {
  const box = $('#exam-list');
  const { data, error } = await db.rpc('get_active_exams');
  if (error) {
    console.error(error);
    box.replaceChildren(h('p', { class: 'error', text: '회차 목록을 불러오지 못했습니다. ' + errText(error) }));
    return;
  }
  state.exams = (data || []).filter(byLevel);
  if (state.exams.length === 0) {
    box.replaceChildren(h('p', { class: 'muted', text: '지금 응시할 수 있는 모의고사가 없습니다.' }));
    return;
  }
  box.replaceChildren(...state.exams.map((e) =>
    h('label', { class: 'exam-card' },
      h('input', {
        type: 'radio', name: 'exam', value: e.id,
        onchange: () => { state.selectedExamId = e.id; $('#btn-start').disabled = false; }
      }),
      h('div', { class: 'exam-card-body' },
        h('strong', { text: e.title }),
        h('span', { text: `${fmtDate(e.exam_date)} · ${e.question_count}문제 · 제한시간 ${fmtNum(e.time_limit_minutes)}분` })
      )
    )
  ));
  // 회차가 하나뿐이면 자동 선택
  if (state.exams.length === 1) {
    const radio = box.querySelector('input[type="radio"]');
    radio.checked = true;
    state.selectedExamId = state.exams[0].id;
    $('#btn-start').disabled = false;
  }
}

async function loadReleasedExams() {
  const sel = $('#result-exam');
  const { data, error } = await db.rpc('get_released_exams');
  if (error) {
    console.error(error);
    sel.replaceChildren(h('option', { value: '', text: '불러오지 못했습니다' }));
    return;
  }
  const list = (data || []).filter(byLevel);
  if (list.length === 0) {
    sel.replaceChildren(h('option', { value: '', text: '아직 답안이 공개된 회차가 없습니다' }));
    sel.disabled = true;
    $('#btn-result').disabled = true;
    return;
  }
  sel.replaceChildren(...list.map((e) => h('option', { value: e.id, text: `${e.title} (${fmtDate(e.exam_date)})` })));
  sel.disabled = false;
  $('#btn-result').disabled = false;
}

function checkResumeBanner() {
  const s = loadSession();
  const banner = $('#resume-banner');
  if (s && s.submissionId && s.token) {
    $('#resume-title').textContent = s.examTitle || '모의고사';
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }
}

async function onResume() {
  const s = loadSession();
  if (!s) return;
  const btn = $('#btn-resume');
  setBusy(btn, true, '불러오는 중…');
  const r = await enterExam(s);
  setBusy(btn, false);
  if (!r.ok) {
    const code = errCode(r.error);
    if (['INVALID_SUBMISSION', 'ALREADY_SUBMITTED', 'TIME_OVER'].includes(code)) {
      clearSession(s);
      checkResumeBanner();
    }
    showNotice(errText(r.error), true);
  }
}

// 관리자가 선택해 둔 현재 연도·기수를 화면 맨 위에 보여 줍니다. (학생은 바꿀 수 없음)
async function loadCohortBar() {
  const bar = $('#cohort-bar');
  if (!bar) return;
  try {
    const { data, error } = await db.rpc('get_current_cohort');
    if (error || !data || !data.year || !data.no) { bar.classList.add('hidden'); return; }
    $('#cohort-text').textContent = `${data.year}년 ${data.no}기`;
    bar.classList.remove('hidden');
  } catch (e) { bar.classList.add('hidden'); }
}

async function onStart(e) {
  e.preventDefault();
  const errEl = $('#take-error');
  errEl.textContent = '';
  if (!state.selectedExamId) { errEl.textContent = '응시할 회차를 선택해 주세요.'; return; }

  const name = $('#in-name').value.trim();
  const email = $('#in-email').value.trim();
  if (!name) { errEl.textContent = '이름을 입력해 주세요.'; $('#in-name').focus(); return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { errEl.textContent = '이메일 형식이 올바르지 않습니다.'; $('#in-email').focus(); return; }

  const exam = state.exams.find((x) => x.id === state.selectedExamId);
  const ok = await showModal({
    title: '시험을 시작할까요?',
    lines: [
      `${exam.title}`,
      `${exam.question_count}문제 · 제한시간 ${fmtNum(exam.time_limit_minutes)}분`,
      `이름: ${name} / 이메일: ${email}`,
      '시작하면 바로 시간이 흐르고, 도중에 멈출 수 없습니다. 이름과 이메일이 맞는지 확인해 주세요.'
    ],
    confirmText: '시험 시작',
    cancelText: '취소'
  });
  if (!ok) return;

  const btn = $('#btn-start');
  setBusy(btn, true, '시작하는 중…');
  const { data, error } = await db.rpc('start_exam', {
    p_exam_id: exam.id, p_name: name, p_email: email
  });
  if (error) {
    setBusy(btn, false);
    console.error(error);
    errEl.textContent = errText(error);
    return;
  }
  const r = await enterExam({
    examId: exam.id, examTitle: exam.title, name,
    submissionId: data.submission_id, token: data.token
  });
  setBusy(btn, false);
  if (!r.ok) {
    console.error(r.error);
    errEl.textContent = errText(r.error);
  }
}

/* =====================================================================
   2. 시험 화면
   ===================================================================== */

const SHORT_MAX = 200;   // 주관식 답 최대 글자 수 (서버 검사와 같은 값)

function isShort(q) { return q && q.q_type === 'short'; }

// 답을 했는지: 객관식은 번호가 있으면, 주관식은 공백 아닌 글자가 있으면
function isAnswered(v) {
  if (v == null) return false;
  if (typeof v === 'string') return v.trim() !== '';
  return true;
}

function cleanAnswers(raw, questions) {
  const type = new Map(questions.map((q) => [String(q.q_no), q.q_type === 'short' ? 'short' : 'choice']));
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (!type.has(k)) continue;
      if (type.get(k) === 'short') {
        if (typeof v === 'string' && v.trim() !== '') out[k] = v.slice(0, SHORT_MAX);
      } else {
        const n = Number(v);
        if (typeof v !== 'string' && Number.isInteger(n) && n >= 1 && n <= 4) out[k] = n;
      }
    }
  }
  return out;
}

function persistAnswers() {
  if (state.session) lsSet(LS_ANSWERS + state.session.submissionId, JSON.stringify(state.answers));
}

// 서버에서 문제를 받아 시험 화면을 엽니다. (처음 시작 / 이어 풀기 모두 사용)
async function enterExam(s) {
  const { data, error } = await db.rpc('get_exam_questions', {
    p_submission_id: s.submissionId, p_token: s.token
  });
  if (error) return { ok: false, error };

  state.session = { examId: s.examId, examTitle: s.examTitle, name: s.name, submissionId: s.submissionId, token: s.token };
  saveSession(state.session);

  state.questions = (data.questions || []).slice().sort((a, b) => a.q_no - b.q_no);
  let local = null;
  try { local = JSON.parse(lsGet(LS_ANSWERS + s.submissionId)); } catch (e) { /* 무시 */ }
  // 이 PC에 저장된 답이 있으면 그것을, 없으면 서버에 저장된 답을 사용
  state.answers = cleanAnswers(local || data.answers, state.questions);
  persistAnswers();

  state.endsAtMs = Date.parse(data.ends_at);
  state.offsetMs = Date.parse(data.server_now) - Date.now();
  state.page = 0;
  state.finished = false;
  state.submitting = false;
  state.nextAutoTry = 0;

  $('#exam-title').textContent = data.exam_title || s.examTitle || '';
  setSaveStatus('idle');
  showView('view-exam');
  $('#sheet').classList.remove('open');
  renderSheet();
  renderPage();
  startTimer();
  return { ok: true };
}

/* ---------- 문제 그리기 ---------- */
function totalPages() { return Math.max(1, Math.ceil(state.questions.length / PAGE_SIZE)); }

function renderPage() {
  const start = state.page * PAGE_SIZE;
  const items = state.questions.slice(start, start + PAGE_SIZE);
  $('#question-list').replaceChildren(...items.map(renderQuestionCard));
  items.forEach((q) => refreshCard(q.q_no));
  updateNav();
  updateSheet();
}

function renderQuestionCard(q) {
  const images = (q.images || [])
    .map((src, i) => makeImage(src, `문제 ${q.q_no} 이미지 ${i + 1}`, 'q-img', true))
    .filter(Boolean);
  const choices = q.choices || [];
  const hasImage = choices.some((c) => safeSrc(c && c.image));

  return h('article', { class: 'q-card', id: 'q-' + q.q_no },
    h('div', { class: 'q-head' }, h('span', { class: 'q-no', text: `문제 ${q.q_no}` })),
    h('p', { class: 'q-text', text: q.question }),
    q.passage ? h('div', { class: 'q-passage', text: q.passage }) : null,
    images.length ? h('div', { class: 'q-images' }, images) : null,
    isShort(q)
      ? renderShortInput(q)
      : h('div', { class: 'choices' + (hasImage ? ' has-image' : ''), role: 'group', 'aria-label': `문제 ${q.q_no} 보기` },
          choices.map((c, i) => renderChoice(q, c || {}, i + 1)))
  );
}

function renderShortInput(q) {
  const input = h('input', {
    type: 'text', class: 'short-input', maxlength: String(SHORT_MAX), autocomplete: 'off',
    autocapitalize: 'off', spellcheck: 'false', placeholder: '정답을 입력하세요',
    'aria-label': `문제 ${q.q_no} 주관식 답`,
    oninput: () => setTextAnswer(q.q_no, input.value)
  });
  const saved = state.answers[q.q_no];
  if (typeof saved === 'string') input.value = saved;
  return h('div', { class: 'short-wrap' },
    input,
    h('p', { class: 'short-hint', text: '주관식 문제입니다. 띄어쓰기와 영문 대소문자는 구분하지 않습니다.' })
  );
}

function renderChoice(q, c, n) {
  const alt = `문제 ${q.q_no} 보기 ${n} 이미지`;
  const img = makeImage(c.image, alt, 'choice-img', false);
  const btn = h('button', {
    type: 'button', class: 'choice', 'data-choice': n, 'aria-pressed': 'false',
    onclick: () => setAnswer(q.q_no, n)
  },
    h('span', { class: 'choice-no', text: MARKS[n - 1] }),
    h('span', { class: 'choice-body' },
      c.text ? h('span', { class: 'choice-text', text: c.text }) : null,
      img)
  );
  const zoom = img
    ? h('button', {
        type: 'button', class: 'zoom-btn', 'aria-label': '이미지 확대', title: '이미지 확대',
        onclick: () => openLightbox(safeSrc(c.image), alt)
      }, '🔍')
    : null;
  return h('div', { class: 'choice-wrap' }, btn, zoom);
}

// 선택 표시만 갱신 (화면 전체를 다시 그리지 않아서 스크롤이 튀지 않습니다)
function refreshCard(qNo) {
  const card = document.getElementById('q-' + qNo);
  if (!card) return;
  const sel = state.answers[qNo];
  card.classList.toggle('answered', isAnswered(sel));
  card.querySelectorAll('.choice').forEach((btn) => {
    const on = Number(btn.dataset.choice) === sel;
    btn.classList.toggle('selected', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function setAnswer(qNo, n) {
  if (state.finished || state.submitting) return;
  if (state.answers[qNo] === n) delete state.answers[qNo];   // 같은 보기를 다시 누르면 선택 취소
  else state.answers[qNo] = n;
  persistAnswers();
  refreshCard(qNo);
  updateSheet();
  scheduleSave();
}

// 주관식: 글자를 칠 때마다 호출 (화면을 다시 그리지 않고 표시만 갱신)
function setTextAnswer(qNo, text) {
  if (state.finished || state.submitting) return;
  const v = String(text).slice(0, SHORT_MAX);
  if (v.trim() === '') delete state.answers[qNo];
  else state.answers[qNo] = v;
  persistAnswers();
  refreshCard(qNo);
  updateSheet();
  scheduleSave();
}

/* ---------- 이전/다음 페이지 ---------- */
function updateNav() {
  const total = totalPages();
  const last = state.page >= total - 1;
  $('#btn-prev').style.visibility = state.page === 0 ? 'hidden' : 'visible';
  $('#btn-next').classList.toggle('hidden', last);
  $('#btn-submit').classList.toggle('hidden', !last);   // 제출 버튼은 마지막 페이지에서만
  $('#nav-page').textContent = `${state.page + 1} / ${total} 페이지`;
  const start = state.page * PAGE_SIZE;
  const items = state.questions.slice(start, start + PAGE_SIZE);
  if (items.length) {
    $('#page-indicator').textContent = `${items[0].q_no}번 ~ ${items[items.length - 1].q_no}번 (전체 ${state.questions.length}문제)`;
  }
}

function changePage(delta) {
  const next = Math.min(totalPages() - 1, Math.max(0, state.page + delta));
  if (next === state.page) return;
  state.page = next;
  renderPage();
  window.scrollTo(0, 0);
  saveProgress();
}

/* ---------- 답안체크표 ---------- */
function renderSheet() {
  $('#sheet-grid').replaceChildren(...state.questions.map((q, idx) =>
    h('button', {
      type: 'button', class: 'sheet-btn', 'data-idx': idx, 'aria-label': `${q.q_no}번 문제로 이동`,
      onclick: () => goToQuestion(idx)
    }, String(q.q_no))
  ));
  updateSheet();
}

function updateSheet() {
  const start = state.page * PAGE_SIZE;
  const end = start + PAGE_SIZE;
  let answered = 0;
  $$('#sheet-grid .sheet-btn').forEach((btn) => {
    const idx = Number(btn.dataset.idx);
    const q = state.questions[idx];
    const done = isAnswered(state.answers[q.q_no]);
    if (done) answered++;
    btn.classList.toggle('answered', done);
    btn.classList.toggle('current', idx >= start && idx < end);
  });
  const total = state.questions.length;
  $('#sheet-count').textContent = `${answered} / ${total}`;
  $('#progress-text').textContent = `푼 문제 ${answered} / ${total}`;
  $('#progress-fill').style.width = total ? `${(answered / total) * 100}%` : '0';
  $('#sheet-toggle').textContent = `답안체크표 (${answered}/${total})`;
}

function goToQuestion(idx) {
  const page = Math.floor(idx / PAGE_SIZE);
  if (page !== state.page) {
    state.page = page;
    renderPage();
  }
  $('#sheet').classList.remove('open');
  const card = document.getElementById('q-' + state.questions[idx].q_no);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.add('flash');
    setTimeout(() => card.classList.remove('flash'), 1200);
  }
}

/* ---------- 임시저장 (선택한 답을 서버에도 보관) ---------- */
function setSaveStatus(kind) {
  const el = $('#save-status');
  el.dataset.state = kind;
  el.textContent = ({ saving: '저장 중…', saved: '자동 저장됨', error: '저장 실패 (인터넷 확인)' })[kind] || '';
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveProgress, 700);
}

async function saveProgress() {
  clearTimeout(state.saveTimer);
  if (!state.session || state.finished || state.submitting) return;
  if (state.saving) { state.dirty = true; return; }   // 저장 중이면 끝난 뒤 한 번 더
  state.saving = true;
  setSaveStatus('saving');
  let failed = false;
  do {
    state.dirty = false;
    const { error } = await db.rpc('save_progress', {
      p_submission_id: state.session.submissionId,
      p_token: state.session.token,
      p_answers: state.answers
    });
    if (error) { console.warn('save_progress', error); failed = true; }
  } while (state.dirty && state.session && !state.finished);
  state.saving = false;
  setSaveStatus(failed ? 'error' : 'saved');
}

/* ---------- 타이머 ---------- */
function remainingMs() { return state.endsAtMs - (Date.now() + state.offsetMs); }

function startTimer() {
  stopTimer();
  tick();
  state.timerId = setInterval(tick, 250);
}
function stopTimer() {
  if (state.timerId) clearInterval(state.timerId);
  state.timerId = null;
}

function tick() {
  const ms = remainingMs();
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const el = $('#timer');
  el.textContent = fmtClock(sec);
  el.classList.toggle('warn', sec <= 300);     // 5분 이하이면 빨간색 경고
  if (ms <= 0 && !state.submitting && !state.finished && Date.now() >= state.nextAutoTry) {
    doSubmit(true);                            // 시간 종료 → 자동 제출
  }
}

/* ---------- 제출 ---------- */
async function onSubmitClick() {
  if (state.submitting || state.finished) return;
  const blank = state.questions.filter((q) => !isAnswered(state.answers[q.q_no])).map((q) => q.q_no);
  const lines = blank.length
    ? [`아직 풀지 않은 문제가 ${blank.length}개 있습니다.`, `미응답: ${blank.join(', ')}번`, '그래도 제출하시겠습니까?', '제출 후에는 수정할 수 없습니다.']
    : ['모든 문제에 답했습니다.', '제출 후에는 수정할 수 없습니다.'];
  const ok = await showModal({ title: '제출하시겠습니까?', lines, confirmText: '제출하기', cancelText: '돌아가기' });
  if (ok) doSubmit(false);
}

async function doSubmit(auto) {
  if (state.submitting || state.finished || !state.session) return;
  state.submitting = true;
  clearTimeout(state.saveTimer);
  const btn = $('#btn-submit');
  setBusy(btn, true, '제출 중…');

  const { data, error } = await db.rpc('submit_exam', {
    p_submission_id: state.session.submissionId,
    p_token: state.session.token,
    p_answers: state.answers,
    p_auto: !!auto
  });

  state.submitting = false;
  setBusy(btn, false);

  if (error) {
    console.error(error);
    if (auto) {
      // 시간 종료 후 자동 제출이 실패하면 3초 간격으로 다시 시도 (서버가 종료 후 2분까지 인정)
      state.nextAutoTry = Date.now() + 3000;
      setSaveStatus('error');
      $('#save-status').textContent = '자동 제출 재시도 중… 인터넷 연결을 확인해 주세요';
    } else {
      await showModal({ title: '제출하지 못했습니다', lines: [errText(error), '선택한 답은 유지되어 있습니다. 다시 시도해 주세요.'], confirmText: '확인', hideCancel: true });
    }
    return;
  }
  finish(data, auto);
}

function finish(result, auto) {
  state.finished = true;
  stopTimer();
  closeModal(false);
  const s = state.session;
  clearSession(s);
  $('#done-name').textContent = `${s.examTitle} · ${s.name} 님`;
  $('#done-score').textContent = fmtNum(result.total_score);
  $('#done-max').textContent = fmtNum(result.max_score);
  $('#done-auto').classList.toggle('hidden', !auto);
  showView('view-done');
}

/* =====================================================================
   4. 내 결과 확인 (시험 다음날~)
   ===================================================================== */

async function onResultSubmit(e) {
  e.preventDefault();
  const msg = $('#result-msg');
  msg.textContent = '';
  msg.style.color = '';
  const examId = $('#result-exam').value;
  const name = $('#result-name').value.trim();
  const email = $('#result-email').value.trim();
  if (!examId) { msg.textContent = '회차를 선택해 주세요.'; return; }
  if (!name) { msg.textContent = '이름을 입력해 주세요.'; return; }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { msg.textContent = '이메일 형식이 올바르지 않습니다.'; return; }

  const btn = $('#btn-result');
  setBusy(btn, true, '확인하는 중…');
  const { data, error } = await db.rpc('get_my_result', { p_exam_id: examId, p_name: name, p_email: email });
  setBusy(btn, false);

  if (error) {
    console.error(error);
    msg.textContent = errText(error);
    return;
  }
  if (!data.released) {
    msg.style.color = '#92400e';
    msg.textContent = `답안은 시험 다음날부터 확인할 수 있습니다. (내 점수: ${fmtNum(data.total_score)} / ${fmtNum(data.max_score)}점)`;
    return;
  }
  renderResult(data);
}

function renderResult(d) {
  const items = d.items || [];
  const correct = items.filter((i) => i.is_correct).length;
  const blank = items.filter(noAnswerOf).length;
  const wrong = items.length - correct - blank;

  $('#rs-title').textContent = d.exam_title;
  $('#rs-name').textContent = `${d.name} 님의 결과`;
  $('#rs-summary').textContent = `정답 ${correct}문제 · 오답 ${wrong}문제 · 미응답 ${blank}문제`;
  $('#rs-score').textContent = `${fmtNum(d.total_score)} / ${fmtNum(d.max_score)}점`;
  $('#rs-items').replaceChildren(...items.map(renderResultItem));
  showView('view-result');
}

function noAnswerOf(it) {
  return it.q_type === 'short' ? !isAnswered(it.my_text) : it.my_answer == null;
}

function renderShortResult(it) {
  const mine = isAnswered(it.my_text) ? it.my_text : '(답을 쓰지 않았습니다)';
  const accepted = (it.accepted_answers || []).join('  /  ');
  return h('div', { class: 'short-result' },
    h('div', { class: 'sr-row ' + (it.is_correct ? 'ok' : 'bad') },
      h('span', { class: 'sr-label', text: '내 답' }),
      h('span', { class: 'sr-value' + (isAnswered(it.my_text) ? '' : ' empty'), text: mine })),
    h('div', { class: 'sr-row ok' },
      h('span', { class: 'sr-label', text: it.accepted_answers && it.accepted_answers.length > 1 ? '정답(모두 인정)' : '정답' }),
      h('span', { class: 'sr-value', text: accepted }))
  );
}

function renderResultItem(it) {
  const noAnswer = noAnswerOf(it);
  const status = noAnswer ? 'blank' : (it.is_correct ? 'ok' : 'bad');
  const label = noAnswer ? '미응답' : (it.is_correct ? '정답' : '오답');

  const images = (it.images || [])
    .map((src, i) => makeImage(src, `문제 ${it.q_no} 이미지 ${i + 1}`, 'q-img', true))
    .filter(Boolean);

  const choices = (it.choices || []).map((c, i) => {
    const n = i + 1;
    const isCorrect = n === it.correct_answer;
    const isMine = n === it.my_answer;
    const img = makeImage((c || {}).image, `문제 ${it.q_no} 보기 ${n} 이미지`, 'choice-img', true);
    const tags = [];
    if (isMine) tags.push(h('span', { class: 'tag ' + (isCorrect ? 'ok' : 'bad'), text: '내 선택' }));
    if (isCorrect) tags.push(h('span', { class: 'tag ok', text: '정답' }));
    return h('div', { class: 'rc' + (isCorrect ? ' correct' : '') + (isMine && !isCorrect ? ' wrong' : '') },
      h('span', { class: 'choice-no', text: MARKS[i] }),
      h('div', { class: 'choice-body' },
        (c && c.text) ? h('span', { class: 'choice-text', text: c.text }) : null,
        img,
        tags.length ? h('div', { class: 'rc-tags' }, tags) : null)
    );
  });

  return h('article', { class: 'r-card ' + status },
    h('div', { class: 'r-head' },
      h('span', { class: 'q-no', text: `문제 ${it.q_no}` }),
      h('span', { class: 'badge ' + status, text: label }),
      h('span', { class: 'r-score', text: `${fmtNum(it.score_earned)} / ${fmtNum(it.score)}점` })
    ),
    h('p', { class: 'q-text', text: it.question }),
    it.passage ? h('div', { class: 'q-passage', text: it.passage }) : null,
    images.length ? h('div', { class: 'q-images' }, images) : null,
    it.q_type === 'short' ? renderShortResult(it) : h('div', { class: 'rc-list' }, choices),
    it.explanation ? h('div', { class: 'explain' }, h('strong', { text: '해설' }), h('p', { text: it.explanation })) : null
  );
}

/* =====================================================================
   시작
   ===================================================================== */

function bindEvents() {
  $$('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('#take-form').addEventListener('submit', onStart);
  $('#result-form').addEventListener('submit', onResultSubmit);
  $('#btn-resume').addEventListener('click', onResume);

  $('#btn-prev').addEventListener('click', () => changePage(-1));
  $('#btn-next').addEventListener('click', () => changePage(1));
  $('#btn-submit').addEventListener('click', onSubmitClick);
  $('#sheet-toggle').addEventListener('click', () => $('#sheet').classList.toggle('open'));

  $('#btn-home').addEventListener('click', () => location.reload());
  $('#btn-result-back').addEventListener('click', () => location.reload());

  $('#modal-ok').addEventListener('click', () => closeModal(true));
  $('#modal-cancel').addEventListener('click', () => closeModal(false));
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(false); });
  $('#lightbox').addEventListener('click', closeLightbox);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('#lightbox').classList.contains('hidden')) closeLightbox();
    else if (!$('#modal').classList.contains('hidden')) closeModal(false);
  });

  // 탭을 숨기거나 닫기 직전에 답을 서버에 저장
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveProgress();
  });
  // 시험 도중 실수로 창을 닫거나 새로고침하려 하면 한 번 물어봄
  window.addEventListener('beforeunload', (e) => {
    if (state.session && !state.finished && !$('#view-exam').classList.contains('hidden')) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

async function init() {
  if (CBT_CONFIG_ERROR || !db) {
    const box = $('#config-error');
    box.textContent = CBT_CONFIG_ERROR || 'Supabase 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.';
    box.classList.remove('hidden');
    $('#exam-list').replaceChildren(h('p', { class: 'muted', text: '설정이 끝나면 회차가 표시됩니다.' }));
    return;
  }
  if (!window.supabase) {
    const box = $('#config-error');
    box.textContent = 'Supabase 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.';
    box.classList.remove('hidden');
    return;
  }
  bindEvents();
  checkResumeBanner();
  if (LEVEL) {
    document.title = `AIPOT ${LEVEL}급 모의고사`;
    const logo = document.querySelector('.logo');
    if (logo) { logo.childNodes[0].textContent = `AIPOT ${LEVEL}급 `; logo.href = `exam.html?level=${LEVEL}`; }
  }
  await Promise.all([loadCohortBar(), loadActiveExams(), loadReleasedExams()]);
}

// bindEvents 는 연결이 정상일 때만 실행됩니다.
init();
