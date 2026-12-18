import { parseReport, terminateOcr } from './parser.js';

const STORE_KEY = 'asset-trend:v1';
const $ = (s) => document.querySelector(s);

// ---------- 저장소 (이 기기의 브라우저에만 저장) ----------
function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; }
}
function save(rows) {
  localStorage.setItem(STORE_KEY, JSON.stringify(rows));
}
let rows = load();
let range = 'all';

function upsert(rec) {
  const i = rows.findIndex((r) => r.date === rec.date);
  if (i >= 0) rows[i] = rec; else rows.push(rec);
  rows.sort((a, b) => a.date.localeCompare(b.date));
  save(rows);
}

// ---------- 포맷 ----------
const nf = new Intl.NumberFormat('ko-KR');
const won = (v) => nf.format(Math.round(v)) + '원';
const signed = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + nf.format(Math.abs(Math.round(v)));
const pct = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + '%';
function compact(v) {
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e8) return s + trim(a / 1e8) + '억';
  if (a >= 1e4) return s + nf.format(Math.round(a / 1e4)) + '만';
  return s + nf.format(a);
}
const trim = (x) => (Math.round(x * 100) / 100).toString();
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const arrow = (v) => (v > 0 ? '▲' : v < 0 ? '▼' : '–');
const fmtDate = (iso) => iso.replace(/-/g, '. ');
const shortDate = (iso) => `${iso.slice(2, 4)}.${iso.slice(5, 7)}.${iso.slice(8, 10)}`;

// ---------- 파일 선택 ----------
function pdfFiles(list) {
  return [...list].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
}
$('#folderInput').addEventListener('change', (e) => handleFiles(pdfFiles(e.target.files), e.target));
$('#fileInput').addEventListener('change', (e) => handleFiles(pdfFiles(e.target.files), e.target));

// 폴더 선택 미지원 기기(iOS 등)는 버튼 숨김
(function detectDirSupport() {
  const i = document.createElement('input');
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!('webkitdirectory' in i) || ios) $('#folderBtn').hidden = true;
})();

let busy = false;
async function handleFiles(files, input) {
  if (busy) return;
  const msgs = $('#msgs');
  msgs.innerHTML = '';
  if (!files.length) { addMsg('PDF 파일이 없습니다.', 'warn'); return; }
  busy = true;
  const prog = $('#progress');
  prog.hidden = false;
  files.sort((a, b) => a.name.localeCompare(b.name));
  let ok = 0, warn = 0, fail = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    setProgress(i, files.length, `${i + 1}/${files.length} 분석 중… ${i === 0 ? '(처음엔 OCR 엔진을 불러오느라 조금 걸립니다)' : ''}`);
    try {
      const r = await parseReport(f);
      if (!r.date || !Number.isFinite(r.totalPrin) || !Number.isFinite(r.totalEval)) {
        fail++; addMsg(`${f.name}: 읽지 못했습니다 (${r.issues.join(', ') || '형식 불일치'})`, 'warn');
        continue;
      }
      upsert({
        date: r.date, totalPrin: r.totalPrin, totalEval: r.totalEval,
        safe: r.safe, riskPrin: r.riskPrin, riskEval: r.riskEval,
        verified: r.verified,
      });
      if (r.verified) ok++; else { warn++; addMsg(`${fmtDate(r.date)}: ${r.issues.join(', ')}`, 'warn'); }
    } catch (err) {
      fail++; addMsg(`${f.name}: 오류 — ${err.message || err}`, 'warn');
    }
    render();
  }
  setProgress(1, 1, `완료: ${ok}개 정상${warn ? `, ${warn}개 확인 필요` : ''}${fail ? `, ${fail}개 실패` : ''}`);
  addMsg(`${files.length}개 파일 처리 완료`, 'ok');
  busy = false;
  input.value = '';
  terminateOcr();
}
function setProgress(i, n, text) {
  $('#progressBar').style.width = `${Math.round((i / n) * 100)}%`;
  $('#progressText').textContent = text;
}
function addMsg(text, kind) {
  const li = document.createElement('li');
  li.className = kind; li.textContent = text;
  $('#msgs').appendChild(li);
}

// ---------- 렌더 ----------
document.querySelectorAll('.chips button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.chips button').forEach((x) => x.classList.toggle('on', x === b));
  range = b.dataset.range; renderCharts();
}));

function visibleRows() {
  if (range === 'all' || !rows.length) return rows;
  const last = new Date(rows[rows.length - 1].date);
  const from = new Date(last.getTime() - Number(range) * 864e5).toISOString().slice(0, 10);
  return rows.filter((r) => r.date >= from);
}

