/* =====================================================================
   AIPOT 모의고사 - 관리자 화면: 현재 연도·기수 설정 + 기수별 성적표(표 / 출력 / CSV)
   ※ admin.js 의 공용 도구(h, $, fmtNum, state, showNotice, loadExams, handleFailure, setBusy ...)를 같이 씁니다.
   ===================================================================== */
'use strict';

/* ---------------------------------------------------------------
   현재 연도·기수 설정 (회차 관리 화면 위쪽)
   --------------------------------------------------------------- */
const CohortSetting = (() => {
  const C = { year: null, no: null, busy: false };

  function fillOptions() {
    const now = new Date().getFullYear();
    const ys = $('#c-year'), ns = $('#c-no');
    const top = Math.max(now + 1, C.year || 0), bottom = Math.min(2025, C.year || 2025);
    ys.replaceChildren(h('option', { value: '', text: '지정 안 함' }));
    for (let y = top; y >= bottom; y--) ys.append(h('option', { value: String(y), text: `${y}년` }));
    ns.replaceChildren(h('option', { value: '', text: '지정 안 함' }));
    for (let n = 1; n <= 50; n++) ns.append(h('option', { value: String(n), text: `${n}기` }));
    ys.value = C.year ? String(C.year) : '';
    ns.value = C.no ? String(C.no) : '';
  }

  async function load() {
    const { data, error } = await db.rpc('get_current_cohort');
    if (error) { console.warn('get_current_cohort', error); $('#c-status').textContent = '불러오지 못했습니다. SQL 10번을 실행했는지 확인해 주세요.'; return; }
    C.year = data && data.year ? Number(data.year) : null;
    C.no = data && data.no ? Number(data.no) : null;
    fillOptions();
    status();
  }

  function status() {
    $('#c-status').textContent = C.year ? `현재: ${C.year}년 ${C.no}기` : '현재: 지정 안 함 (학생 화면에 표시되지 않습니다)';
  }

  async function save() {
    if (C.busy) return;
    const y = $('#c-year').value, n = $('#c-no').value;
    if ((y === '') !== (n === '')) { $('#c-status').textContent = '연도와 기수를 함께 선택하거나, 둘 다 "지정 안 함"으로 두어 주세요.'; return; }
    C.busy = true;
    setBusy($('#c-save'), true, '저장 중…');
    const { error } = await db.rpc('admin_set_cohort', { p_year: y === '' ? null : Number(y), p_no: n === '' ? null : Number(n) });
    C.busy = false;
    setBusy($('#c-save'), false);
    if (error) { await handleFailure(error, $('#c-status')); return; }
    C.year = y === '' ? null : Number(y);
    C.no = n === '' ? null : Number(n);
    status();
    showNotice(C.year ? `현재 연도·기수를 ${C.year}년 ${C.no}기로 저장했습니다. 지금부터 시험을 시작하는 학생에게 적용됩니다.` : '연도·기수 지정을 해제했습니다.');
  }

  $('#c-save').addEventListener('click', save);
  return { load, current: () => ({ year: C.year, no: C.no }) };
})();

/* ---------------------------------------------------------------
   기수별 성적표
   --------------------------------------------------------------- */
