// MIB (mib.uz) captcha solver — Uzbek Cyrillic worded math expressions ("ўн олти - тўккиз ="),
// rendered in a stencil font with colorful noise lines. Solved via column-darkness template
// matching: a vertical filter (VF) strips thin noise strokes, horizontal dilation closes the
// stencil's intra-letter gaps, and each resulting glyph blob is matched by cosine similarity
// against a template library built from manually-verified captcha images (tessdata/captcha-templates.json).
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const TEMPLATES_PATH =
  process.env.MIB_CAPTCHA_TEMPLATES_PATH || path.join(process.cwd(), 'tessdata', 'captcha-templates.json');

const SIG_BINS = 80;
const MIN_RUN_H = 15;
const VF_THRESHOLD = 205;
const SEG_MIN_W = 20;
const SEG_MARGIN = 5;
const K_VALUES = [5, 8, 10, 12, 15, 18, 22, 26, 30, 35, 40, 45, 50, 60, 70, 80, 100];

const NUM_VALUES: Record<string, number> = {
  бир: 1, икки: 2, уч: 3, тўрт: 4, беш: 5, олти: 6,
  ети: 7, етти: 7, саккиз: 8, тўккиз: 9, ўн: 10, йигирма: 20, ўттиз: 30,
};

interface TemplateSample { sig: number[] }
interface TemplateEntry { samples: TemplateSample[] }
type Templates = Record<string, TemplateEntry>;

interface Seg { x: number; w: number; dw: number }

function applyVF(data: Buffer, W: number, H: number): Buffer {
  const out = Buffer.from(data);
  for (let x = 0; x < W; x++) {
    let runStart = -1;
    const runs: [number, number][] = [];
    for (let y = 0; y <= H; y++) {
      const dark = y < H && data[y * W + x]! < VF_THRESHOLD;
      if (dark && runStart === -1) runStart = y;
      else if (!dark && runStart !== -1) { runs.push([runStart, y - 1]); runStart = -1; }
    }
    for (const [s, e] of runs) if (e - s + 1 < MIN_RUN_H) for (let y = s; y <= e; y++) out[y * W + x] = 255;
  }
  return out;
}

function dilateH(data: Buffer, W: number, H: number, K: number): Buffer {
  const out = Buffer.alloc(W * H, 255);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[y * W + x]! < 128) {
        const lo = Math.max(0, x - K), hi = Math.min(W - 1, x + K);
        for (let nx = lo; nx <= hi; nx++) out[y * W + nx] = 0;
      }
    }
  }
  return out;
}

function findSegs(data: Buffer, W: number, H: number, K: number): Seg[] {
  const dil = dilateH(data, W, H, K);
  const colDil = new Int32Array(W);
  for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (dil[y * W + x]! < 128) colDil[x]!++;
  const rawSegs: { x: number; dw: number }[] = [];
  let start = -1;
  for (let x = 0; x <= W; x++) {
    if (x < W && colDil[x]! > 0) { if (start === -1) start = x; }
    else if (start !== -1) { if (x - start >= SEG_MIN_W) rawSegs.push({ x: start, dw: x - start }); start = -1; }
  }
  const segs: Seg[] = [];
  for (const rs of rawSegs) {
    let lo = -1, hi = -1;
    for (let xi = 0; xi < rs.dw; xi++) {
      const x = rs.x + xi;
      if (x >= W) break;
      for (let y = 0; y < H; y++) if (data[y * W + x]! < 128) { if (lo === -1) lo = x; hi = x; break; }
    }
    if (lo === -1) continue;
    const trimX = Math.max(0, lo - SEG_MARGIN);
    const trimW = Math.min(W, hi + SEG_MARGIN + 1) - trimX;
    if (trimW >= SEG_MIN_W) segs.push({ x: trimX, w: trimW, dw: rs.dw });
  }
  return segs;
}

