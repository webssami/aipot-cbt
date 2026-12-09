/* =====================================================================
   AIPOT 2급 모의고사 - 관리자 화면 동작 코드 (3단계-1: 로그인 + 회차 관리)
   ---------------------------------------------------------------------
   - 로그인: Supabase Auth (이메일 + 비밀번호)
   - 관리자 확인: is_admin() 함수 (admins 표에 등록된 이메일만 통과)
   - 회차 목록: admin_exam_summary() 함수 (문제 수 / 제한시간 / 배점 합계 / 응시자 수 포함)
   - 회차 만들기·수정·삭제, 활성화·답안 공개 토글: exams 표 직접 수정
     (보안 정책(RLS)이 관리자만 허용하므로, 관리자가 아니면 서버가 거부합니다)
   ※ 문제 등록은 admin-questions.js, 응시자 점수는 admin-results.js 에 있습니다.
     (이 파일의 공용 도구 h, fmtNum, showConfirm, showNotice, state 등을 같이 씁니다)
   ===================================================================== */
'use strict';

// 관리자는 로그인 상태를 브라우저에 저장합니다. (공용 PC에서는 반드시 [로그아웃])
const db = createDb({ persistSession: true, autoRefreshToken: true, detectSessionInUrl: false });

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const state = {
  exams: [],
  editingId: null,     // 수정 중인 회차 id (새로 만들기면 null)
  busy: false,         // 저장/삭제 중복 클릭 방지
  confirmResolve: null,
  confirmType: null,
  section: 'exams',    // 현재 화면: exams / questions / results
  currentExamId: null  // 문제 등록·응시자 점수 화면에서 선택한 회차
};

// 회차 목록이 새로 불러와질 때마다 실행할 함수들 (admin-questions.js, admin-results.js 가 등록)
const examHooks = [];

const SECTION_TITLES = { exams: '회차 관리', questions: '문제 등록', results: '응시자 점수', report: '기수별 성적표' };

/* =====================================================================
   작은 도구들
   ===================================================================== */

// 화면 요소 만들기 도우미 (글자는 textContent 로만 넣어서 특수문자/태그가 있어도 안전)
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

/* 주관식 비교용 글자 정리 (공백 모두 제거 + 소문자 + 유니코드 정리)
   ※ SQL 06번의 _norm_answer 와 같은 규칙입니다. 한쪽만 바꾸지 마세요. */
function normAnswer(v) {
  return String(v == null ? '' : v).normalize('NFC').toLowerCase().replace(/[ \t\r\n\u00a0\u3000\u200b\ufeff]+/g, '');
}

// 한 문제에 대한 응시자 답(v)이 정답인지 (객관식/주관식 공통)
function isCorrectAnswer(q, v) {
  if (q.q_type === 'short') {
    const mine = normAnswer(v);
    return mine !== '' && (q.accepted_answers || []).some((a) => normAnswer(a) === mine);
  }
  return v !== null && v !== undefined && typeof v !== 'string' && Number(v) === q.answer;
}

// 응시자 답이 비어 있는지
function isBlankAnswer(q, v) {
  if (q.q_type === 'short') return normAnswer(v) === '';
  const n = Number(v);
  return typeof v === 'string' || !Number.isInteger(n) || n < 1 || n > 4;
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

// 한국 시간 기준 오늘 날짜 (YYYY-MM-DD). PC 시간대가 달라도 서버(Asia/Seoul)와 같은 기준을 씁니다.
function todayKst() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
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

function showNotice(msg, warn) {
  const el = $('#app-notice');
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
  el.classList.toggle('warn', !!warn);
  if (msg) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });   // 긴 목록에서도 안내가 보이게
}

const VIEWS = ['view-loading', 'view-login', 'view-app'];
function showView(id) {
  VIEWS.forEach((v) => $('#' + v).classList.toggle('hidden', v !== id));
}

/* ---------- 오류 문구 ---------- */
function isAuthExpired(error) {
  const msg = ((error && error.message) || '') + ' ' + ((error && error.code) || '');
  return /JWT|PGRST30[1-3]|token.*expired|not authenticated/i.test(msg) || (error && error.status === 401);
}

