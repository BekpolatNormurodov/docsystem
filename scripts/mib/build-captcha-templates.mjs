// Rebuild template library from 48 manually pixel-verified formulas (peer-supplied GT).
// For each image, we know the EXACT token sequence (words + operator), so we search K values
// for a segmentation whose segment count matches the known token count, and store each segment's
// signature under its known word label — no guessing involved.
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';

const IMG_DIR = '/Users/khurshid28/Desktop/last_200_captchas';
const OUT_PATH = './tessdata/captcha-templates.json';
const SIG_BINS = 80;
const MIN_RUN_H = 15;
const VF_THRESHOLD = 205;
const SEG_MIN_W = 20;
const SEG_MARGIN = 5;
const K_VALUES = [5, 8, 10, 12, 15, 18, 22, 26, 30, 35, 40, 45, 50, 60, 70, 80, 100];

// file -> full formula as space-separated tokens (word word op word =)
const GT = {
  '1797202004988': 'йигирма уч + етти =',
  '1797202010562': 'йигирма олти + уч =',
  '1797202092244': 'йигирма икки + тўккиз =',
  '1797202156701': 'йигирма икки + саккиз =',
  '1797202160485': 'йигирма уч + тўрт =',
  '1797202169408': 'йигирма саккиз - тўрт =',
  '1797201882791': 'йигирма тўрт - етти =',
  '1797201885261': 'йигирма олти + уч =',
  '1797201914883': 'ўн тўрт + саккиз =',
  '1797201931902': 'ўн тўрт + саккиз =',
  '1797201636972': 'ўн беш + саккиз =',
  '1797201682906': 'йигирма тўккиз + уч =',
  '1797201712748': 'ўн етти + тўрт =',
  '1797201733967': 'йигирма олти + бир =',
  '1797201112656': 'йигирма бир - икки =',
  '1797201151667': 'ўн икки + олти =',
  '1797201156936': 'ўттиз + саккиз =',
  '1797201177394': 'ўн тўккиз - тўккиз =',
  '1797201224652': 'ўн тўрт + беш =',
  '1797201263647': 'йигирма бир - етти =',
  '1797201272749': 'ўн бир - саккиз =',
  '1797200947734': 'ўн олти + икки =',
  '1797200948240': 'йигирма саккиз + уч =',
  '1797200952494': 'йигирма беш - бир =',
  '1797200958715': 'ўн олти - бир =',
  '1797200982931': 'йигирма уч + олти =',
  '1797200983123': 'йигирма бир - олти =',
  '1797200781295': 'ўн тўрт - уч =',
  '1797200910894': 'ўн бир - тўккиз =',
  '1797200830568': 'йигирма бир + бир =',
  '1797200772024': 'йигирма икки - тўккиз =',
  '1797200412839': 'йигирма беш - етти =',
  '1797200424052': 'ўн тўрт + олти =',
  '1797200427364': 'йигирма икки - уч =',
  '1797200065521': 'йигирма + уч =',
  '1797200268283': 'ўн тўккиз + тўккиз =',
  '1797200325907': 'ўттиз + саккиз =',
  '1797200333501': 'йигирма тўккиз + бир =',
  '1797200364539': 'йигирма икки + беш =',
  '1797199957970': 'йигирма олти + уч =',
  '1797199963638': 'ўттиз - тўрт =',
  '1797199975123': 'ўн икки - икки =',
  '1797199987872': 'йигирма уч - тўрт =',
  '1797200015549': 'йигирма тўккиз + саккиз =',
  '1797200030540': 'йигирма икки + саккиз =',
  '1797200072752': 'ўн икки - бир =',
  '1797200077246': 'ўн тўккиз + етти =',
  '1797200077370': 'йигирма уч - етти =',
  '1797200081799': 'ўн ети - беш =',
  '1797200107689': 'йигирма икки + саккиз =',
  '1797200108471': 'ўн тўрт - беш =',
  '1797200111346': 'ўн саккиз + бир =',
  '1797200118395': 'ўн олти - икки =',
  '1797200131360': 'ўн беш - ети =',
  '1797200144169': 'йигирма тўккиз + тўрт =',
  '1797200191588': 'ўн олти - тўккиз =',
  '1797200210548': 'ўн ети + беш =',
  '1797200231497': 'ўн саккиз + тўрт =',
  '1797200231945': 'йигирма олти - беш =',
  '1797200256672': 'ўн - бир =',
  '1797200272932': 'ўн бир + уч =',
  '1797200279326': 'йигирма тўрт + тўккиз =',
  '1797200291557': 'йигирма саккиз - олти =',
  '1797200434539': 'йигирма бир + тўккиз =',
  '1797200448780': 'ўн олти + тўрт =',
  '1797200468618': 'йигирма + саккиз =',
  '1797200468941': 'ўн саккиз - бир =',
  '1797200473766': 'ўн ети - бир =',
  '1797200477848': 'йигирма беш - етти =',
  '1797200478876': 'йигирма уч + тўрт =',
  '1797200500993': 'йигирма бир - уч =',
  '1797200524295': 'ўн уч - бир =',
  '1797200524570': 'йигирма бир - тўрт =',
  '1797200646125': 'йигирма бир - тўккиз =',
  '1797200666557': 'ўн бир - етти =',
  '1797200667644': 'ўн беш + тўрт =',
  '1797200674519': 'йигирма тўрт + саккиз =',
  '1797200701612': 'йигирма уч + икки =',
  '1797200734851': 'ўн икки + олти =',
  '1797200735885': 'ўттиз + етти =',
  '1797200738240': 'ўн икки - беш =',
  '1797200739472': 'ўн етти + беш =',
  '1797200741738': 'ўн тўккиз + саккиз =',
  '1797200742831': 'ўн тўрт - олти =',
  '1797200753130': 'йигирма етти + саккиз =',
  '1797200762130': 'йигирма икки + етти =',
};