function render() {
  const has = rows.length > 0;
  $('#empty').hidden = has;
  $('#dash').hidden = !has;
  if (!has) return;
  renderTiles();
  renderCharts();
  renderTable();
}

function renderTiles() {
  const last = rows[rows.length - 1], prev = rows[rows.length - 2], first = rows[0];
  const gain = last.totalEval - last.totalPrin;
  const rate = last.totalPrin ? (gain / last.totalPrin) * 100 : 0;
  const d = (k) => (prev ? last[k] - prev[k] : null);
  const tile = (label, value, delta, sw) => `
    <div class="tile">
      <div class="label">${sw ? `<i class="sw ${sw}"></i>` : ''}${label}</div>
      <div class="value">${value}</div>
      <div class="delta">${delta}</div>
    </div>`;
  const deltaLine = (v) => v == null ? '이전 보고서 없음'
    : `<span class="${cls(v)}">${arrow(v)} ${signed(v)}</span> 직전 대비`;
  const since = (k) => rows.length > 1
    ? `<br>처음 대비 <span class="${cls(last[k] - first[k])}">${compact(last[k] - first[k])}</span>` : '';
  $('#tiles').innerHTML =
    tile('총 자산 원금', won(last.totalPrin), deltaLine(d('totalPrin')) + since('totalPrin'), 's1') +
    tile('총 자산 평가금', won(last.totalEval), deltaLine(d('totalEval')) + since('totalEval'), 's2') +
    tile('수익금', `<span class="${cls(gain)}">${signed(gain)}원</span>`, `수익률 <span class="${cls(rate)}">${pct(rate)}</span>`) +
    tile('기준일', fmtDate(last.date), `보고서 ${rows.length}개 · ${fmtDate(first.date)}부터`);
}

function renderCharts() {
  const vr = visibleRows();
  lineChart($('#chartMain'), vr);
  gainChart($('#chartGain'), vr);
}

// ---------- 차트 (SVG) ----------
const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function niceTicks(min, max, count = 5) {
  if (min === max) { const p = Math.abs(min) * 0.05 || 1; min -= p; max += p; }
  const step0 = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0);
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const t = [];
  for (let v = lo; v <= hi + step / 2; v += step) t.push(Math.round(v));
  return t;
}
function timeScale(data, x0, x1) {
  const t = data.map((r) => Date.parse(r.date));
  const tmin = Math.min(...t), tmax = Math.max(...t);
  if (tmin === tmax) return () => (x0 + x1) / 2;
  return (d) => x0 + ((Date.parse(d) - tmin) / (tmax - tmin)) * (x1 - x0);
}
function xLabels(svg, data, x, y, x0, x1) {
  const maxN = Math.max(2, Math.floor((x1 - x0) / 70));
  const step = Math.ceil(data.length / maxN);
  const idx = new Set();
  for (let i = 0; i < data.length; i += step) idx.add(i);
  idx.add(data.length - 1);
  let lastX = -Infinity;
  [...idx].sort((a, b) => a - b).forEach((i) => {
    const px = x(data[i].date);
    if (px - lastX < 60 && i !== data.length - 1) return;
    if (i === data.length - 1 && px - lastX < 60 && lastX > -Infinity) {
      // 마지막 라벨이 겹치면 이전 것을 지움
      const prevEl = svg.querySelector('text.xl:last-of-type');
      if (prevEl) prevEl.remove();
    }
    el('text', { x: px, y, 'text-anchor': 'middle', class: 'xl' }, svg).textContent = shortDate(data[i].date);
    lastX = px;
  });
}

function setupHover(box, svg, data, x, pad, H, draw) {
  const cross = el('line', { class: 'cross', y1: pad.t, y2: H - pad.b, visibility: 'hidden' }, svg);
  const marks = draw.marks(svg);
  const tip = $('#tooltip');
  function nearest(clientX) {
    const r = svg.getBoundingClientRect();
    const px = clientX - r.left;
    let best = 0, bd = Infinity;
    data.forEach((d, i) => { const dd = Math.abs(x(d.date) - px); if (dd < bd) { bd = dd; best = i; } });
    return best;
  }
  function show(e) {
    const p = e.touches ? e.touches[0] : e;
    const i = nearest(p.clientX);
    const d = data[i];
    const px = x(d.date);
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
    marks(i);
    tip.innerHTML = draw.tip(d, i);
    tip.hidden = false;
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let left = p.clientX + 14, top = p.clientY - th - 12;
    if (left + tw > window.innerWidth - 8) left = p.clientX - tw - 14;
    if (top < 8) top = p.clientY + 16;
    tip.style.left = `${Math.max(8, left)}px`; tip.style.top = `${top}px`;
  }
  function hide() { cross.setAttribute('visibility', 'hidden'); marks(-1); tip.hidden = true; }
  box.onpointermove = (e) => { if (e.pointerType === 'mouse') show(e); };
  box.onpointerleave = (e) => { if (e.pointerType === 'mouse') hide(); };
  box.onpointerdown = (e) => show(e);
  box.ontouchmove = (e) => show(e);
  box._hide = hide;
}