function errText(error) {
  const msg = (error && error.message) || '';
  if (msg.includes('NO_QUESTIONS_CANNOT_ACTIVATE')) return '문제가 하나도 없는 회차는 활성화할 수 없습니다. 먼저 문제를 등록해 주세요.';
  if (msg.includes('FORBIDDEN') || /row-level security|permission denied|42501/i.test(msg + (error.code || ''))) {
    return '관리자 권한이 없습니다. admins 표에 이 계정의 이메일(영문 소문자)이 등록되어 있는지 확인해 주세요.';
  }
  if (isAuthExpired(error)) return '로그인 시간이 만료되었습니다. 다시 로그인해 주세요.';
  if (/fetch|network|load failed/i.test(msg)) return '인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
  return '오류가 발생했습니다: ' + (msg || '알 수 없는 오류');
}

// 요청 실패 처리: 로그인 만료면 로그인 화면으로 보냄
async function handleFailure(error, fallbackNoticeEl) {
  console.error(error);
  if (isAuthExpired(error)) {
    await db.auth.signOut().catch(() => {});
    showLogin('로그인 시간이 만료되었습니다. 다시 로그인해 주세요.');
    return;
  }
  const text = errText(error);
  if (fallbackNoticeEl) fallbackNoticeEl.textContent = text;
  else showNotice(text, true);
}

/* =====================================================================
   1. 로그인 / 로그아웃
   ===================================================================== */

function showLogin(message) {
  $('#login-password').value = '';
  $('#login-error').textContent = message || '';
  showView('view-login');
  closeAllModals();
}

function loginErrorText(error) {
  const msg = ((error && error.message) || '') + ' ' + ((error && error.code) || '');
  if (/invalid login credentials|invalid_credentials/i.test(msg)) return '이메일 또는 비밀번호가 올바르지 않습니다.';
  if (/email not confirmed|email_not_confirmed/i.test(msg)) return '이메일 인증이 되지 않은 계정입니다. Supabase에서 해당 사용자의 Auto Confirm을 켜거나 인증을 완료해 주세요.';
  if (/rate limit|too many|over_request_rate_limit/i.test(msg)) return '시도 횟수가 많습니다. 잠시 후 다시 시도해 주세요.';
  if (/fetch|network|load failed/i.test(msg)) return '인터넷 연결을 확인한 뒤 다시 시도해 주세요.';
  return '로그인하지 못했습니다: ' + (error.message || '알 수 없는 오류');
}

async function onLogin(e) {
  e.preventDefault();
  const err = $('#login-error');
  err.textContent = '';
  const email = $('#login-email').value.trim().toLowerCase();
  const password = $('#login-password').value;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { err.textContent = '이메일 형식이 올바르지 않습니다.'; $('#login-email').focus(); return; }
  if (!password) { err.textContent = '비밀번호를 입력해 주세요.'; $('#login-password').focus(); return; }

  const btn = $('#btn-login');
  setBusy(btn, true, '로그인 중…');
  const { error } = await db.auth.signInWithPassword({ email, password });
  if (error) {
    setBusy(btn, false);
    err.textContent = loginErrorText(error);
    return;
  }
  const ok = await enterAdmin();
  setBusy(btn, false);
  if (!ok) $('#login-password').value = '';
}

// 로그인된 사람이 "관리자 목록(admins)"에 있는지 서버에 확인한 뒤 관리자 화면을 엽니다.
async function enterAdmin() {
  const { data, error } = await db.rpc('is_admin');
  if (error) {
    console.error(error);
    await db.auth.signOut().catch(() => {});
    showLogin('관리자 확인에 실패했습니다. SQL(01, 02번)을 모두 실행했는지 확인해 주세요. (' + (error.message || '') + ')');
    return false;
  }
  if (data !== true) {
    await db.auth.signOut().catch(() => {});
    showLogin('이 계정은 관리자로 등록되어 있지 않습니다. Supabase의 admins 표에 이메일을 등록해 주세요.');
    return false;
  }
  const { data: sess } = await db.auth.getSession();
  $('#admin-email').textContent = (sess && sess.session && sess.session.user.email) || '';
  showNotice('');
  showView('view-app');
  await loadExams();
  goSection('exams');
  return true;
}

async function onLogout() {
  await db.auth.signOut().catch(() => {});
  showLogin('로그아웃되었습니다.');
}

/* =====================================================================
   2. 회차 목록
   ===================================================================== */