function extractSig(data: Buffer, W: number, H: number, seg: Seg): number[] {
  const raw = new Float32Array(seg.w);
  for (let xi = 0; xi < seg.w; xi++) {
    const x = seg.x + xi;
    if (x >= W) break;
    for (let y = 0; y < H; y++) if (data[y * W + x]! < 128) raw[xi]!++;
    raw[xi]! /= H;
  }
  const sig = new Float32Array(SIG_BINS);
  for (let i = 0; i < SIG_BINS; i++) {
    const t = (i / (SIG_BINS - 1)) * (seg.w - 1);
    const lo = Math.floor(t), hi = Math.min(lo + 1, seg.w - 1);
    sig[i] = raw[lo]! + (raw[hi]! - raw[lo]!) * (t - lo);
  }
  return Array.from(sig);
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < SIG_BINS; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function matchToken(sig: number[], templates: Templates): { word: string; score: number } {
  let bestWord = '', bestScore = -1;
  for (const [word, td] of Object.entries(templates)) {
    for (const sample of td.samples) {
      const s = cosineSim(sig, sample.sig);
      if (s > bestScore) { bestScore = s; bestWord = word; }
    }
  }
  return { word: bestWord, score: bestScore };
}

function matchOpOnly(sig: number[], templates: Templates): { word: string; score: number } {
  let bestWord = '', bestScore = -1;
  for (const w of ['+', '-']) {
    const td = templates[w];
    if (!td) continue;
    for (const sample of td.samples) {
      const s = cosineSim(sig, sample.sig);
      if (s > bestScore) { bestScore = s; bestWord = w; }
    }
  }
  return { word: bestWord, score: bestScore };
}

interface SegResult { tokens: string[]; scores: number[]; score: number; K: number }

function bestSeg(data: Buffer, W: number, H: number, templates: Templates, requireOp: boolean, opAtEnd = false): SegResult | null {
  let best: SegResult | null = null;
  for (const K of K_VALUES) {
    const segs = findSegs(data, W, H, K);
    if (segs.length < 2 || segs.length > 6) continue;
    const sigs = segs.map((seg) => extractSig(data, W, H, seg));
    const tokens: string[] = [], scores: number[] = [];
    for (const sig of sigs) {
      const { word, score } = matchToken(sig, templates);
      tokens.push(word); scores.push(score);
    }
    // Fallback: structurally an op is required but none won the global argmax — re-check the
    // least-confident interior segment against operator-only templates (the op glyph sometimes
    // scores higher against an unrelated number template than against its own weak samples).
    if (requireOp && !tokens.some((t) => t === '+' || t === '-')) {
      let worstIdx = -1, worstScore = Infinity;
      for (let i = 1; i < segs.length - 1; i++) if (scores[i]! < worstScore) { worstScore = scores[i]!; worstIdx = i; }
      if (worstIdx !== -1) {
        const opMatch = matchOpOnly(sigs[worstIdx]!, templates);
        if (opMatch.score > 0.5) { tokens[worstIdx] = opMatch.word; scores[worstIdx] = opMatch.score; }
      }
    }
    if (requireOp && !tokens.some((t) => t === '+' || t === '-')) continue;
    if (!requireOp && (segs.length > 3 || tokens.some((t) => t === '+' || t === '-'))) continue;
    // Structural sanity: an op with nothing before it (opIdx 0) means the first number was
    // swallowed by this K's split — keep searching rather than accept a candidate evalTokens
    // can never resolve. (No "nothing after op" check: bestSeg is also used for line0 of a
    // 2-line captcha, where the op is deliberately the LAST token — the second number lives
    // on line1 and is evaluated separately by evalTwoLines.)
    if (requireOp) {
      const opIdx = tokens.findIndex((t) => t === '+' || t === '-');
      if (opIdx <= 0) continue;
      if (!opAtEnd) {
        // Full "n1 op n2" expression (1-line only — line0 of a 2-line captcha passes
        // opAtEnd=true and is exempt): parseNumber only ever resolves 1 or 2 tokens, so
        // 3+ tokens on either side means this K over- or under-fragmented a number —
        // keep searching for a cleaner split instead of accepting an unparseable one.
        const afterCount = tokens.length - opIdx - 1;
        const beforeCount = opIdx;
        if (afterCount < 1 || afterCount > 2 || beforeCount < 1 || beforeCount > 2) continue;
      }
    }
    const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
    if (!best || avg > best.score || (avg >= best.score - 1e-6 && tokens.length > best.tokens.length))
      best = { tokens, scores, score: avg, K };
  }
  return best;
}

// A composite template word (built when tens+units render as one touching blob, e.g.
// "ўн саккиз") is stored under a single space-joined key; resolve it the same way as the
// 2-segment case below.
function compositeValue(word: string): number | null {
  const parts = word.split(' ');
  if (parts.length !== 2) return null;
  const a = NUM_VALUES[parts[0]!], b = NUM_VALUES[parts[1]!];
  if (a !== undefined && b !== undefined && (a === 10 || a === 20 || a === 30) && b >= 1 && b <= 9) return a + b;
  return null;
}

function parseNumber(tokens: string[]): number | null {
  if (tokens.length === 0) return null;
  if (tokens.length === 1) return NUM_VALUES[tokens[0]!] ?? compositeValue(tokens[0]!) ?? null;
  if (tokens.length === 2) {
    const a = NUM_VALUES[tokens[0]!], b = NUM_VALUES[tokens[1]!];
    if (a !== undefined && b !== undefined && (a === 10 || a === 20 || a === 30) && b >= 1 && b <= 9) return a + b;
  }
  return null;
}

function evalTokens(tokens: string[]): number | null {
  const opIdx = tokens.findIndex((t) => t === '+' || t === '-');
  if (opIdx < 0) return null;
  const op = tokens[opIdx];
  const n1 = parseNumber(tokens.slice(0, opIdx).filter((t) => t !== '='));
  const n2 = parseNumber(tokens.slice(opIdx + 1).filter((t) => t !== '='));
  if (n1 === null || n2 === null) return null;
  return op === '+' ? n1 + n2 : n1 - n2;
}

function evalTwoLines(t0: string[], t1: string[]): number | null {
  const opIdx = t0.findIndex((t) => t === '+' || t === '-');
  if (opIdx < 0) return null;
  const op = t0[opIdx];
  const n1 = parseNumber(t0.slice(0, opIdx).filter((t) => t !== '='));
  const n2 = parseNumber(t1.filter((t) => t !== '='));
  if (n1 === null || n2 === null) return null;
  return op === '+' ? n1 + n2 : n1 - n2;
}

async function readPngFlat(pngBuf: Buffer): Promise<{ data: Buffer; W: number; H: number }> {
  const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });
  return { data, W: info.width, H: info.height };
}

