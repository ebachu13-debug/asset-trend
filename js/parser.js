// 자산 운용 현황 보고서 PDF → 숫자 추출
// 모든 처리는 브라우저 안에서만 이루어지며 파일은 어디에도 전송되지 않습니다.

const TESS_BASE = new URL('../vendor/tesseract/', import.meta.url).href;

// 보고서 페이지 이미지 기준 상대 좌표 [x0, y0, x1, y1]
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

// 보고서 PDF는 페이지 전체가 JPEG 한 장(DCTDecode)으로 들어 있으므로 바이트에서 바로 꺼낸다.
function extractJpeg(bytes) {
  let best = null;
  const n = bytes.length;
  for (let i = 0; i < n - 3; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
      // 다음 "endstream" 직전의 FFD9 를 찾는다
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
      if (k > i && (!best || k - i > best[1] - best[0])) best = [i, k];
      i = end;
    }
  }
  return best ? bytes.subarray(best[0], best[1]) : null;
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
  const jpeg = extractJpeg(new Uint8Array(buffer));
  if (jpeg) {
    try { return await loadImage(new Blob([jpeg], { type: 'image/jpeg' })); } catch (_) { /* fallthrough */ }
  }
  return renderWithPdfJs(buffer);
}

// ---------- OCR ----------

function cropCanvas(img, rect, invertIfDark) {
  const W = img.width, H = img.height;
  const [x0, y0, x1, y1] = rect;
  const sx = Math.round(x0 * W), sy = Math.round(y0 * H);
  const sw = Math.round((x1 - x0) * W), sh = Math.round((y1 - y0) * H);
  const pad = 20;
  const c = document.createElement('canvas');
  c.width = sw + pad * 2; c.height = sh + pad * 2;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, sx, sy, sw, sh, pad, pad, sw, sh);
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
  return c;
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
  const img = await pageImage(file);
  const worker = await getWorker();
  const out = {};
  for (const key of ['totalEval', 'safe', 'riskPrin', 'riskEval', 'totalPrin']) {
    const { data } = await worker.recognize(cropCanvas(img, REGIONS[key], false));
    out[key] = parseAmount(data.text);
  }
  let date = dateFromName(file.name);
  if (!date) {
    const { data } = await worker.recognize(cropCanvas(img, REGIONS.date, true));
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