function applyVF(data, W, H) {
  const out = Buffer.from(data);
  for (let x = 0; x < W; x++) {
    let runStart = -1, runs = [];
    for (let y = 0; y <= H; y++) {
      const dark = y < H && data[y * W + x] < VF_THRESHOLD;
      if (dark && runStart === -1) runStart = y;
      else if (!dark && runStart !== -1) { runs.push([runStart, y - 1]); runStart = -1; }
    }
    for (const [s, e] of runs) if (e - s + 1 < MIN_RUN_H) for (let y = s; y <= e; y++) out[y * W + x] = 255;
  }
  return out;
}
function dilateH(data, W, H, K) {
  const out = Buffer.alloc(W * H, 255);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (data[y * W + x] < 128) {
        const lo = Math.max(0, x - K), hi = Math.min(W - 1, x + K);
        for (let nx = lo; nx <= hi; nx++) out[y * W + nx] = 0;
      }
  return out;
}
function findSegs(data, W, H, K) {
  const dil = dilateH(data, W, H, K);
  const colDil = new Int32Array(W);
  for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (dil[y * W + x] < 128) colDil[x]++;
  const rawSegs = [];
  let start = -1;
  for (let x = 0; x <= W; x++) {
    if (x < W && colDil[x] > 0) { if (start === -1) start = x; }
    else if (start !== -1) { if (x - start >= SEG_MIN_W) rawSegs.push({ x: start, dw: x - start }); start = -1; }
  }
  const segs = [];
  for (const rs of rawSegs) {
    let lo = -1, hi = -1;
    for (let xi = 0; xi < rs.dw; xi++) {
      const x = rs.x + xi;
      if (x >= W) break;
      for (let y = 0; y < H; y++) if (data[y * W + x] < 128) { if (lo === -1) lo = x; hi = x; break; }
    }
    if (lo === -1) continue;
    const trimX = Math.max(0, lo - SEG_MARGIN);
    const trimW = Math.min(W, hi + SEG_MARGIN + 1) - trimX;
    if (trimW >= SEG_MIN_W) segs.push({ x: trimX, w: trimW, dw: rs.dw });
  }
  return segs;
}
function extractSig(data, W, H, seg) {
  const raw = new Float32Array(seg.w);
  for (let xi = 0; xi < seg.w; xi++) {
    const x = seg.x + xi;
    if (x >= W) break;
    for (let y = 0; y < H; y++) if (data[y * W + x] < 128) raw[xi]++;
    raw[xi] /= H;
  }
  const sig = new Float32Array(SIG_BINS);
  for (let i = 0; i < SIG_BINS; i++) {
    const t = (i / (SIG_BINS - 1)) * (seg.w - 1);
    const lo = Math.floor(t), hi = Math.min(lo + 1, seg.w - 1);
    sig[i] = raw[lo] + (raw[hi] - raw[lo]) * (t - lo);
  }
  return Array.from(sig);
}
async function preprocessPng(imgPath) {
  const meta = await sharp(imgPath).metadata();
  const W4 = meta.width * 4;
  const { data: rawData, info } = await sharp(imgPath).resize({ width: W4, kernel: 'lanczos3' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const H = info.height;
  const vf = applyVF(rawData, W4, H);
  const pngBuf = await sharp(vf, { raw: { width: W4, height: H, channels: 1 } }).threshold(128).png().toBuffer();
  return { pngBuf, W: W4, H, origH: meta.height };
}
async function readPngFlat(pngBuf) {
  const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });
  return { data, W: info.width, H: info.height };
}

const templates = {};
function addTemplate(word, sig, source, K) {
  if (!templates[word]) templates[word] = { samples: [] };
  templates[word].samples.push({ sig, source, K });
}

const TENS = new Set(['ўн', 'йигирма', 'ўттиз']);
// When exact-count segmentation fails, try merging one adjacent tens+units pair into a single
// composite token ("ўн саккиз" -> one label) — this font often renders them as one touching blob.
function tryCompositeMerge(tokens, attempt) {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (TENS.has(tokens[i]) && !['+', '-', '='].includes(tokens[i + 1])) {
      const merged = [...tokens.slice(0, i), `${tokens[i]} ${tokens[i + 1]}`, ...tokens.slice(i + 2)];
      if (attempt(merged)) return true;
    }
  }
  return false;
}

