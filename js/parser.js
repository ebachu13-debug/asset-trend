// 자산 운용 현황 보고서 PDF → 숫자 추출
// 모든 처리는 브라우저 안에서만 이루어지며 파일은 어디에도 전송되지 않습니다.

const TESS_BASE = new URL('../vendor/tesseract/', import.meta.url).href;

// 기준 보고서(1786×2526) 대비 비율 좌표 [x0, y0, x1, y1] — 실제 위치는 머리글 기준점으로 보정
export const REGIONS = {
  totalEval:  [0.065, 0.190, 0.445, 0.236], // 총 자산 평가금 (큰 숫자)
  safe:       [0.062, 0.307, 0.262, 0.339], // 안전자산
  riskPrin:   [0.292, 0.307, 0.492, 0.339], // 위험자산 원금
  riskEval:   [0.522, 0.307, 0.722, 0.339], // 위험자산 평가금
  totalPrin:  [0.752, 0.307, 0.952, 0.339], // 총 자산 원금
  date:       [0.760, 0.078, 0.975, 0.103], // 기준일
};

let workerPromise = null;

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(TESS_BASE + 'tesseract.min.js');
      const worker = await window.Tesseract.createWorker('eng', 1, {
        workerPath: TESS_BASE + 'worker.min.js',
        corePath: TESS_BASE + 'core',
        langPath: TESS_BASE + 'lang',
        gzip: true,
        workerBlobURL: false,
      });
      await worker.setParameters({
        tessedit_char_whitelist: '0123456789,.-',
        tessedit_pageseg_mode: '7', // 한 줄
      });
      return worker;
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('스크립트 로드 실패: ' + src));
    document.head.appendChild(s);
  });
}

// ---------- PDF에서 페이지 이미지 얻기 ----------

// 보고서 PDF는 페이지 전체가 JPEG(DCTDecode)로 들어 있으므로 바이트에서 바로 꺼낸다.
// 여러 쪽일 수 있으므로 파일에 나오는 순서대로 모두 돌려준다.
function extractJpegs(bytes) {
  const found = [];
  const n = bytes.length;
  for (let i = 0; i < n - 3; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
      let end = -1;
      for (let j = i + 3; j < n - 8; j++) {
        if (bytes[j] === 0x65 && bytes[j + 1] === 0x6e && bytes[j + 2] === 0x64 && bytes[j + 3] === 0x73 &&
            bytes[j + 4] === 0x74 && bytes[j + 5] === 0x72) { // "endstr"
          end = j; break;
        }
      }
      if (end < 0) end = n;
      let k = end;
      while (k > i && !(bytes[k - 2] === 0xff && bytes[k - 1] === 0xd9)) k--;
      if (k > i) found.push(bytes.subarray(i, k));
      i = end;
    }
  }
  return found;
}