export class CaptchaSolver {
  private templates: Templates | null = null;

  private loadTemplates(): Templates {
    if (this.templates) return this.templates;
    const raw = JSON.parse(fs.readFileSync(TEMPLATES_PATH, 'utf8')) as { templates: Templates };
    this.templates = raw.templates;
    return this.templates;
  }

  /** Kept for API compatibility with callers that init() before solve(). */
  async init(): Promise<void> {
    this.loadTemplates();
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    const templates = this.loadTemplates();
    const val = await this.solveNumeric(imageBuffer, templates);
    return val === null ? null : String(val);
  }

  private async solveNumeric(imageBuffer: Buffer, templates: Templates): Promise<number | null> {
    const meta = await sharp(imageBuffer).metadata();
    const origW = meta.width ?? 330;
    const origH = meta.height ?? 60;
    const W4 = origW * 4;
    const { data: rawData, info } = await sharp(imageBuffer)
      .resize({ width: W4, kernel: 'lanczos3' })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const H = info.height;
    const vf = applyVF(rawData, W4, H);
    const pngBuf = await sharp(vf, { raw: { width: W4, height: H, channels: 1 } }).threshold(128).png().toBuffer();
    const { data } = await readPngFlat(pngBuf);

    if (origH < 76) {
      const r = bestSeg(data, W4, H, templates, true, false);
      if (!r) return null;
      return evalTokens(r.tokens);
    }

    const rowDark = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W4; x++) if (data[y * W4 + x]! < 128) rowDark[y]!++;
      rowDark[y]! /= W4;
    }
    const s0 = Math.floor(H * 0.3), s1 = Math.floor(H * 0.7);
    let minRow = s0, minVal = rowDark[s0]!;
    for (let y = s0 + 1; y <= s1; y++) if (rowDark[y]! < minVal) { minVal = rowDark[y]!; minRow = y; }
    let gs = minRow, ge = minRow;
    while (gs > 1 && rowDark[gs - 1]! < 0.03) gs--;
    while (ge < H - 2 && rowDark[ge + 1]! < 0.03) ge++;
    const splitY = Math.floor((gs + ge) / 2);

    const line0Png = await sharp(pngBuf).extract({ left: 0, top: 0, width: W4, height: splitY }).toBuffer();
    const line1Png = await sharp(pngBuf).extract({ left: 0, top: splitY, width: W4, height: H - splitY }).toBuffer();
    const { data: d0, W: W0, H: H0 } = await readPngFlat(line0Png);
    const { data: d1, W: W1, H: H1 } = await readPngFlat(line1Png);

    const r0 = bestSeg(d0, W0, H0, templates, true, true);
    const r1 = bestSeg(d1, W1, H1, templates, false);
    if (!r0 || !r1) return null;
    return evalTwoLines(r0.tokens, r1.tokens);
  }

  async terminate(): Promise<void> {
    // No persistent worker to tear down — kept for API compatibility with callers.
  }
}