function prevOf(d) {
  const i = rows.findIndex((r) => r.date === d.date);
  return i > 0 ? rows[i - 1] : null;
}

function lineChart(box, data) {
  box.innerHTML = '';
  if (!data.length) return;
  const W = box.clientWidth, H = box.clientHeight;
  const pad = { t: 12, r: 64, b: 26, l: 52 };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '총 자산 원금과 평가금 추이' }, box);
  const vals = data.flatMap((d) => [d.totalPrin, d.totalEval]);
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals));
  const ymin = ticks[0], ymax = ticks[ticks.length - 1];
  const y = (v) => pad.t + (1 - (v - ymin) / (ymax - ymin)) * (H - pad.t - pad.b);
  const x = timeScale(data, pad.l + 8, W - pad.r);
  ticks.forEach((t) => {
    el('line', { class: 'grid', x1: pad.l, x2: W - pad.r + 8, y1: y(t), y2: y(t) }, svg);
    el('text', { x: pad.l - 6, y: y(t) + 4, 'text-anchor': 'end' }, svg).textContent = compact(t);
  });
  xLabels(svg, data, x, H - 6, pad.l, W - pad.r);
  const series = [['totalPrin', '1', '원금'], ['totalEval', '2', '평가금']];
  series.forEach(([k, n]) => {
    el('path', { class: `line l${n}`, d: data.map((d, i) => `${i ? 'L' : 'M'}${x(d.date)},${y(d[k])}`).join('') }, svg);
  });
  if (data.length <= 40) {
    series.forEach(([k, n]) => data.forEach((d) => el('circle', { class: `dot d${n}`, cx: x(d.date), cy: y(d[k]), r: 3.5 }, svg)));
  }
  // 끝점 라벨
  const last = data[data.length - 1];
  let ly1 = y(last.totalPrin), ly2 = y(last.totalEval);
  if (Math.abs(ly1 - ly2) < 14) { const mid = (ly1 + ly2) / 2; const s = ly1 <= ly2 ? -1 : 1; ly1 = mid + s * 7; ly2 = mid - s * 7; }
  el('text', { class: 'endlabel', x: x(last.date) + 8, y: ly1 + 4 }, svg).textContent = '원금';
  el('text', { class: 'endlabel', x: x(last.date) + 8, y: ly2 + 4 }, svg).textContent = '평가금';

  setupHover(box, svg, data, x, pad, H, {
    marks(s) {
      const a = el('circle', { class: 'dot d1', r: 5, visibility: 'hidden' }, s);
      const b = el('circle', { class: 'dot d2', r: 5, visibility: 'hidden' }, s);
      return (i) => {
        if (i < 0) { a.setAttribute('visibility', 'hidden'); b.setAttribute('visibility', 'hidden'); return; }
        const d = data[i];
        a.setAttribute('cx', x(d.date)); a.setAttribute('cy', y(d.totalPrin)); a.setAttribute('visibility', 'visible');
        b.setAttribute('cx', x(d.date)); b.setAttribute('cy', y(d.totalEval)); b.setAttribute('visibility', 'visible');
      };
    },
    tip(d) {
      const p = prevOf(d);
      const dl = (k) => p ? ` <small class="${cls(d[k] - p[k])}">${arrow(d[k] - p[k])}${compact(Math.abs(d[k] - p[k]))}</small>` : '';
      return `<div class="t-date">${fmtDate(d.date)}</div>
        <div class="row"><span><i class="sw s1"></i>원금</span><b>${nf.format(d.totalPrin)}${dl('totalPrin')}</b></div>
        <div class="row"><span><i class="sw s2"></i>평가금</span><b>${nf.format(d.totalEval)}${dl('totalEval')}</b></div>`;
    },
  });
}