async function loadImage(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob); } catch (_) { /* fallthrough */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function renderWithPdfJs(buffer) {
  const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
  const doc = await pdfjs.getDocument({ data: buffer }).promise;
  const page = await doc.getPage(1);
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: 1786 / vp0.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return canvas;
}

async function pageImage(file) {
  const buffer = await file.arrayBuffer();
  const jpegs = extractJpegs(new Uint8Array(buffer));
  for (const j of jpegs) {
    if (j.length < 20000) continue; // 아이콘 등 작은 이미지는 건너뜀
    try {
      const img = await loadImage(new Blob([j], { type: 'image/jpeg' }));
      const anchor = findAnchor(img);
      if (anchor) return { img, anchor };
      if (img.close) img.close();
    } catch (_) { /* 다음 이미지 */ }
  }
  const canvas = await renderWithPdfJs(buffer);
  return { img: canvas, anchor: findAnchor(canvas) || defaultAnchor(canvas) };
}

// ---------- 레이아웃 기준점 찾기 ----------
// 기준 보고서(1786px 폭)에서 상단 남색 머리글은 x 0~1785, y 13~335.
// 머리글 위치·폭을 찾아 배율을 구하면 페이지가 길어지거나(기관 수 증가),
// 축소되어 가운데 놓이거나, 해상도가 달라도 같은 숫자 위치를 찾을 수 있다.
const REF = { W: 1786, H: 2526, hx0: 0, hy0: 13, hw: 1786, hh: 323 };
const isNavy = (r, g, b) => r < 70 && g < 80 && b < 110 && b > r + 15 && b > 35;

function findAnchor(img) {
  const W = img.width, H = img.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const scanH = Math.min(H, Math.round(H * 0.5));
  const col = ctx.getImageData(Math.floor(W / 2), 0, 1, scanH).data;
  let y0 = -1, y1 = -1;
  for (let y = 0; y < scanH; y++) {
    const nv = isNavy(col[y * 4], col[y * 4 + 1], col[y * 4 + 2]);
    if (nv && y0 < 0) y0 = y;
    if (y0 >= 0) {
      if (nv) y1 = y;
      else if (y - y1 > 6) break; // 머리글 끝 (글자 사이 잡음 허용)
    }
  }
  if (y0 < 0 || y1 - y0 < W * 0.08) return null;
  const midY = Math.round(y0 + (y1 - y0) * 0.92); // 글자가 없는 머리글 하단부
  const row = ctx.getImageData(0, midY, W, 1).data;
  let x0 = -1, x1 = -1;
  for (let x = 0; x < W; x++) {
    if (isNavy(row[x * 4], row[x * 4 + 1], row[x * 4 + 2])) { if (x0 < 0) x0 = x; x1 = x; }
  }
  if (x0 < 0 || x1 - x0 < W * 0.5) return null;
  const s = (x1 - x0 + 1) / REF.hw;
  const hRatio = (y1 - y0 + 1) / (REF.hh * s);
  if (hRatio < 0.8 || hRatio > 1.25) return null; // 보고서 머리글 모양이 아님
  return { x0, y0, s };
}

function defaultAnchor(img) {
  const s = img.width / REF.W;
  return { x0: 0, y0: REF.hy0 * s, s };
}

// 기준 비율 좌표 → 실제 이미지 픽셀 좌표
function toPixels(rect, anchor) {
  const [a, b, c, d] = rect;
  const { x0, y0, s } = anchor;
  const X = (r) => x0 + (r * REF.W - REF.hx0) * s;
  const Y = (r) => y0 + (r * REF.H - REF.hy0) * s;
  return [X(a), Y(b), X(c), Y(d)];
}

// ---------- OCR ----------

function cropCanvas(img, rect, anchor, invertIfDark) {
  const [x0, y0, x1, y1] = toPixels(rect, anchor);
  // 글자가 작으면(축소된 보고서) 확대해서 인식률 유지
  const up = Math.max(1, Math.min(3, 1 / anchor.s));
  const sx = Math.round(x0), sy = Math.round(y0);
  const sw = Math.round(x1 - x0), sh = Math.round(y1 - y0);
  const pad = 20;
  const c = document.createElement('canvas');
  const dw = Math.round(sw * up), dh = Math.round(sh * up);
  c.width = dw + pad * 2; c.height = dh + pad * 2;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, pad, pad, dw, dh);
  const d = ctx.getImageData(0, 0, c.width, c.height);
  const px = d.data;
  let sum = 0;
  for (let i = 0; i < px.length; i += 4) sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  const mean = sum / (px.length / 4);
  const invert = invertIfDark && mean < 128;
  for (let i = 0; i < px.length; i += 4) {
    let y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    if (invert) y = 255 - y;
    const v = y < 150 ? 0 : 255; // 이진화: 연한 라벨/배경 제거
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  // 여백(pad)은 흰색으로
  ctx.putImageData(d, 0, 0);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, pad); ctx.fillRect(0, c.height - pad, c.width, pad);
  ctx.fillRect(0, 0, pad, c.height); ctx.fillRect(c.width - pad, 0, pad, c.height);
  return trimToMainLine(c);
}