async function loadExams() {
  const tbody = $('#exam-rows');
  const { data, error } = await db.rpc('admin_exam_summary');
  if (error) {
    await handleFailure(error);
    if (!$('#view-app').classList.contains('hidden')) {
      tbody.replaceChildren(h('tr', null,
        h('td', { colspan: '8', class: 'empty' },
          '회차 목록을 불러오지 못했습니다. ',
          h('button', { type: 'button', class: 'btn small', onclick: loadExams }, '다시 시도'))));
    }
    return;
  }
  state.exams = data || [];
  renderExams();
  examHooks.forEach((fn) => fn());
}

function renderExams() {
  const tbody = $('#exam-rows');
  if (state.exams.length === 0) {
    tbody.replaceChildren(h('tr', null,
      h('td', { colspan: '8', class: 'empty', text: '아직 회차가 없습니다. [+ 새 회차 만들기]로 첫 회차를 만들어 보세요.' })));
    return;
  }
  tbody.replaceChildren(...state.exams.map(renderRow));
}

function makeSwitch(checked, label, onChange) {
  const input = h('input', { type: 'checkbox', role: 'switch', 'aria-label': label });
  input.checked = checked;
  input.addEventListener('change', () => onChange(input));
  return h('label', { class: 'switch' }, input, h('span', { class: 'slider' }));
}

function renderRow(e) {
  const today = todayKst();
  const autoReleased = today > e.exam_date;           // 시험일 다음날 0시(한국 시간) 이후

  let activeNote = null;
  if (e.question_count === 0) activeNote = h('span', { class: 'toggle-note', text: '문제를 먼저 등록하세요' });
  else activeNote = h('span', { class: 'toggle-note' + (e.is_active ? ' on' : ''), text: e.is_active ? '학생 화면에 표시 중' : '학생에게 숨김' });

  let openNote;
  if (e.answers_open) openNote = h('span', { class: 'toggle-note on', text: '공개 중' });
  else if (autoReleased) openNote = h('span', { class: 'toggle-note on', text: '날짜 기준 자동 공개 중' });
  else openNote = h('span', { class: 'toggle-note', text: '시험일 다음날 자동 공개' });

  return h('tr', null,
    h('td', null,
      h('div', { class: 'exam-name', text: e.title }),
      h('div', { class: 'exam-sub', text: `${e.level || 2}급 · 시험일 ${fmtDate(e.exam_date)}` })),
    h('td', { class: 'num' }, e.question_count === 0
      ? h('span', { class: 'zero', text: '0문제' })
      : `${e.question_count}문제`),
    h('td', { class: 'num' },
      h('div', { text: `${fmtNum(e.time_limit_minutes)}분` }),
      h('div', { class: 'exam-sub', text: `문제당 ${fmtNum(e.minutes_per_question)}분` })),
    h('td', { class: 'num', text: `${fmtNum(e.total_score)}점` }),
    h('td', { class: 'num', text: `${e.submission_count}명` }),
    h('td', { class: 'ctr' },
      h('div', { class: 'toggle-cell' },
        makeSwitch(e.is_active, `${e.title} 활성화`, (input) => onToggleActive(e, input)),
        activeNote)),
    h('td', { class: 'ctr' },
      h('div', { class: 'toggle-cell' },
        makeSwitch(e.answers_open, `${e.title} 답안 공개`, (input) => onToggleOpen(e, input)),
        openNote)),
    h('td', { class: 'ctr' },
      h('div', { class: 'row-actions' },
        h('button', { type: 'button', class: 'btn small soft', onclick: () => goSection('questions', e.id) }, '문제 관리'),
        h('button', { type: 'button', class: 'btn small soft', onclick: () => goSection('results', e.id) }, '점수 확인'),
        h('button', { type: 'button', class: 'btn small', onclick: () => openExamModal(e) }, '수정'),
        h('button', { type: 'button', class: 'btn small danger-line', onclick: () => onDelete(e) }, '삭제')))
  );
}

/* =====================================================================
   화면(메뉴) 전환: 회차 관리 / 문제 등록 / 응시자 점수
   ===================================================================== */

