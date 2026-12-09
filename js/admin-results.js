/* =====================================================================
   AIPOT 2급 모의고사 - 관리자 화면: 응시자 점수 확인
   ---------------------------------------------------------------------
   기능: 회차별 응시자 목록 / 평균·최고·최저 / 이름·이메일 검색 / 정렬
         / 응시자별 문제별 정오표 / CSV 다운로드 / 응시 기록 삭제(재응시 허용) / 전체 재채점
   ※ 화면을 열 때 "시간이 지났는데 제출하지 않은 응시자"를 자동 제출 처리합니다.
   ※ admin.js 의 공용 도구(h, $, fmtNum, state, showConfirm, showNotice, loadExams ...)를 같이 씁니다.
   ===================================================================== */
'use strict';

const ResultsView = (() => {
  const MARKS = ['①', '②', '③', '④'];
  const PAGE = 1000;           // Supabase 가 한 번에 돌려주는 최대 줄 수

  const R = {
    examId: null,
    subs: [],          // 응시 기록 (계산된 값 포함)
    questions: [],     // 정답/배점 (관리자만 읽을 수 있음)
    detail: null,      // 상세창에 열린 응시자
    loading: false
  };

  /* ---------------------------------------------------------------
     작은 도구들
     --------------------------------------------------------------- */
  function fill(el, ...kids) {
    el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  }

  function pad(n) { return String(n).padStart(2, '0'); }
  function kstParts(iso) {
    const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);   // 한국 시간으로 옮겨 UTC 값을 읽음
    return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() };
  }
  function fmtShortTime(iso) {
    if (!iso) return '-';
    const p = kstParts(iso);
    return `${p.mo}/${p.d} ${pad(p.h)}:${pad(p.mi)}`;
  }
  function fmtFullTime(iso) {
    if (!iso) return '';
    const p = kstParts(iso);
    return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`;
  }
  function fmtDuration(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '-';
    const s = Math.max(0, Math.round(sec));
    return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
  }

  function examInfo() {
    return state.exams.find((e) => e.id === R.examId) || null;
  }

  /* ---------------------------------------------------------------
     열기 / 불러오기
     --------------------------------------------------------------- */
  async function open() {
    fillExamSelect($('#r-exam'));
    R.examId = state.currentExamId;
    const has = !!R.examId;
    ['#r-btn-refresh', '#r-btn-regrade', '#r-btn-csv'].forEach((s) => { $(s).disabled = !has; });
    if (!has) {
      R.subs = []; R.questions = [];
      fill($('#r-stats'));
      fill($('#r-rows'), h('tr', null, h('td', { colspan: '10', class: 'empty', text: '먼저 [회차 관리]에서 회차를 만들어 주세요.' })));
      return;
    }
    await load();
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

  async function load() {
    const examId = R.examId;
    R.loading = true;
    fill($('#r-rows'), h('tr', null, h('td', { colspan: '10', class: 'empty', text: '불러오는 중…' })));

    // 시간이 지난 미제출자를 먼저 자동 제출 처리 (실패해도 목록은 계속 보여 줌)
    const fin = await db.rpc('admin_finalize_expired', { p_exam_id: examId });
    if (fin.error) console.warn('admin_finalize_expired', fin.error);

    const [subRes, qRes] = await Promise.all([
      fetchAll(() => db.from('submissions')
        .select('id,name,email,cohort_year,cohort_no,answers,started_at,submitted_at,total_score,max_score,auto_submitted')
        .eq('exam_id', examId).order('id')),
      fetchAll(() => db.from('questions').select('id,q_no,q_type,question,answer,accepted_answers,score').eq('exam_id', examId).order('q_no'))
    ]);
    R.loading = false;
    if (examId !== R.examId) return;       // 불러오는 동안 다른 회차로 바뀐 경우

    if (subRes.error || qRes.error) {
      await handleFailure(subRes.error || qRes.error);
      fill($('#r-rows'), h('tr', null, h('td', { colspan: '10', class: 'empty' },
        '응시 기록을 불러오지 못했습니다. ', h('button', { type: 'button', class: 'btn small', onclick: load }, '다시 시도'))));
      return;
    }

    R.questions = qRes.data;
    R.subs = subRes.data.map(enrich);
    fillCohortFilters();
    if (fin.data > 0) showNotice(`시간이 지나 제출하지 않은 응시자 ${fin.data}명을 자동 제출 처리했습니다.`);
    render();
  }

  // 응시 기록 한 줄에 계산 값(정답 수, 소요 시간 등)을 붙입니다.
  function enrich(s) {
    const ans = s.answers && typeof s.answers === 'object' ? s.answers : {};
    let correct = 0;
    for (const q of R.questions) if (isCorrectAnswer(q, ans[String(q.q_no)])) correct++;
    const submitted = !!s.submitted_at;
    // 현재 정답·배점 기준으로 다시 계산한 점수 (저장된 점수와 다르면 재채점이 필요한 상태)
    const calc = R.questions.reduce((t, q) => t + (isCorrectAnswer(q, ans[String(q.q_no)]) ? Number(q.score) : 0), 0);
    const calcMax = R.questions.reduce((t, q) => t + Number(q.score), 0);
    const stale = submitted && (Math.abs(calc - Number(s.total_score)) > 0.001 || Math.abs(calcMax - Number(s.max_score)) > 0.001);
    return {
      ...s,
      stale,
      answers: ans,
      submitted,
      correct,
      score: submitted ? Number(s.total_score) : null,
      duration: submitted ? (new Date(s.submitted_at) - new Date(s.started_at)) / 1000 : null
    };
  }

  /* ---------------------------------------------------------------
     화면 그리기
     --------------------------------------------------------------- */
  // 연도·기수 선택에 맞는 응시자만 (통계와 목록, CSV 모두 이 범위를 따릅니다)
  function cohortRows() {
    const y = $('#r-year').value, c = $('#r-cohort').value;
    return R.subs.filter((s) => (!y || String(s.cohort_year) === y) && (!c || String(s.cohort_no) === c));
  }

  // 불러온 응시 기록에 있는 연도·기수만 선택지로 보여 줍니다. (기록이 없는 옛 응시자는 "미지정")
  function fillCohortFilters() {
    const ySel = $('#r-year'), cSel = $('#r-cohort');
    const prevY = ySel.value, prevC = cSel.value;
    const years = [...new Set(R.subs.map((s) => s.cohort_year).filter((v) => v != null))].sort((a, b) => b - a);
    const cohorts = [...new Set(R.subs.map((s) => s.cohort_no).filter((v) => v != null))].sort((a, b) => a - b);
    ySel.replaceChildren(h('option', { value: '', text: '전체' }), ...years.map((y) => h('option', { value: String(y), text: `${y}년` })));
    cSel.replaceChildren(h('option', { value: '', text: '전체' }), ...cohorts.map((n) => h('option', { value: String(n), text: `${n}기` })));
    ySel.value = years.map(String).includes(prevY) ? prevY : '';
    cSel.value = cohorts.map(String).includes(prevC) ? prevC : '';
  }

  const cohortLabel = (s) => (s.cohort_year != null && s.cohort_no != null ? `${s.cohort_year}년 ${s.cohort_no}기` : '-');

  function visibleRows() {
    const q = $('#r-search').value.trim().toLowerCase();
    let rows = cohortRows().filter((s) => !q || s.name.toLowerCase().includes(q) || s.email.toLowerCase().includes(q));
    const sort = $('#r-sort').value;
    const byName = (a, b) => a.name.localeCompare(b.name, 'ko');
    const scoreKey = (s, dir) => (s.score === null ? (dir === 'desc' ? -1 : Infinity) : s.score);   // 미제출은 맨 뒤
    rows = rows.slice().sort((a, b) => {
      if (sort === 'score-desc') return scoreKey(b, 'desc') - scoreKey(a, 'desc') || byName(a, b);
      if (sort === 'score-asc') return scoreKey(a, 'asc') - scoreKey(b, 'asc') || byName(a, b);
      if (sort === 'time-desc') return (b.submitted_at || '').localeCompare(a.submitted_at || '') || byName(a, b);
      return byName(a, b);
    });
    return rows;
  }

  function statCard(label, value, sub) {
    return h('div', { class: 'stat' },
      h('div', { class: 'stat-label', text: label }),
      h('div', { class: 'stat-value', text: value }),
      sub ? h('div', { class: 'stat-sub', text: sub }) : null);
  }

  function render() {
    const scope = cohortRows();
    const done = scope.filter((s) => s.submitted);
    const going = scope.length - done.length;
    const max = R.questions.reduce((m, q) => m + Number(q.score || 0), 0);
    let avg = '-', hi = '-', lo = '-';
    if (done.length) {
      const sc = done.map((s) => s.score);
      avg = fmtNum(Math.round((sc.reduce((a, b) => a + b, 0) / sc.length) * 10) / 10);
      hi = fmtNum(Math.max(...sc));
      lo = fmtNum(Math.min(...sc));
    }
    fill($('#r-stats'),
      statCard('제출 완료', `${done.length}명`, going > 0 ? `응시 중 ${going}명` : null),
      statCard('평균', avg === '-' ? '-' : `${avg}점`, `만점 ${fmtNum(max)}점`),
      statCard('최고', hi === '-' ? '-' : `${hi}점`),
      statCard('최저', lo === '-' ? '-' : `${lo}점`));

    const staleN = R.subs.filter((x) => x.stale).length;
    const warn = $('#r-stale');
    fill(warn,
      h('span', { text: `정답이나 배점이 바뀌어 저장된 점수와 현재 기준 점수가 다른 응시자가 ${staleN}명 있습니다. ` }),
      h('button', { type: 'button', class: 'btn small', onclick: onRegrade }, '전체 재채점'));
    warn.classList.toggle('hidden', staleN === 0);

    const rows = visibleRows();
    if (R.subs.length === 0) {
      fill($('#r-rows'), h('tr', null, h('td', { colspan: '10', class: 'empty', text: '아직 응시한 사람이 없습니다.' })));
      return;
    }
    if (rows.length === 0) {
      fill($('#r-rows'), h('tr', null, h('td', { colspan: '10', class: 'empty', text: '검색 결과가 없습니다.' })));
      return;
    }
    fill($('#r-rows'), rows.map((s, i) => renderRow(s, i)));
  }

  function statusBadge(s) {
    if (!s.submitted) return h('span', { class: 'badge-s going', text: '응시 중' });
    if (s.auto_submitted) return h('span', { class: 'badge-s auto', text: '자동 제출' });
    return h('span', { class: 'badge-s done', text: '제출 완료' });
  }

  function renderRow(s, i) {
    const maxScore = s.submitted ? Number(s.max_score) : null;
    return h('tr', { class: 'click', tabindex: '0', onclick: () => openDetail(s), onkeydown: (e) => { if (e.key === 'Enter') openDetail(s); } },
      h('td', { class: 'num muted', text: String(i + 1) }),
      h('td', { class: 'strong', text: s.name }),
      h('td', { class: 'muted', text: s.email }),
      h('td', { class: 'ctr', text: cohortLabel(s) }),
      h('td', { class: 'num strong' },
        s.submitted ? `${fmtNum(s.score)} / ${fmtNum(maxScore)}` : '-',
        s.stale ? h('span', { class: 'stale-mark', title: '정답·배점이 바뀌어 재채점이 필요합니다', text: ' ⚠' }) : null),
      h('td', { class: 'num', text: s.submitted ? `${s.correct} / ${R.questions.length}` : '-' }),
      h('td', { text: s.submitted ? fmtShortTime(s.submitted_at) : `시작 ${fmtShortTime(s.started_at)}` }),
      h('td', { class: 'num', text: fmtDuration(s.duration) }),
      h('td', { class: 'ctr' }, statusBadge(s)),
      h('td', { class: 'ctr' },
        h('button', {
          type: 'button', class: 'btn small danger-line',
          onclick: (e) => { e.stopPropagation(); onDelete(s); }
        }, '기록 삭제')));
  }

  /* ---------------------------------------------------------------
     응시자 상세 (문제별 정오표)
     --------------------------------------------------------------- */
  function openDetail(s) {
    R.detail = s;
    $('#detail-title').textContent = `${s.name} (${s.email})` + (cohortLabel(s) !== '-' ? ` · ${cohortLabel(s)}` : '');
    const parts = [];
    if (s.submitted) {
      parts.push(`점수 ${fmtNum(s.score)} / ${fmtNum(s.max_score)}점`);
      parts.push(`정답 ${s.correct} / ${R.questions.length}문제`);
      parts.push(`소요 ${fmtDuration(s.duration)}`);
      parts.push(`제출 ${fmtFullTime(s.submitted_at)}`);
      if (s.auto_submitted) parts.push('시간 종료로 자동 제출');
    } else {
      parts.push('아직 제출하지 않았습니다. (응시 중인 상태의 임시 저장 답안입니다)');
    }
    $('#detail-sub').textContent = parts.join(' · ');
    $('#detail-wrong-only').checked = false;
    renderDetailRows();
    $('#detail-modal').classList.remove('hidden');
  }

  function renderDetailRows() {
    const s = R.detail;
    if (!s) return;
    const wrongOnly = $('#detail-wrong-only').checked;
    const trs = [];
    for (const q of R.questions) {
      const raw = s.answers[String(q.q_no)];
      const isShortQ = q.q_type === 'short';
      const blank = isBlankAnswer(q, raw);
      const ok = !blank && isCorrectAnswer(q, raw);
      if (wrongOnly && ok) continue;
      trs.push(h('tr', { class: blank ? 'row-blank' : (ok ? '' : 'row-bad') },
        h('td', { class: 'num', text: String(q.q_no) }),
        h('td', { class: 'q-cell', text: q.question }),
        h('td', { class: 'ctr', text: blank ? '-' : (isShortQ ? String(raw) : MARKS[Number(raw) - 1]) }),
        h('td', { class: 'ctr', text: isShortQ ? (q.accepted_answers || []).join(' / ') : MARKS[q.answer - 1] }),
        h('td', { class: 'ctr' }, h('span', { class: 'res ' + (blank ? 'blank' : (ok ? 'ok' : 'bad')), text: blank ? '미응답' : (ok ? '정답' : '오답') })),
        h('td', { class: 'num', text: `${fmtNum(ok ? q.score : 0)} / ${fmtNum(q.score)}` })));
    }
    if (R.questions.length === 0) trs.push(h('tr', null, h('td', { colspan: '6', class: 'empty', text: '이 회차에 등록된 문제가 없습니다.' })));
    else if (trs.length === 0) trs.push(h('tr', null, h('td', { colspan: '6', class: 'empty', text: '모두 맞혔습니다.' })));
    fill($('#detail-rows'), trs);
  }

  /* ---------------------------------------------------------------
     삭제 / 재채점
     --------------------------------------------------------------- */
  async function onDelete(s) {
    const ok = await showConfirm({
      title: '응시 기록을 삭제할까요?',
      lines: [
        `${s.name} (${s.email})`,
        s.submitted ? `점수 ${fmtNum(s.score)}점 기록이 사라집니다.` : '응시 중인 기록이 사라집니다.',
        { warn: true, text: '삭제하면 같은 이름·이메일로 이 회차를 다시 응시할 수 있고, 되돌릴 수 없습니다. 필요하면 먼저 CSV로 내려받으세요.' }
      ],
      confirmText: '삭제', danger: true
    });
    if (!ok) return;
    const { data, error } = await db.from('submissions').delete().eq('id', s.id).select('id');
    if (error || !data || data.length === 0) { await handleFailure(error || { message: 'FORBIDDEN' }); return; }
    await loadExams();
    await load();
    showNotice(`${s.name}님의 응시 기록을 삭제했습니다.`);
  }

  async function onRegrade() {
    const done = R.subs.filter((s) => s.submitted).length;
    if (done === 0) { showNotice('다시 채점할 제출 기록이 없습니다.', true); return; }
    const ok = await showConfirm({
      title: '전체 재채점할까요?',
      lines: [
        `제출을 완료한 ${done}명의 점수를 현재 정답과 배점 기준으로 다시 계산합니다.`,
        '정답이나 배점을 고친 뒤에 사용하세요. 응시자의 답안과 제출 시각은 바뀌지 않습니다.'
      ],
      confirmText: '재채점'
    });
    if (!ok) return;
    const { data, error } = await db.rpc('admin_regrade_exam', { p_exam_id: R.examId });
    if (error) {
      if (/admin_regrade_exam|schema cache|does not exist|PGRST202/i.test(error.message || '')) {
        showNotice('재채점 기능이 아직 설치되지 않았습니다. Supabase SQL Editor에서 sql/05_admin_extras.sql 을 실행해 주세요.', true);
        return;
      }
      await handleFailure(error);
      return;
    }
    await load();
    showNotice(`${data}명의 점수를 다시 계산했습니다.`);
  }

  /* ---------------------------------------------------------------
     CSV 다운로드 (현재 검색·정렬 상태 그대로)
     --------------------------------------------------------------- */
  function csvCell(v) {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;           // 엑셀 수식으로 실행되지 않게 막음
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function onCsv() {
    const rows = visibleRows();
    if (rows.length === 0) { showNotice('내려받을 응시 기록이 없습니다.', true); return; }
    const header = ['이름', '이메일', '연도', '기수', '점수', '만점', '정답 수', '문항 수', '상태', '시작 시각', '제출 시각', '소요 시간(초)']
      .concat(R.questions.map((q) => `${q.q_no}번 ${q.q_type === 'short' ? '답(주관식)' : '선택'}`));
    const lines = [header];
    for (const s of rows) {
      lines.push([
        s.name, s.email, s.cohort_year == null ? '' : s.cohort_year, s.cohort_no == null ? '' : s.cohort_no,
        s.submitted ? s.score : '', s.submitted ? Number(s.max_score) : '',
        s.submitted ? s.correct : '', R.questions.length,
        s.submitted ? (s.auto_submitted ? '자동 제출' : '제출 완료') : '응시 중',
        fmtFullTime(s.started_at), fmtFullTime(s.submitted_at),
        s.duration === null ? '' : Math.round(s.duration)
      ].concat(R.questions.map((q) => {
        const raw = s.answers[String(q.q_no)];
        if (isBlankAnswer(q, raw)) return '';
        return q.q_type === 'short' ? String(raw).trim() : Number(raw);
      })));
    }
    const text = '﻿' + lines.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const e = examInfo();
    const name = `aipot-scores-${e ? e.exam_date : 'exam'}`;       // 파일 이름은 영문으로 (한글 이름은 일부 환경에서 깨질 수 있음)
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: `${name}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showNotice(`${rows.length}명의 점수를 CSV로 내려받았습니다.`);
  }

  /* ---------------------------------------------------------------
     이벤트 연결
     --------------------------------------------------------------- */
  $('#r-exam').addEventListener('change', (e) => {
    state.currentExamId = e.target.value;
    R.examId = state.currentExamId;
    load();
  });
  $('#r-btn-refresh').addEventListener('click', load);
  $('#r-btn-regrade').addEventListener('click', onRegrade);
  $('#r-btn-csv').addEventListener('click', onCsv);
  $('#r-search').addEventListener('input', render);
  $('#r-sort').addEventListener('change', render);
  $('#r-year').addEventListener('change', render);
  $('#r-cohort').addEventListener('change', render);
  $('#detail-wrong-only').addEventListener('change', renderDetailRows);
  $('#detail-close').addEventListener('click', () => $('#detail-modal').classList.add('hidden'));

  return { open };
})();
