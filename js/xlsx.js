// 자산관리 엑셀(.xlsx) → 합계 계산
// 외부 라이브러리 없이 브라우저 내장 기능(DecompressionStream, DOMParser)만 사용합니다.
// 파일은 어디에도 전송되지 않습니다.

// ---------- ZIP (xlsx는 zip 파일) ----------
async function unzip(buffer) {
  const v = new DataView(buffer);
  const u8 = new Uint8Array(buffer);
  // End of Central Directory 찾기
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('엑셀(.xlsx) 파일 형식이 아닙니다');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const entries = {};
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    entries[name] = { method, csize, local };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    has: (name) => name in entries,
    async text(name) {
      const e = entries[name];
      if (!e) return null;
      const lnameLen = v.getUint16(e.local + 26, true);
      const lextraLen = v.getUint16(e.local + 28, true);
      const start = e.local + 30 + lnameLen + lextraLen;
      const data = u8.subarray(start, start + e.csize);
      if (e.method === 0) return dec.decode(data);
      if (e.method !== 8) throw new Error('지원하지 않는 압축 방식입니다');
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Response(stream).text();
    },
  };
}

// ---------- 시트 읽기 ----------
const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
const kids = (el, tag) => [...el.getElementsByTagNameNS('*', tag)];

function colIndex(ref) {
  const m = /^([A-Z]+)/.exec(ref || '');
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

async function firstSheetPath(zip) {
  const wb = await zip.text('xl/workbook.xml');
  const rels = await zip.text('xl/_rels/workbook.xml.rels');
  if (wb && rels) {
    const sheet = kids(xml(wb), 'sheet')[0];
    const rid = sheet && (sheet.getAttribute('r:id') ||
      sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
    const rel = kids(xml(rels), 'Relationship').find((r) => r.getAttribute('Id') === rid);
    if (rel) {
      let t = rel.getAttribute('Target').replace(/^\//, '');
      if (!t.startsWith('xl/')) t = 'xl/' + t;
      if (zip.has(t)) return t;
    }
  }
  return 'xl/worksheets/sheet1.xml';
}

/** 첫 번째 시트를 2차원 배열로 읽는다 */
export async function readSheet(file) {
  const zip = await unzip(await file.arrayBuffer());
  const ssText = await zip.text('xl/sharedStrings.xml');
  const shared = ssText
    ? kids(xml(ssText), 'si').map((si) => kids(si, 't').map((t) => t.textContent).join(''))
    : [];
  const sheetText = await zip.text(await firstSheetPath(zip));
  if (!sheetText) throw new Error('시트를 찾지 못했습니다');
  const grid = [];
  for (const row of kids(xml(sheetText), 'row')) {
    const r = Number(row.getAttribute('r')) - 1;
    const cells = [];
    let next = 0;
    for (const c of kids(row, 'c')) {
      const idx = c.hasAttribute('r') ? colIndex(c.getAttribute('r')) : next;
      next = idx + 1;
      const t = c.getAttribute('t');
      const vEl = kids(c, 'v')[0];
      let val = null;
      if (t === 's') val = vEl ? shared[Number(vEl.textContent)] ?? '' : '';
      else if (t === 'inlineStr') val = kids(c, 't').map((x) => x.textContent).join('');
      else if (vEl && vEl.textContent !== '') val = t === 'str' || t === 'e' ? vEl.textContent : Number(vEl.textContent);
      else if (kids(c, 'f').length) val = '#수식값없음'; // 계산 결과가 저장되지 않은 수식
      cells[idx] = val;
    }
    grid[Number.isFinite(r) && r >= 0 ? r : grid.length] = cells;
  }
  return Array.from(grid, (r) => r || []);
}

// ---------- 합계 계산 ----------
const norm = (s) => String(s ?? '').replace(/\s+/g, '');
function toNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v == null || v === '') return 0;
  const s = String(v).replace(/[,\s원₩]/g, '');
  if (s === '' || s === '-') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function findColumns(grid) {
  for (let r = 0; r < Math.min(grid.length, 20); r++) {
    const row = Array.from(grid[r] || [], norm);
    const find = (kind, part) => row.findIndex((h) => h.includes(kind) && (part ? h.includes(part) : !h.includes('원금') && !h.includes('평가')));
    // 안전자산: 원금/평가금으로 나뉜 새 형식, 또는 한 열(원금=평가금)인 이전 형식
    let safePrin = find('안전자산', '원금');
    let safeEval = find('안전자산', '평가');
    const safeOne = find('안전자산', null);
    if (safePrin < 0 && safeEval < 0 && safeOne >= 0) safePrin = safeEval = safeOne;
    const riskPrin = find('위험자산', '원금');
    const riskEval = find('위험자산', '평가');
    if (safePrin >= 0 && safeEval >= 0 && riskPrin >= 0 && riskEval >= 0) {
      const name = row.findIndex((h) => h.includes('기관'));
      return { header: r, name: name >= 0 ? name : 0, safePrin, safeEval, riskPrin, riskEval };
    }
  }
  return null;
}

function dateFromName(name) {
  const m = name.match(/(20\d{2})[-_. ]?(\d{2})[-_. ]?(\d{2})/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const dt = new Date(iso + 'T00:00:00Z');
  return isNaN(dt) || dt.toISOString().slice(0, 10) !== iso ? null : iso;
}

/**
 * 자산관리 엑셀 한 개를 읽어 합계를 낸다.
 * 머리글(기관명/안전자산(원금)/안전자산(평가금)/위험자산(원금)/위험자산(평가금))을 찾아 그 아래 행을 모두 더하므로
 * 기관 수가 늘거나 줄어도 그대로 동작한다. '합계'·'총계' 행은 중복 집계하지 않는다.
 */
export async function parseWorkbook(file) {
  const date = dateFromName(file.name);
  if (!date) throw new Error('파일 이름에서 날짜(예: 20261218)를 찾지 못했습니다');
  const grid = await readSheet(file);
  const col = findColumns(grid);
  if (!col) throw new Error('"안전자산(원금)", "안전자산(평가금)", "위험자산(원금)", "위험자산(평가금)" 머리글을 찾지 못했습니다');
  let safePrin = 0, safeEval = 0, riskPrin = 0, riskEval = 0, count = 0;
  const bad = [];
  for (let r = col.header + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const name = norm(row[col.name]);
    const vals = [row[col.safePrin], row[col.safeEval], row[col.riskPrin], row[col.riskEval]];
    if (vals.every((v) => v == null || v === '')) continue; // 빈 행
    if (/^(합계|총계|소계|total)/i.test(name)) continue;
    const nums = vals.map(toNum);
    if (nums.some((n) => n == null)) { bad.push(r + 1); continue; }
    safePrin += nums[0]; safeEval += nums[1]; riskPrin += nums[2]; riskEval += nums[3]; count++;
  }
  if (!count) throw new Error('기관 데이터 행이 없습니다');
  return {
    date, safePrin, safeEval, riskPrin, riskEval,
    totalPrin: safePrin + riskPrin,
    totalEval: safeEval + riskEval,
    count,
    issues: bad.length ? [`${bad.join(', ')}행에 숫자가 아닌 값(또는 계산되지 않은 수식)이 있어 제외했습니다`] : [],
  };
}