// 잘라낸 영역 안의 가장 큰 글자 줄(=숫자)만 남긴다. 위아래 라벨 조각 제거.
function trimToMainLine(c) {
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const { width: w, height: h } = c;
  const px = ctx.getImageData(0, 0, w, h).data;
  const ink = new Array(h).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (px[(y * w + x) * 4] === 0) ink[y]++;
  const runs = [];
  let s = -1;
  for (let y = 0; y <= h; y++) {
    const on = y < h && ink[y] > 0;
    if (on && s < 0) s = y;
    if (!on && s >= 0) { runs.push([s, y]); s = -1; }
  }
  if (!runs.length) return c;
  // 줄 사이 1~2px 끊김은 같은 줄로 합침
  const merged = [runs[0].slice()];
  for (const r of runs.slice(1)) {
    const last = merged[merged.length - 1];
    if (r[0] - last[1] <= 2) last[1] = r[1]; else merged.push(r.slice());
  }
  const [y0, y1] = merged.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]))[0];
  if (y1 - y0 < 8) return c;
  const m = Math.max(10, Math.round((y1 - y0) * 0.35));
  const out = document.createElement('canvas');
  out.width = w; out.height = (y1 - y0) + m * 2;
  const o = out.getContext('2d');
  o.fillStyle = '#fff'; o.fillRect(0, 0, out.width, out.height);
  o.drawImage(c, 0, y0, w, y1 - y0, 0, m, w, y1 - y0);
  return out;
}

function parseAmount(text) {
  const t = (text || '').replace(/\s+/g, '');
  const grouped = t.match(/-?\d{1,3}(?:[,.]\d{3})+/g);
  if (grouped) {
    const best = grouped.sort((a, b) => b.length - a.length)[0];
    return Number(best.replace(/[,.]/g, ''));
  }
  const plain = t.match(/-?\d+/g);
  if (plain) return Number(plain.sort((a, b) => b.length - a.length)[0]);
  return null;
}

function dateFromName(name) {
  const m = name.match(/(20\d{2})[-_. ]?(\d{2})[-_. ]?(\d{2})/);
  if (!m) return null;
  return validDate(m[1], m[2], m[3]);
}

function validDate(y, m, d) {
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(iso + 'T00:00:00Z');
  return isNaN(dt) || dt.toISOString().slice(0, 10) !== iso ? null : iso;
}

/**
 * 보고서 PDF 한 개를 분석한다.
 * @returns {Promise<{date, totalPrin, totalEval, safe, riskPrin, riskEval, verified, issues}>}
 */
export async function parseReport(file) {
  const { img, anchor } = await pageImage(file);
  const worker = await getWorker();
  const out = {};
  for (const key of ['totalEval', 'safe', 'riskPrin', 'riskEval', 'totalPrin']) {
    const { data } = await worker.recognize(cropCanvas(img, REGIONS[key], anchor, false));
    out[key] = parseAmount(data.text);
  }
  let date = dateFromName(file.name);
  if (!date) {
    const { data } = await worker.recognize(cropCanvas(img, REGIONS.date, anchor, true));
    const m = data.text.replace(/\s+/g, '').match(/(20\d{2})[.,-](\d{1,2})[.,-](\d{1,2})/);
    if (m) date = validDate(m[1], m[2], m[3]);
  }
  if (img.close) img.close();

  const issues = [];
  if (!date) issues.push('날짜를 찾지 못했습니다');
  // 교차 검증: 안전 + 위험원금 = 총원금, 안전 + 위험평가 = 총평가
  const { safe, riskPrin, riskEval } = out;
  const allNum = [safe, riskPrin, riskEval, out.totalPrin, out.totalEval].every(Number.isFinite);
  let verified = false;
  if (allNum) {
    const okP = safe + riskPrin === out.totalPrin;
    const okE = safe + riskEval === out.totalEval;
    // 한 쪽이 틀리면 나머지 카드 값으로 복원
    if (!okP && okE) out.totalPrin = safe + riskPrin;
    if (okP && !okE) out.totalEval = safe + riskEval;
    verified = okP && okE;
    if (!okP || !okE) issues.push('합계 교차검증 불일치 — 값을 확인하세요');
  } else {
    if (!Number.isFinite(out.totalPrin) && Number.isFinite(safe) && Number.isFinite(riskPrin)) out.totalPrin = safe + riskPrin;
    if (!Number.isFinite(out.totalEval) && Number.isFinite(safe) && Number.isFinite(riskEval)) out.totalEval = safe + riskEval;
    issues.push('일부 숫자를 읽지 못했습니다');
  }
  return { date, ...out, verified, issues };
}

export async function terminateOcr() {
  if (workerPromise) {
    const w = await workerPromise.catch(() => null);
    workerPromise = null;
    if (w) await w.terminate();
  }
}