const files = fs.readdirSync(IMG_DIR);
let built = 0, failed = 0;

for (const [id, formula] of Object.entries(GT)) {
  const f = files.find((x) => x.includes(id));
  if (!f) { console.log('MISSING FILE:', id); continue; }
  const imgPath = path.join(IMG_DIR, f);
  const { pngBuf, W, H, origH } = await preprocessPng(imgPath);
  const { data } = await readPngFlat(pngBuf);

  const tokens = formula.split(' ');

  if (origH < 76) {
    // Single line: find K where segment count matches token count exactly
    let found = false;
    for (const K of K_VALUES) {
      const segs = findSegs(data, W, H, K);
      if (segs.length !== tokens.length) continue;
      for (let i = 0; i < segs.length; i++) {
        addTemplate(tokens[i], extractSig(data, W, H, segs[i]), id, K);
      }
      found = true;
      break;
    }
    if (!found) found = tryCompositeMerge(tokens, (mergedTokens) => {
      for (const K of K_VALUES) {
        const segs = findSegs(data, W, H, K);
        if (segs.length !== mergedTokens.length) continue;
        for (let i = 0; i < segs.length; i++) addTemplate(mergedTokens[i], extractSig(data, W, H, segs[i]), id, K);
        return true;
      }
      return false;
    });
    if (found) built++; else { console.log('NO MATCH (1-line):', id, 'tokens=', tokens.length); failed++; }
  } else {
    // Two-line: split at opIdx (word before 'op' stays line0, rest line1)
    const opIdx = tokens.findIndex((t) => t === '+' || t === '-');
    const line0Tokens = tokens.slice(0, opIdx + 1); // includes op
    const line1Tokens = tokens.slice(opIdx + 1); // includes =

    const rowDark = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) if (data[y * W + x] < 128) rowDark[y]++;
      rowDark[y] /= W;
    }
    const s0 = Math.floor(H * 0.3), s1 = Math.floor(H * 0.7);
    let minRow = s0, minVal = rowDark[s0];
    for (let y = s0 + 1; y <= s1; y++) if (rowDark[y] < minVal) { minVal = rowDark[y]; minRow = y; }
    let gs = minRow, ge = minRow;
    while (gs > 1 && rowDark[gs - 1] < 0.03) gs--;
    while (ge < H - 2 && rowDark[ge + 1] < 0.03) ge++;
    const splitY = Math.floor((gs + ge) / 2);

    const line0Png = await sharp(pngBuf).extract({ left: 0, top: 0, width: W, height: splitY }).toBuffer();
    const line1Png = await sharp(pngBuf).extract({ left: 0, top: splitY, width: W, height: H - splitY }).toBuffer();
    const { data: d0, W: W0, H: H0 } = await readPngFlat(line0Png);
    const { data: d1, W: W1, H: H1 } = await readPngFlat(line1Png);

    let found0 = false, found1 = false;
    for (const K of K_VALUES) {
      const segs = findSegs(d0, W0, H0, K);
      if (segs.length !== line0Tokens.length) continue;
      for (let i = 0; i < segs.length; i++) addTemplate(line0Tokens[i], extractSig(d0, W0, H0, segs[i]), id, K);
      found0 = true;
      break;
    }
    if (!found0) found0 = tryCompositeMerge(line0Tokens, (mergedTokens) => {
      for (const K of K_VALUES) {
        const segs = findSegs(d0, W0, H0, K);
        if (segs.length !== mergedTokens.length) continue;
        for (let i = 0; i < segs.length; i++) addTemplate(mergedTokens[i], extractSig(d0, W0, H0, segs[i]), id, K);
        return true;
      }
      return false;
    });
    for (const K of K_VALUES) {
      const segs = findSegs(d1, W1, H1, K);
      if (segs.length !== line1Tokens.length) continue;
      for (let i = 0; i < segs.length; i++) addTemplate(line1Tokens[i], extractSig(d1, W1, H1, segs[i]), id, K);
      found1 = true;
      break;
    }
    if (!found1) found1 = tryCompositeMerge(line1Tokens, (mergedTokens) => {
      for (const K of K_VALUES) {
        const segs = findSegs(d1, W1, H1, K);
        if (segs.length !== mergedTokens.length) continue;
        for (let i = 0; i < segs.length; i++) addTemplate(mergedTokens[i], extractSig(d1, W1, H1, segs[i]), id, K);
        return true;
      }
      return false;
    });
    if (found0 && found1) built++;
    else { console.log('NO MATCH (2-line):', id, 'line0 ok=', found0, 'line1 ok=', found1); failed++; }
  }
}

console.log(`\nBuilt: ${built}, Failed: ${failed}`);
const coverage = Object.entries(templates).map(([w, e]) => `${w}(${e.samples.length})`).join(', ');
console.log('Coverage:', coverage);

fs.writeFileSync(OUT_PATH, JSON.stringify({ version: 6, templates }, null, 2));
console.log('Saved to', OUT_PATH);