const ReportView = (() => {
  const PAGE = 1000;
  const P = { cohorts: [], subs: [], exams: [], loading: false, seq: 0 };

  function fill(el, ...kids) {
    el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  }

  async function fetchAll(makeQuery) {
    const out = [];
    for (let from = 0; from < PAGE * 20; from += PAGE) {
      const { data, error } = await makeQuery().range(from, from + PAGE - 1);
      if (error) return { error };
      out.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }
    return { data: out };
  }

  const examById = (id) => state.exams.find((e) => e.id === id);

  async function open() {
    // 연도·기수 목록: 응시 기록이 있는 연도·기수 + 현재 설정값
    const res = await fetchAll(() => db.from('submissions').select('id,cohort_year,cohort_no').not('cohort_year', 'is', null).order('id'));
    if (res.error) { await handleFailure(res.error); return; }
    const seen = new Set();
    for (const r of res.data) seen.add(`${r.cohort_year}-${r.cohort_no}`);
    const cur = CohortSetting.current();
    if (cur.year) seen.add(`${cur.year}-${cur.no}`);
    P.cohorts = [...seen].map((k) => k.split('-').map(Number));
    const years = [...new Set(P.cohorts.map((c) => c[0]))].sort((a, b) => b - a);
    const ySel = $('#rp-year');
    const prevY = ySel.value;
    ySel.replaceChildren(...years.map((y) => h('option', { value: String(y), text: `${y}년` })));
    if (years.length === 0) {
      fill($('#rp-no'));
      fill($('#rp-head')); fill($('#rp-foot'));
      fill($('#rp-rows'), h('tr', null, h('td', { class: 'empty', text: '연도·기수가 저장된 응시 기록이 없습니다. [회차 관리]에서 현재 연도·기수를 지정한 뒤 학생이 응시하면 여기에 나타납니다.' })));
      $('#rp-title').textContent = '';
      return;
    }
    const wantY = years.map(String).includes(prevY) ? Number(prevY) : (cur.year && years.includes(cur.year) ? cur.year : years[0]);
    ySel.value = String(wantY);
    fillCohortNos(cur.year === wantY ? cur.no : null);
    await load();
  }

  function fillCohortNos(preferred) {
    const y = Number($('#rp-year').value);
    const nos = P.cohorts.filter((c) => c[0] === y).map((c) => c[1]).sort((a, b) => a - b);
    const sel = $('#rp-no');
    const prev = Number(sel.value);
    sel.replaceChildren(...nos.map((n) => h('option', { value: String(n), text: `${n}기` })));
    sel.value = String(nos.includes(preferred) ? preferred : (nos.includes(prev) ? prev : nos[0]));
  }

  async function load() {
    const y = Number($('#rp-year').value), n = Number($('#rp-no').value);
    if (!y || !n) return;
    const seq = ++P.seq;
    fill($('#rp-rows'), h('tr', null, h('td', { class: 'empty', text: '불러오는 중…' })));
    const res = await fetchAll(() => db.from('submissions')
      .select('id,exam_id,name,email,submitted_at,total_score,max_score')
      .eq('cohort_year', y).eq('cohort_no', n).order('id'));
    if (seq !== P.seq) return;
    if (res.error) { await handleFailure(res.error); fill($('#rp-rows'), h('tr', null, h('td', { class: 'empty', text: '불러오지 못했습니다. [새로고침]을 눌러 주세요.' }))); return; }
    P.subs = res.data;
    render();
  }

  // 화면/출력/CSV 가 모두 같은 표 데이터를 쓰도록 한 번만 계산합니다.
  function buildTable() {
    const y = Number($('#rp-year').value), n = Number($('#rp-no').value);
    const level = $('#rp-level').value;
    const subs = P.subs.filter((s) => !level || String((examById(s.exam_id) || {}).level || 2) === level);
    const examIds = [...new Set(subs.map((s) => s.exam_id))]
      .map(examById).filter(Boolean)
      .sort((a, b) => (a.exam_date || '').localeCompare(b.exam_date || '') || (a.level - b.level) || a.title.localeCompare(b.title, 'ko'));

    // 학생 = 이메일 기준으로 한 줄
    const people = new Map();
    for (const s of subs) {
      if (!people.has(s.email)) people.set(s.email, { name: s.name, email: s.email, byExam: {} });
      people.get(s.email).byExam[s.exam_id] = s;
    }
    const rows = [...people.values()].sort((a, b) => a.name.localeCompare(b.name, 'ko')).map((p) => {
      const done = examIds.map((e) => p.byExam[e.id]).filter((s) => s && s.submitted_at && Number(s.max_score) > 0);
      const pct = done.length ? done.reduce((t, s) => t + Number(s.total_score) / Number(s.max_score) * 100, 0) / done.length : null;
      return { ...p, count: done.length, pct };
    });
    const colAvg = examIds.map((e) => {
      const d = rows.map((r) => r.byExam[e.id]).filter((s) => s && s.submitted_at);
      return { n: d.length, avg: d.length ? d.reduce((t, s) => t + Number(s.total_score), 0) / d.length : null };
    });
    const allPct = rows.filter((r) => r.pct !== null);
    const avgPct = allPct.length ? allPct.reduce((t, r) => t + r.pct, 0) / allPct.length : null;
    return { y, n, level, examIds, rows, colAvg, avgPct };
  }

  const examHead = (e) => `${e.level || 2}급 ${e.title}`;
  const cell = (s) => (s && s.submitted_at ? `${fmtNum(s.total_score)} / ${fmtNum(s.max_score)}` : (s ? '응시 중' : '-'));
  const pctText = (v) => (v === null ? '-' : `${(Math.round(v * 10) / 10).toFixed(1)}%`);

  function render() {
    const T = buildTable();
    const lv = T.level ? ` · ${T.level}급` : '';
    $('#rp-title').replaceChildren(
      h('div', { class: 'rp-main', text: `AIPOT 모의고사 성적표 · ${T.y}년 ${T.n}기${lv}` }),
      h('div', { class: 'rp-sub', text: `응시자 ${T.rows.length}명 · 출력일 ${new Date().toLocaleDateString('ko-KR')}` }));
    fill($('#rp-head'), h('tr', null,
      h('th', { class: 'num', text: '#' }),
      h('th', { text: '이름' }),
      h('th', { text: '이메일' }),
      T.examIds.map((e) => h('th', { class: 'ctr', title: fmtDate(e.exam_date), text: examHead(e) })),
      h('th', { class: 'num', text: '응시 수' }),
      h('th', { class: 'num', text: '평균(%)' })));
    if (T.rows.length === 0) {
      fill($('#rp-rows'), h('tr', null, h('td', { class: 'empty', colspan: String(5 + T.examIds.length), text: '이 연도·기수의 응시 기록이 없습니다.' })));
      fill($('#rp-foot'));
      return;
    }
    fill($('#rp-rows'), T.rows.map((r, i) => h('tr', null,
      h('td', { class: 'num muted', text: String(i + 1) }),
      h('td', { class: 'strong', text: r.name }),
      h('td', { class: 'muted', text: r.email }),
      T.examIds.map((e) => h('td', { class: 'ctr' }, cell(r.byExam[e.id]))),
      h('td', { class: 'num', text: `${r.count}` }),
      h('td', { class: 'num strong', text: pctText(r.pct) }))));
    fill($('#rp-foot'), h('tr', null,
      h('td', { colspan: '3', class: 'strong', text: '회차별 평균점수 (제출자 수)' }),
      T.colAvg.map((c) => h('td', { class: 'ctr strong', text: c.avg === null ? '-' : `${fmtNum(Math.round(c.avg * 10) / 10)} (${c.n}명)` })),
      h('td', { class: 'num' }),
      h('td', { class: 'num strong', text: pctText(T.avgPct) })));
  }

  /* ---------- 출력 / CSV ---------- */
  function onPrint() {
    if (!P.subs.length) { showNotice('출력할 성적이 없습니다.', true); return; }
    render();   // 출력일을 오늘로 맞춤
    window.print();
  }

  function csvCell(v) {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;      // 엑셀 수식으로 해석되지 않게
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function onCsv() {
    const T = buildTable();
    if (T.rows.length === 0) { showNotice('내려받을 성적이 없습니다.', true); return; }
    const lines = [['연도', '기수', '이름', '이메일']
      .concat(T.examIds.map((e) => `${examHead(e)} 점수`), T.examIds.map((e) => `${examHead(e)} 만점`), ['응시 수', '평균(%)'])];
    for (const r of T.rows) {
      lines.push([T.y, T.n, r.name, r.email]
        .concat(T.examIds.map((e) => { const s = r.byExam[e.id]; return s && s.submitted_at ? Number(s.total_score) : ''; }),
                T.examIds.map((e) => { const s = r.byExam[e.id]; return s && s.submitted_at ? Number(s.max_score) : ''; }),
                [r.count, r.pct === null ? '' : Math.round(r.pct * 10) / 10]));
    }
    const text = '﻿' + lines.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: `aipot-report-${T.y}-${T.n}.csv` });   // 파일 이름은 영문으로
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showNotice(`${T.rows.length}명의 성적표를 CSV로 내려받았습니다.`);
  }

  $('#rp-year').addEventListener('change', () => { fillCohortNos(null); load(); });
  $('#rp-no').addEventListener('change', load);
  $('#rp-level').addEventListener('change', render);
  $('#rp-refresh').addEventListener('click', () => open());
  $('#rp-print').addEventListener('click', onPrint);
  $('#rp-csv').addEventListener('click', onCsv);

  return { open };
})();
