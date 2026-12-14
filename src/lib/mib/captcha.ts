import { createWorker, Worker } from 'tesseract.js';
import path from 'path';
import os from 'os';
import zlib from 'zlib';
import { OnnxCaptchaSolver } from './captcha_onnx';

const LANG_PATH = path.join(process.cwd(), 'data');

const B_START = '(?:^|[^а-яА-Яa-zA-Z0-9])';
const B_END = '(?=[^а-яА-Яa-zA-Z0-9]|$)';

interface Ones {
  val: number;
  regex: RegExp;
}

const ONES: Ones[] = [
  { val: 9, regex: new RegExp(`${B_START}(?:т[ўоoy]?[қк]{1,2}[инuй]?з|ту[қк]{1,2}[инuй]?з|то[қк]{1,2}[инuй]?з|[ўу][қк]{1,2}[инuй]?з|—?ғўк[бк]?киз|—?ғўқ[бк]?киз|ўк[бк]?киз|тоқи|туқи|тўқи|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm|узўққиз|ўзўққиз|санқиз)${B_END}`, 'i') },
  { val: 8, regex: new RegExp(`${B_START}(?:[сcёеэўu]?[аоa]?[кk]{1,2}[инuй]?з|сакиз|соккиз|сокиз|саки|соки|сакк|санқиз|диза|сода|cаккиз|сaккиз|sakkiz|cakkiz|ақкиз|диза|сода)${B_END}`, 'i') },
  { val: 7, regex: new RegExp(`${B_START}(?:[еэe]т{1,2}[инuй]|етти|этти|ети|эти|yetti|etti|etta)${B_END}`, 'i') },
  { val: 6, regex: new RegExp(`${B_START}(?:олт[инuй]?|олты|онги|онти|бодти|бодт|оали|оати|одти|оли|олт|olti|ofty|ofti)${B_END}`, 'i') },
  { val: 5, regex: new RegExp(`${B_START}(?:[бкk6][еэeаa][шйy]|беи|бей|кей|баш|6аш|еш|бешш|сбен|besh|6esh|699|699a|69a|69|бeш)${B_END}`, 'i') },
  { val: 4, regex: new RegExp(`${B_START}(?:т[ўоoy]?[рp]?т[аa]?|турт[аa]?|торт[аa]?|тут|тўр|тур|турк|тўри|ёеёрти|to.?rt|tort|typt|topt|эўрт|еўрт|эр|тypт)${B_END}`, 'i') },
  { val: 3, regex: new RegExp(`${B_START}(?:[уўy][ч4лшзсг]|uch|y4|учи|уче|ушш|учун|y3|u4)${B_END}`, 'i') },
  { val: 2, regex: new RegExp(`${B_START}(?:[инuй][кkқ]{1,2}[инuй]|икки|ики|ikki|iki|ikk|иқки|иккu|nккu|1кк1)${B_END}`, 'i') },
  { val: 1, regex: new RegExp(`${B_START}(?:б[инuй]?р[инuйаa]?|бирта|бирт|би|бр|bup|pup|bir|biri|син|сир|бuр|бup|6up|бнр|бвр|бмр|6ир|бпр|6пp|буp|бyp|бyр|бим|бирм|бирн|бнрм)${B_END}`, 'i') },
];

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Returns bytes-per-pixel for supported PNGs (8-bit, non-interlaced, gray/gray+alpha/RGB/RGBA), else null.
function pngBpp(buf: Buffer): number | null {
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];
  if (bitDepth !== 8 || interlace !== 0) return null;
  if (colorType === 0) return 1;
  if (colorType === 4) return 2;
  if (colorType === 2) return 3;
  if (colorType === 6) return 4;
  return null; // palette (3) unsupported
}

const MIN_RUN_H = 5; // minimum vertical dark-pixel run to keep a column (noise lines are 2-4px)