function goSection(name, examId) {
  state.section = name;
  if (examId) state.currentExamId = examId;
  document.querySelectorAll('.side-item').forEach((b) => {
    const on = b.dataset.section === name;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  ['exams', 'questions', 'results', 'report'].forEach((s) => $('#sec-' + s).classList.toggle('hidden', s !== name));
  $('#page-title').textContent = SECTION_TITLES[name];
  showNotice('');
  window.scrollTo(0, 0);
  // 다른 화면에서 바뀐 내용(문제 수, 응시자 수)을 반영하도록 목록을 새로 받은 뒤 열기
  if (name === 'questions' && typeof QuestionsView !== 'undefined') loadExams().then(() => QuestionsView.open());
  if (name === 'exams' && typeof CohortSetting !== 'undefined') CohortSetting.load();
  if (name === 'report' && typeof ReportView !== 'undefined') loadExams().then(() => ReportView.open());
  if (name === 'results' && typeof ResultsView !== 'undefined') loadExams().then(() => ResultsView.open());
}

// 회차 선택 칸(select)을 현재 회차 목록으로 채우는 공용 함수
function fillExamSelect(sel) {
  const prev = state.currentExamId;
  sel.replaceChildren(...state.exams.map((e) => h('option', { value: e.id, text: `[${e.level || 2}급] ${e.title} (${fmtDate(e.exam_date)})` })));
  const exists = state.exams.some((e) => e.id === prev);
  state.currentExamId = exists ? prev : (state.exams[0] ? state.exams[0].id : null);
  if (state.currentExamId) sel.value = state.currentExamId;
  sel.disabled = state.exams.length === 0;
}

function currentExam() {
  return state.exams.find((e) => e.id === state.currentExamId) || null;
}

/* ---------- 토글 ---------- */

// 회차 한 줄을 수정합니다. 수정된 줄이 0개면(= 권한 없음) 오류로 취급합니다.
async function updateExam(id, fields) {
  const { data, error } = await db.from('exams').update(fields).eq('id', id).select('id');
  if (error) return { error };
  if (!data || data.length === 0) return { error: { message: 'FORBIDDEN' } };
  return { error: null };
}

async function onToggleActive(exam, input) {
  const want = input.checked;
  if (want && exam.question_count === 0) {
    input.checked = false;
    showNotice('문제가 하나도 없는 회차는 활성화할 수 없습니다. 먼저 문제를 등록해 주세요.', true);
    return;
  }
  input.disabled = true;
  showNotice('');
  const { error } = await updateExam(exam.id, { is_active: want });
  if (error) {
    await handleFailure(error);
  } else {
    showNotice(want
      ? `「${exam.title}」을(를) 활성화했습니다. 이제 학생 화면에 표시됩니다.`
      : `「${exam.title}」을(를) 비활성화했습니다. 새로 시작할 수 없고, 이미 응시 중인 학생은 이어서 제출할 수 있습니다.`);
  }
  await loadExams();      // 화면을 서버 상태로 다시 맞춤 (실패했을 때 스위치도 원래대로 돌아감)
}

async function onToggleOpen(exam, input) {
  const want = input.checked;
  input.disabled = true;
  showNotice('');
  const { error } = await updateExam(exam.id, { answers_open: want });
  if (error) {
    await handleFailure(error);
  } else {
    showNotice(want
      ? `「${exam.title}」의 답안을 공개했습니다. 학생이 [내 결과 확인]에서 문제별 정답과 해설을 볼 수 있습니다.`
      : `「${exam.title}」의 답안 공개를 껐습니다. (시험일 다음날 0시 이후에는 날짜 기준으로 자동 공개됩니다)`);
  }
  await loadExams();
}

/* =====================================================================
   3. 회차 만들기 / 수정
   ===================================================================== */

function openExamModal(exam) {
  state.editingId = exam ? exam.id : null;
  $('#exam-modal-title').textContent = exam ? '회차 수정' : '새 회차 만들기';
  $('#f-level').value = exam ? String(exam.level || 2) : '2';
  $('#f-title').value = exam ? exam.title : '';
  $('#f-date').value = exam ? exam.exam_date : todayKst();
  $('#f-minutes').value = exam ? fmtNum(exam.minutes_per_question) : '1';
  $('#exam-form-error').textContent = '';
  $('#exam-modal').classList.remove('hidden');
  $('#f-title').focus();
}

function closeExamModal() {
  $('#exam-modal').classList.add('hidden');
  state.editingId = null;
}

async function onExamSave(e) {
  e.preventDefault();
  if (state.busy) return;
  const err = $('#exam-form-error');
  err.textContent = '';

  const title = $('#f-title').value.trim();
  const date = $('#f-date').value;
  const minutes = Number($('#f-minutes').value);
  if (!title) { err.textContent = '회차 이름을 입력해 주세요.'; $('#f-title').focus(); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { err.textContent = '시험일을 선택해 주세요.'; $('#f-date').focus(); return; }
  if (!Number.isFinite(minutes) || minutes < 0.5 || minutes > 60 || Math.round(minutes * 10) / 10 !== minutes) {
    err.textContent = '문제당 시간은 0.5~60분 사이로, 소수 첫째 자리까지만 입력해 주세요.';
    $('#f-minutes').focus();
    return;
  }

  const level = Number($('#f-level').value) === 1 ? 1 : 2;
  const fields = { title, level, exam_date: date, minutes_per_question: minutes };

  // 이미 응시자가 있는 회차의 시간/날짜를 바꾸면 영향이 있어서 한 번 더 확인
  if (state.editingId) {
    const old = state.exams.find((x) => x.id === state.editingId);
    if (old && old.submission_count > 0 &&
        (Number(old.minutes_per_question) !== minutes || old.exam_date !== date)) {
      const ok = await showConfirm({
        title: '응시 기록이 있는 회차입니다',
        lines: [
          `이 회차에는 이미 ${old.submission_count}명의 응시 기록이 있습니다.`,
          '문제당 시간을 바꾸면 이후 새로 시작하는 학생부터 적용되고, 이미 시작한 학생의 종료 시각은 바뀌지 않습니다.',
          '시험일을 바꾸면 답안 자동 공개 시점이 달라집니다.'
        ],
        confirmText: '그래도 저장'
      });
      if (!ok) return;
    }
  }

  state.busy = true;
  const btn = $('#exam-save');
  setBusy(btn, true, '저장 중…');

  let error = null;
  if (state.editingId) {
    ({ error } = await updateExam(state.editingId, fields));
  } else {
    const res = await db.from('exams').insert(fields).select('id');
    error = res.error || ((!res.data || res.data.length === 0) ? { message: 'FORBIDDEN' } : null);
  }

  state.busy = false;
  setBusy(btn, false);

  if (error) {
    await handleFailure(error, err);
    return;
  }
  const created = !state.editingId;
  closeExamModal();
  showNotice(created
    ? `「${title}」 회차를 만들었습니다. 문제를 등록한 뒤 활성화해 주세요.`
    : `「${title}」 회차를 수정했습니다.`);
  await loadExams();
}

/* =====================================================================
   4. 회차 삭제
   ===================================================================== */

async function onDelete(exam) {
  const hasData = exam.question_count > 0 || exam.submission_count > 0;
  const lines = [`「${exam.title}」 회차를 삭제합니다.`];
  if (hasData) {
    lines.push({ warn: true, text: `등록된 문제 ${exam.question_count}개와 응시 기록 ${exam.submission_count}건이 함께 삭제되며, 되돌릴 수 없습니다.` });
    lines.push('점수 기록이 필요하다면 먼저 CSV로 내려받아 보관하세요. (응시자 점수 화면은 다음 단계에서 추가됩니다)');
  }
  const ok = await showConfirm({
    title: '회차를 삭제할까요?',
    lines,
    confirmText: '삭제',
    danger: true,
    typeWord: hasData ? '삭제' : null
  });
  if (!ok) return;

  showNotice('');
  const { data, error } = await db.from('exams').delete().eq('id', exam.id).select('id');
  if (!error && (!data || data.length === 0)) {
    await handleFailure({ message: 'FORBIDDEN' });
  } else if (error) {
    await handleFailure(error);
  } else {
    showNotice(`「${exam.title}」 회차를 삭제했습니다.`);
  }
  await loadExams();
}

/* =====================================================================
   확인창 (글자 입력으로 한 번 더 확인하는 기능 포함)
   ===================================================================== */

function showConfirm({ title, lines = [], confirmText = '확인', danger = false, typeWord = null }) {
  return new Promise((resolve) => {
    resolveConfirm(false);
    $('#confirm-title').textContent = title;
    $('#confirm-body').replaceChildren(...lines.map((l) =>
      typeof l === 'string' ? h('p', { text: l }) : h('p', { class: l.warn ? 'warn-text' : '', text: l.text })));

    const ok = $('#confirm-ok');
    ok.textContent = confirmText;
    ok.className = 'btn ' + (danger ? 'danger' : 'primary');

    const typebox = $('#confirm-typebox');
    const input = $('#confirm-type-input');
    state.confirmType = typeWord;
    if (typeWord) {
      typebox.classList.remove('hidden');
      $('#confirm-type-label').textContent = `계속하려면 "${typeWord}"를 입력하세요`;
      input.value = '';
      ok.disabled = true;
    } else {
      typebox.classList.add('hidden');
      ok.disabled = false;
    }

    state.confirmResolve = resolve;
    $('#confirm-modal').classList.remove('hidden');
    (typeWord ? input : ok).focus();
  });
}

function resolveConfirm(result) {
  $('#confirm-modal').classList.add('hidden');
  if (state.confirmResolve) {
    const r = state.confirmResolve;
    state.confirmResolve = null;
    r(result);
  }
}

function closeAllModals() {
  document.querySelectorAll('.modal').forEach((m) => m.classList.add('hidden'));
  state.editingId = null;
  resolveConfirm(false);
}

// Esc 키: 맨 위에 떠 있는 창부터 닫기 (확인창 → 미리보기 → 나머지)
function closeTopModal() {
  if (!$('#confirm-modal').classList.contains('hidden')) { resolveConfirm(false); return; }
  for (const id of ['preview-modal', 'csv-modal', 'detail-modal', 'q-modal', 'exam-modal']) {
    const m = $('#' + id);
    if (!m.classList.contains('hidden')) {
      if (id === 'exam-modal') closeExamModal(); else m.classList.add('hidden');
      return;
    }
  }
}

/* =====================================================================
   시작
   ===================================================================== */

function bindEvents() {
  $('#login-form').addEventListener('submit', onLogin);
  $('#btn-logout').addEventListener('click', onLogout);
  $('#btn-new').addEventListener('click', () => openExamModal(null));

  $('#exam-form').addEventListener('submit', onExamSave);
  $('#exam-cancel').addEventListener('click', closeExamModal);

  $('#confirm-ok').addEventListener('click', () => resolveConfirm(true));
  $('#confirm-cancel').addEventListener('click', () => resolveConfirm(false));
  $('#confirm-type-input').addEventListener('input', (e) => {
    $('#confirm-ok').disabled = e.target.value.trim() !== state.confirmType;
  });
  $('#confirm-type-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (!$('#confirm-ok').disabled) resolveConfirm(true); }
  });

  // 어두운 바깥 영역을 눌러 닫기 (입력 중 실수로 닫히지 않게 회차 입력창은 바깥 클릭으로 닫지 않음)
  $('#confirm-modal').addEventListener('click', (e) => { if (e.target.id === 'confirm-modal') resolveConfirm(false); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTopModal();
  });

  document.querySelectorAll('.side-item').forEach((b) =>
    b.addEventListener('click', () => goSection(b.dataset.section)));

  // 다른 탭에서 로그아웃했거나 로그인이 끝난 경우 화면을 맞춤
  // (이 안에서는 서버 요청을 하지 않습니다. 화면 전환만 합니다.)
  db.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT' && $('#view-login').classList.contains('hidden')) {
      showLogin('로그아웃되었습니다. 다시 로그인해 주세요.');
    }
  });
}

async function init() {
  if (CBT_CONFIG_ERROR || !db) {
    const box = $('#config-error');
    box.textContent = CBT_CONFIG_ERROR || 'Supabase 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인하고 새로고침해 주세요.';
    box.classList.remove('hidden');
    $('#view-loading').classList.add('hidden');
    return;
  }
  bindEvents();

  // 이미 로그인되어 있으면(이전에 로그인한 브라우저) 바로 관리자 확인
  const { data } = await db.auth.getSession();
  if (data && data.session) {
    await enterAdmin();
  } else {
    showLogin('');
  }
}

// admin-questions.js, admin-results.js 까지 모두 읽힌 뒤에 시작합니다.
document.addEventListener('DOMContentLoaded', init);