function gainChart(box, data) {
  box.innerHTML = '';
  if (!data.length) return;
  const W = box.clientWidth, H = box.clientHeight;
  const pad = { t: 10, r: 64, b: 26, l: 52 };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '수익금 추이' }, box);
  const g = data.map((d) => d.totalEval - d.totalPrin);
  const ticks = niceTicks(Math.min(0, ...g), Math.max(0, ...g), 4);
  const ymin = ticks[0], ymax = ticks[ticks.length - 1];
  const y = (v) => pad.t + (1 - (v - ymin) / (ymax - ymin)) * (H - pad.t - pad.b);
  const x = timeScale(data, pad.l + 8, W - pad.r);
  ticks.forEach((t) => {
    el('line', { class: t === 0 ? 'zero' : 'grid', x1: pad.l, x2: W - pad.r + 8, y1: y(t), y2: y(t) }, svg);
    el('text', { x: pad.l - 6, y: y(t) + 4, 'text-anchor': 'end' }, svg).textContent = compact(t);
  });
  xLabels(svg, data, x, H - 6, pad.l, W - pad.r);
  // 막대 폭: 가장 가까운 두 점 간격 기준
  let minGap = W;
  for (let i = 1; i < data.length; i++) minGap = Math.min(minGap, x(data[i].date) - x(data[i - 1].date));
  const bw = Math.max(2, Math.min(24, minGap - 2));
  data.forEach((d, i) => {
    const v = g[i], y0 = y(0), y1 = y(v);
    const h = Math.max(1, Math.abs(y1 - y0));
    el('rect', { class: v >= 0 ? 'bar-up' : 'bar-down', x: x(d.date) - bw / 2, y: Math.min(y0, y1), width: bw, height: h, rx: Math.min(3, bw / 2) }, svg);
  });
  setupHover(box, svg, data, x, pad, H, {
    marks() { return () => {}; },
    tip(d, i) {
      const v = g[i]; const rate = d.totalPrin ? (v / d.totalPrin) * 100 : 0;
      return `<div class="t-date">${fmtDate(d.date)}</div>
        <div class="row"><span>수익금</span><b class="${cls(v)}">${signed(v)}</b></div>
        <div class="row"><span>수익률</span><b class="${cls(rate)}">${pct(rate)}</b></div>`;
    },
  });
}

// ---------- 표 ----------
function renderTable() {
  const tb = $('#table tbody');
  tb.innerHTML = '';
  [...rows].reverse().forEach((r) => {
    const i = rows.indexOf(r);
    const p = i > 0 ? rows[i - 1] : null;
    const gain = r.totalEval - r.totalPrin;
    const rate = r.totalPrin ? (gain / r.totalPrin) * 100 : 0;
    const dEval = p ? r.totalEval - p.totalEval : null;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${r.verified ? '' : '<span class="flag" title="자동 검증 실패">⚠</span>'}${fmtDate(r.date)}</td>
      <td class="edit" data-k="totalPrin">${nf.format(r.totalPrin)}</td>
      <td class="edit" data-k="totalEval">${nf.format(r.totalEval)}</td>
      <td class="${cls(gain)}">${signed(gain)}</td>
      <td class="${cls(rate)}">${pct(rate)}</td>
      <td class="${dEval == null ? '' : cls(dEval)}">${dEval == null ? '–' : `${arrow(dEval)} ${signed(dEval)}`}</td>
      <td><button class="del" title="삭제" aria-label="${r.date} 삭제">×</button></td>`;
    tr.querySelectorAll('td.edit').forEach((td) => td.addEventListener('click', () => {
      const k = td.dataset.k;
      const label = k === 'totalPrin' ? '총 자산 원금' : '총 자산 평가금';
      const v = prompt(`${fmtDate(r.date)} ${label}`, String(r[k]));
      if (v == null) return;
      const n = Number(v.replace(/[^\d-]/g, ''));
      if (!Number.isFinite(n) || v.trim() === '') return;
      r[k] = n; r.verified = true; save(rows); render();
    }));
    tr.querySelector('.del').addEventListener('click', () => {
      if (!confirm(`${fmtDate(r.date)} 데이터를 삭제할까요?`)) return;
      rows = rows.filter((x) => x !== r); save(rows); render();
    });
    tb.appendChild(tr);
  });
}

$('#csvBtn').addEventListener('click', () => {
  const head = '기준일,총자산원금,총자산평가금,수익금,수익률(%)';
  const body = rows.map((r) => {
    const g = r.totalEval - r.totalPrin;
    return [r.date, r.totalPrin, r.totalEval, g, r.totalPrin ? ((g / r.totalPrin) * 100).toFixed(2) : ''].join(',');
  });
  const blob = new Blob(['\ufeff' + [head, ...body].join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `자산추이_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$('#clearBtn').addEventListener('click', () => {
  if (!confirm('저장된 모든 데이터를 삭제할까요?')) return;
  rows = []; save(rows); render();
});

document.addEventListener('pointerdown', (e) => {
  document.querySelectorAll('.chart').forEach((b) => { if (b._hide && !b.contains(e.target)) b._hide(); });
});

let rt;
window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => rows.length && renderCharts(), 150); });

render();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