// maxSat: HSV saturation threshold — pixels with sat > maxSat are colorful noise, kept white.
// Colorful noise lines (orange, teal, purple) have high saturation; dark text has low saturation.
// applyVF: Vertical Filter — columns without a dark run >= MIN_RUN_H are blanked (removes horizontal noise lines).
export function preprocessMibCaptchaToBmp(buf: Buffer, threshold = 175, scale = 3, maxSat = 1.0, applyVF = false): Buffer {
  if (!buf || buf.length < 54 || buf[0] !== 0x89 || buf[1] !== 0x50) return buf;
  try {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const bpp = pngBpp(buf);
    if (bpp === null) return buf;

    let pos = 8;
    const idatChunks: Buffer[] = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));

    const stride = width * bpp;
    const rowLen = 1 + stride;

    const rawPixels = Buffer.alloc(height * stride);

    for (let y = 0; y < height; y++) {
      const filter = decompressed[y * rowLen];
      const rowIn = y * rowLen + 1;
      const rowOut = y * stride;
      const prevOut = (y - 1) * stride;

      for (let x = 0; x < stride; x++) {
        const curr = decompressed[rowIn + x];
        const left = x >= bpp ? rawPixels[rowOut + x - bpp] : 0;
        const up = y > 0 ? rawPixels[prevOut + x] : 0;
        const upLeft = (y > 0 && x >= bpp) ? rawPixels[prevOut + x - bpp] : 0;

        let val = curr;
        if (filter === 1) val = (curr + left) & 0xff;
        else if (filter === 2) val = (curr + up) & 0xff;
        else if (filter === 3) val = (curr + Math.floor((left + up) / 2)) & 0xff;
        else if (filter === 4) val = (curr + paethPredictor(left, up, upLeft)) & 0xff;

        rawPixels[rowOut + x] = val;
      }
    }

    // Vertical Filter: blank columns that have no dark run >= MIN_RUN_H
    const vfBlankCol = new Uint8Array(width); // 1 = blank this column
    if (applyVF) {
      for (let x = 0; x < width; x++) {
        let maxRun = 0;
        let run = 0;
        for (let y = 0; y < height; y++) {
          const idx = (y * width + x) * bpp;
          const r = rawPixels[idx]!;
          const g = bpp >= 3 ? rawPixels[idx + 1]! : r;
          const b = bpp >= 3 ? rawPixels[idx + 2]! : r;
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
          if (lum < threshold && sat <= maxSat) {
            run++;
            if (run > maxRun) maxRun = run;
          } else {
            run = 0;
          }
        }
        if (maxRun < MIN_RUN_H) vfBlankCol[x] = 1;
      }
    }

    const outW = width * scale;
    const outH = height * scale;
    const rowSize = Math.floor((outW * 3 + 3) / 4) * 4;
    const pixelArraySize = rowSize * outH;
    const fileSize = 54 + pixelArraySize;

    const bmp = Buffer.alloc(fileSize);
    bmp.write('BM', 0);
    bmp.writeUInt32LE(fileSize, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(outW, 18);
    bmp.writeInt32LE(-outH, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(pixelArraySize, 34);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * bpp;
        const r = rawPixels[idx]!;
        const g = bpp >= 3 ? rawPixels[idx + 1]! : r;
        const b = bpp >= 3 ? rawPixels[idx + 2]! : r;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;

        // Saturation filter: colorful noise lines (orange, teal, purple) have high HSV saturation.
        // Dark text characters are near-black = low saturation. Skip colorful pixels.
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

        const v = (applyVF && vfBlankCol[x]) ? 255 : ((lum < threshold && sat <= maxSat) ? 0 : 255);

        for (let sy = 0; sy < scale; sy++) {
          const outY = y * scale + sy;
          const rowStart = 54 + outY * rowSize;
          for (let sx = 0; sx < scale; sx++) {
            const outX = (x * scale + sx) * 3;
            bmp[rowStart + outX] = v;
            bmp[rowStart + outX + 1] = v;
            bmp[rowStart + outX + 2] = v;
          }
        }
      }
    }
    return bmp;
  } catch {
    return buf;
  }
}

const onnxSolver = new OnnxCaptchaSolver();

// Decoded dark-pixel count per row — shared by findRowSplit.
function rowDarkCounts(buf: Buffer, threshold: number): { counts: number[]; width: number } | null {
  if (!buf || buf.length < 54 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];
  const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
  let pos = 8;
  const idatChunks: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IDAT') idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
    pos += 12 + len;
  }
  try {
    const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * bpp;
    const rowLen = 1 + stride;
    const rawPixels = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y++) {
      const filter = decompressed[y * rowLen];
      const rowIn = y * rowLen + 1;
      const rowOut = y * stride;
      const prevOut = (y - 1) * stride;
      for (let x = 0; x < stride; x++) {
        const curr = decompressed[rowIn + x];
        const left = x >= bpp ? rawPixels[rowOut + x - bpp] : 0;
        const up = y > 0 ? rawPixels[prevOut + x] : 0;
        const upLeft = (y > 0 && x >= bpp) ? rawPixels[prevOut + x - bpp] : 0;
        let val = curr;
        if (filter === 1) val = (curr + left) & 0xff;
        else if (filter === 2) val = (curr + up) & 0xff;
        else if (filter === 3) val = (curr + Math.floor((left + up) / 2)) & 0xff;
        else if (filter === 4) val = (curr + paethPredictor(left, up, upLeft)) & 0xff;
        rawPixels[rowOut + x] = val;
      }
    }
    const counts: number[] = [];
    for (let y = 0; y < height; y++) {
      let dark = 0;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * bpp;
        const r = rawPixels[idx]!;
        const g = rawPixels[idx + 1] ?? r;
        const b = rawPixels[idx + 2] ?? r;
        if (0.299 * r + 0.587 * g + 0.114 * b < threshold) dark++;
      }
      counts.push(dark);
    }
    return { counts, width };
  } catch { return null; }
}

// Finds the gap between two text rows in a 100px captcha.
// Returns { topH, botY } — actual gap boundaries (not ±2 guesses).
// Returns null if no clear gap; caller should use hardcoded fallbacks.
export function findRowSplit(buf: Buffer, threshold = 175): { topH: number; botY: number } | null {
  if (!buf || buf.length < 54) return null;
  try {
    const height = buf.readUInt32BE(20);
    if (height < 70) return null;
    const decoded = rowDarkCounts(buf, threshold);
    if (!decoded) return null;
    const { counts } = decoded;

    // 3-row rolling average to suppress single-row noise
    const smoothed = counts.map((_, y) => {
      const a = counts[y - 1] ?? counts[y]!;
      const b = counts[y]!;
      const c = counts[y + 1] ?? counts[y]!;
      return (a + b + c) / 3;
    });

    // Reference: average darkness of text zones (rows 5–25 and 75–95)
    const topZone = smoothed.slice(5, Math.min(25, height));
    const botZone = smoothed.slice(Math.min(75, height - 1), Math.min(95, height));
    const textAvg = [...topZone, ...botZone].reduce((s, v) => s + v, 0) /
                    (topZone.length + botZone.length || 1);

    // Gap threshold: a row is "gap" if it has fewer than 35% of text-zone darkness
    const gapThreshold = Math.max(textAvg * 0.35, 2);

    // Find global minimum in [28..72] on smoothed profile
    let minVal = Infinity, minY = -1;
    for (let y = 28; y <= 72 && y < height; y++) {
      if (smoothed[y]! < minVal) { minVal = smoothed[y]!; minY = y; }
    }
    if (minY < 0 || minVal >= gapThreshold) return null;

    // Expand outward from minY to find the full gap extent
    let gapStart = minY, gapEnd = minY;
    while (gapStart > 28 && smoothed[gapStart - 1]! < gapThreshold) gapStart--;
    while (gapEnd < Math.min(72, height - 1) && smoothed[gapEnd + 1]! < gapThreshold) gapEnd++;

    // Require that text zones above and below are meaningfully darker
    const aboveDark = smoothed.slice(Math.max(5, gapStart - 15), gapStart).reduce((s, v) => s + v, 0) /
                      Math.max(1, Math.min(15, gapStart - 5));
    const belowDark = smoothed.slice(gapEnd + 1, Math.min(height, gapEnd + 16)).reduce((s, v) => s + v, 0) /
                      Math.max(1, Math.min(15, height - gapEnd - 1));
    if (aboveDark < gapThreshold * 2 || belowDark < gapThreshold * 2) return null;

    return { topH: gapStart, botY: gapEnd + 1 };
  } catch { return null; }
}

export class CaptchaSolver {
  private worker: Worker | null = null;
  private ready = false;

  private initPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.ready && this.worker) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const langPath = LANG_PATH;
        const lang = ['uzb_cyrl', 'rus', 'eng'];
        this.worker = await createWorker(lang, 1, { langPath, gzip: false, cachePath: os.tmpdir() } as never);
        this.ready = true;
      })().finally(() => { this.initPromise = null; });
    }
    await this.initPromise;
  }

  parseSingleNumber(token: string | null): number | null {
    if (!token) return null;
    token = token.trim();
    const tLower = token.toLowerCase();

    // Arab raqamlari (noise sifatida sepilgan) — butunlay inkor qilamiz
    if (/^\d+$/.test(token)) {
      return null;
    }
    if (/^(?:699|699a|69a|69)$/i.test(tLower)) return 5;
    if (/^(?:—?ғўкбкиз|ғўккиз|—?ғўққиз|ғўққиз|ўкбкиз|ўккиз|туққиз|туққис|тўққис|тўккис|тоққис|узўққиз|ўзўққиз)$/i.test(tLower)) return 9;
    if (/^(?:саккис|сакис|соккис|сокис|саккыс|сзкис|ақкиз|ақкис)$/i.test(tLower)) return 8;
    if (/^(?:уни|ўни|ўнеbir|ўнебир|ўнеби|ўneб|vht|pht|ph)$/i.test(tLower)) return 11;
    if (/^(?:йирир|йирирм|дигиома|шиғиома|пая|fea|ййрарма|машинага)$/i.test(tLower)) return 20;

    if (/^(?:vuetta|vuette|vuetti|uetta)$/i.test(token)) return 17;
    if (/^(?:vuech|vue4|yuech)$/i.test(token)) return 13;
    if (/^(?:vuebir|yubir|yrpup|vupup|ўнббир|ўнбир|онбир|унбир|уни|ўни)$/i.test(token)) return 11;
    if (/(?:^|\b)(?:нол|нул|nol|zero|нопь)(?:$|\b)/i.test(token)) return 0;

    if (/^(?:ўрсбен|сбен)$/i.test(tLower)) return 15;
    if (/^(?:ўрта)$/i.test(tLower)) return 14;

    if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token) && !/(?:бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token)) return 20;
    if (new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|ўнн|ўнг|ўнa)${B_END}`, 'i').test(token) && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token)) return 10;

    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90 + one.val;
        if (/(?:саксон|саксан|sakson)/i.test(token)) return 80 + one.val;
        if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70 + one.val;
        if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60 + one.val;
        if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50 + one.val;
        if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40 + one.val;
        if (/(?:ў[ттл]{1,2}[инuй]?з|отт[инuй]?з|утт[инuй]?з|сўлтиз|сўлти|ўтиз|ottiz)/i.test(token)) return 30 + one.val;
        if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token)) return 20 + one.val;
        if (new RegExp(`${B_START}(?:ўн|он|ун|унге|ўнге|уни|ўни|on|yn|yн)${B_END}`, 'i').test(token) && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token)) return 10 + one.val;
        return one.val;
      }
    }

    if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90;
    if (/(?:саксон|саксан|sakson)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40;
    if (/(?:ўттиз|оттиз|уттиз|сўлтиз|сўлти|ўтиз|ottiz)/i.test(token)) return 30;
    if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token)) return 20;
    if (new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|on|yn|yн)${B_END}`, 'i').test(token) && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token)) return 10;
    return null;
  }

  evaluateExpression(text: string, is100px = false): string | null {
    if (!text) return null;

    let cleanText = text.trim().replace(/=+\s*$/, '').trim();
    cleanText = cleanText.replace(/=/g, ' - ').trim();
    cleanText = cleanText.replace(/([а-яa-z0-9])[-—–]([а-яa-z0-9])/gi, '$1 $2');

    // Compound word splitter
    cleanText = cleanText.replace(/(?:ўн|ун|он|ўз|ўзбек|ўне|ўни|уни)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|етис|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз|иқки|иккн|еттиi|эттиi)/gi, 'ўн $1');
    cleanText = cleanText.replace(/(?:йигирма|йигир|иеирма|иигирма|yigirma)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|етис|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз)/gi, 'йигирма $1');
    cleanText = cleanText.replace(/(?:ўттиз|оттиз|уттиз|ўтиз)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|етис|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз)/gi, 'ўттиз $1');

    const hasExplicitPlus = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(cleanText);
    const hasExplicitMinus = /(?:[-—–]|ай[ррл]|ayir|olish|minus|м[инu]нус)/i.test(cleanText);

    let clean = cleanText.replace(/[€£]/g, 'e').replace(/[@]/g, 'a').toLowerCase()
      .replace(/[|="?~`_\r\n]/g, ' ').trim();

    clean = clean.replace(/[-+*—–\s]6\s*ёш/gi, ' беш').replace(/[-+*—–\s]6\s*еш/gi, ' беш')
      .replace(/иги\s*иа/gi, 'йигирма').replace(/играет\b/gi, 'йигирма')
      .replace(/\blr\b/gi, '').trim();

    const rawTokens = clean.replace(/[-—–]/g, ' - ').replace(/\+/g, ' + ').split(/\s+/).filter(Boolean);
    const parsedNumbers: number[] = [];
    let detectedOp: '+' | '-' | null = hasExplicitPlus ? '+' : (hasExplicitMinus ? '-' : null);

    const getTensValue = (t: string): number => {
      if (/(?:тўқсон|токсон|туқсон)/i.test(t)) return 90;
      if (/(?:саксон|саксан)/i.test(t)) return 80;
      if (/(?:етмиш|yetmish)/i.test(t)) return 70;
      if (/(?:олтмиш|oltmish)/i.test(t)) return 60;
      if (/(?:еллик|эллик|ellik)/i.test(t)) return 50;
      if (/(?:қирқ|кирк|книн)/i.test(t)) return 40;
      if (/(?:ўттиз|оттиз|уттиз|ўтиз|отин)/i.test(t)) return 30;
      if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир|ййрарма|машинага|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(t)) return 20;
      return 10;
    };

    for (let i = 0; i < rawTokens.length; i++) {
      const token = rawTokens[i]!;
      if (token === '+' || token === '-') {
        detectedOp = token;
        continue;
      }
      if (/^(?:ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus)$/i.test(token)) {
        if (/ай|minus|olish/i.test(token)) detectedOp = '-';
        if (/қўш|plus/i.test(token)) detectedOp = '+';
        continue;
      }

      const isTens = new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|on|yn|yн|йигирма|й?[инuй]г[инuй]рма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|йирирм|ййрарма|йигарма|йигирм|игирма|йигрма|ўттиз|оттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон)${B_END}`, 'i').test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token);
      const tensVal = getTensValue(token);

      if (isTens) {
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal % 10 !== 0) {
          parsedNumbers.push(selfVal);
          continue;
        }
        if (i + 1 < rawTokens.length && rawTokens[i + 1] !== '+' && rawTokens[i + 1] !== '-') {
          const nextToken = rawTokens[i + 1]!;
          const nextVal = this.parseSingleNumber(nextToken);
          if (nextVal !== null && nextVal >= 1 && nextVal <= 9) {
            parsedNumbers.push(tensVal + nextVal);
            i++;
            continue;
          }
        }
        parsedNumbers.push(tensVal);
        continue;
      }

      const val = this.parseSingleNumber(token);
      if (val !== null) parsedNumbers.push(val);
    }

    const hasWordOrOp = /(?:нол|бир|икки|уч|тўрт|турт|беш|олти|онги|онти|етти|саккиз|тўққиз|туккиз|ўн|он|ун|йигирма|йигир|ўттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон|айир|қўш|minus|plus)/i.test(cleanText);
    if (!hasWordOrOp) return null;

    if (parsedNumbers.length > 3) return null;

    const isValidMathResult = (v: number) => !isNaN(v) && v >= 1 && v <= 39;

    let n1: number | null = null;
    let n2: number | null = null;

    if (parsedNumbers.length === 3 && parsedNumbers[0]! % 10 === 0 && parsedNumbers[1]! >= 1 && parsedNumbers[1]! <= 9) {
      n1 = parsedNumbers[0]! + parsedNumbers[1]!;
      n2 = parsedNumbers[2]!;
    } else if (parsedNumbers.length === 3 && parsedNumbers[0]! <= 9 && parsedNumbers[1]! >= 10) {
      n1 = parsedNumbers[1]!;
      n2 = parsedNumbers[2]!;
    } else if (parsedNumbers.length >= 2) {
      n1 = parsedNumbers[0]!;
      n2 = parsedNumbers[1]!;
    }

    if (parsedNumbers.length < 2 || n1 === null || n2 === null) return null;
    if (parsedNumbers.length > 3) return null;

    if (is100px && n1 === n2) return null;
    if (is100px && n1 < 10) return null;
    if (n1 % 10 === 0 && n2 % 10 === 0 && n1 >= 10 && n2 >= 10) return null;

    // If no operator detected: try arithmetic disambiguation.
    // If only one operator yields a result in [1,39], use it.
    if (detectedOp === null && !hasExplicitPlus && !hasExplicitMinus) {
      const resPlus = n1 + n2;
      const resMinus = Math.abs(n1 - n2);
      const plusOk = isValidMathResult(resPlus);
      const minusOk = isValidMathResult(resMinus) && n1 !== n2;
      if (plusOk && !minusOk) return String(resPlus);
      if (minusOk && !plusOk) return String(resMinus);
      // Both valid or neither: for 1-line images default to '+', for 2-line to '-'
      if (plusOk && minusOk) {
        return is100px ? String(resMinus) : String(resPlus);
      }
      return null;
    }

    const op = hasExplicitPlus ? '+' : (detectedOp ?? (is100px ? '-' : (hasExplicitMinus ? '-' : '+')));

    const resVal = op === '+' ? (n1 + n2) : Math.abs(n1 - n2);
    if (isValidMathResult(resVal)) return String(resVal);
    return null;
  }

  async terminate(): Promise<void> {
    if (this.initPromise) await this.initPromise.catch(() => {});
    if (this.worker) {
      await this.worker.terminate().catch(() => {});
      this.worker = null;
      this.ready = false;
    }
    await onnxSolver.terminate().catch(() => {});
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    if (!this.ready) await this.init();
    if (!this.worker || !imageBuffer || imageBuffer.length === 0) return null;
    const isPng = imageBuffer.length >= 4 && imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4E && imageBuffer[3] === 0x47;
    const isBmp = imageBuffer.length >= 2 && imageBuffer[0] === 0x42 && imageBuffer[1] === 0x4D;
    const isJpg = imageBuffer.length >= 3 && imageBuffer[0] === 0xFF && imageBuffer[1] === 0xD8 && imageBuffer[2] === 0xFF;
    if (!isPng && !isBmp && !isJpg) return null;
    let calculated: string | null = null;

    try {
      let is100px = false;
      let imgH = 100;
      if (isPng && imageBuffer.length >= 24) {
        const h = imageBuffer.readUInt32BE(20);
        if (h >= 90) is100px = true;
        imgH = h;
      }

      // 1-bosqich: 2-qatorli (100px) captchalarni top/bottom bo'lib o'qish
      if (is100px) {
        try {
          // Build split candidates: dynamic first (precise gap boundaries), then hardcoded fallbacks
          const dynSplit = findRowSplit(imageBuffer);
          const splitCandidates: [number, number][] = dynSplit !== null
            ? [
                [dynSplit.topH, dynSplit.botY],
                [dynSplit.topH - 1, dynSplit.botY],
                [dynSplit.topH + 1, dynSplit.botY + 1],
              ].filter(([t, b]) => t >= 28 && b <= 75 && t < b) as [number, number][]
            : [];
          // Always append hardcoded fallbacks in case dynamic splits miss
          const allSplits: [number, number][] = [...splitCandidates, [40, 42], [44, 46], [38, 40], [42, 44]];
          // Deduplicate by topH
          const seenTop = new Set<number>();
          const dedupSplits = allSplits.filter(([t]) => { if (seenTop.has(t)) return false; seenTop.add(t); return true; });

          for (const [leftX, widthW] of [[0, 330], [5, 320], [10, 310]] as const) {
            for (const [topH, botY] of dedupSplits) {
              for (const psm of ['6', '8', '13', '7', '11']) {
                await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
                const rT = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                const rB = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: botY, width: widthW, height: Math.max(10, Math.min(imgH - botY, 60)) } });
                const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';

                const hasPlus1 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tT) || /[сc]$/i.test(tT);
                const hasMinus1 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tT);
                const hasPlus2 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tB);
                const hasMinus2 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tB);
                const opSign = hasPlus1 ? '+' : (hasMinus1 ? '-' : (hasPlus2 ? '+' : (hasMinus2 ? '-' : '-')));
                const combined = `${tT} ${opSign} ${tB}`.trim();
                const ans = this.evaluateExpression(combined, true);
                if (ans !== null) { calculated = ans; break; }
              }
              if (calculated !== null) break;
            }
            if (calculated !== null) break;
          }

          // Fallback: saturation-filtered BMP for 100px images
          if (calculated === null) {
            for (const [thresh, maxSat, useVF] of [[175, 0.40, false], [165, 0.45, false], [185, 0.35, false], [175, 0.40, true], [175, 1.0, false], [155, 0.50, false], [175, 1.0, true]] as const) {
              const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, thresh, 3, maxSat, useVF);
              if (bmpBuf && bmpBuf !== imageBuffer) {
                const bmpSplitCandidates: [number, number][] = dynSplit !== null
                  ? [[dynSplit.topH * 3, dynSplit.botY * 3], [(dynSplit.topH - 1) * 3, dynSplit.botY * 3]]
                  : [[40 * 3, 42 * 3], [44 * 3, 46 * 3]];
                const allBmpSplits: [number, number][] = [...bmpSplitCandidates, [46 * 3, 38 * 3], [48 * 3, 40 * 3]];
                const seenBmpTop = new Set<number>();
                const dedupBmpSplits = allBmpSplits.filter(([t]) => { if (seenBmpTop.has(t)) return false; seenBmpTop.add(t); return true; });
                for (const [leftX, widthW] of [[0, 330 * 3], [15, 310 * 3]] as const) {
                  for (const [topH, botY] of dedupBmpSplits) {
                    for (const psm of ['6', '8', '13', '7']) {
                      await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
                      const rT = await this.worker.recognize(bmpBuf, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                      const rB = await this.worker.recognize(bmpBuf, { rectangle: { left: leftX, top: botY, width: widthW, height: Math.max(30, Math.min(imgH * 3 - botY, 180)) } });
                      const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                      const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                      const hasPlus1 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tT) || /[сc]$/i.test(tT);
                      const hasMinus1 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tT);
                      const hasPlus2 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tB);
                      const hasMinus2 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tB);
                      const opSign = hasPlus1 ? '+' : (hasMinus1 ? '-' : (hasPlus2 ? '+' : (hasMinus2 ? '-' : '-')));
                      const combined = `${tT} ${opSign} ${tB}`.trim();
                      const ans = this.evaluateExpression(combined, true);
                      if (ans !== null) { calculated = ans; break; }
                    }
                    if (calculated !== null) break;
                  }
                  if (calculated !== null) break;
                }
                if (calculated !== null) break;
              }
            }
          }
        } catch { /* ignore */ }
        if (calculated !== null) return calculated;
      }

      // 2-bosqich: RAW image — har xil PSM rejimlarida o'qish
      if (calculated === null) {
        for (const psm of ['6', '7', '8', '13', '11']) {
          await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
          const ret = await this.worker.recognize(imageBuffer);
          const txt = ret.data?.text?.trim() || '';
          if (process.env.DEBUG_CAPTCHA === 'true') {
            console.log(`[captcha debug] Pass 1 (raw, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
          }
          const ans = this.evaluateExpression(txt, is100px);
          if (ans !== null) { calculated = ans; break; }
        }
      }

      // 3-bosqich: Saturation-filtered BMP (colorful noise linelarni olib tashlaydi)
      if (calculated === null) {
        for (const [thresh, maxSat, useVF] of [[175, 0.40, false], [165, 0.45, false], [185, 0.35, false], [175, 0.55, false], [155, 0.50, false], [175, 1.0, false], [175, 0.40, true], [175, 1.0, true], [185, 1.0, false]] as const) {
          const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, thresh, 3, maxSat, useVF);
          if (bmpBuf && bmpBuf !== imageBuffer) {
            for (const psm of ['7', '8', '13', '6']) {
              await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
              const ret = await this.worker.recognize(bmpBuf);
              const txt = ret.data?.text?.trim() || '';
              const ans = this.evaluateExpression(txt, is100px);
              if (ans !== null) { calculated = ans; break; }
            }
            if (calculated !== null) break;
          }
        }
      }
    } catch {
      calculated = null;
    }

    // 4-bosqich: ONNX CRNN fallback — tesseract null qaytarganda
    if (calculated === null) {
      try {
        const onnxResult = await onnxSolver.solve(imageBuffer);
        if (onnxResult !== null && Number.isInteger(onnxResult) && onnxResult >= 1 && onnxResult <= 39) {
          calculated = String(onnxResult);
        }
      } catch { /* ignore */ }
    }

    return calculated;
  }
}
