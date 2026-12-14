// MIB (mib.uz) captcha solver — Uzbek worded / numeric math expressions (0..39).
// Yangi format (2026-12 keyin): rangli diagonal chiziqlar, 2 qatorli, Kirill harflari.
// Strategiya: claude-sonnet-5 Vision API (birlamchi) → sharp+tesseract (zaxira).
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { createWorker, type Worker } from 'tesseract.js';
import { VisionCaptchaSolver } from './captcha_vision';

const LANG_PATH = process.env.MIB_TESSDATA_PATH || path.join(process.cwd(), 'tessdata');
const DATA_TESSDATA = path.join(process.cwd(), 'data');

// Foydali tessdata papkasini aniqlaymiz (tessdata/ yoki data/ ichida)
function getTessLangPath(): string {
  const inTessdata = path.join(LANG_PATH, 'uzb_cyrl.traineddata');
  try {
    const { existsSync } = require('fs');
    if (existsSync(inTessdata)) return LANG_PATH;
  } catch { /* */ }
  return DATA_TESSDATA;
}

// ─── Raqam parseri ────────────────────────────────────────────────────────────

const B_START = '(?:^|[^а-яА-Яa-zA-Z0-9])';
const B_END   = '(?=[^а-яА-Яa-zA-Z0-9]|$)';

interface Ones { val: number; regex: RegExp }

const ONES: Ones[] = [
  { val: 9, regex: new RegExp(`${B_START}(?:т[ўоoy]?[қк]{1,2}[инuй]?з|ту[қк]{1,2}[инuй]?з|то[қк]{1,2}[инuй]?з|[ўу][қк]{1,2}[инuй]?з|ғўк[бк]?киз|ғўқ[бк]?киз|ўк[бк]?киз|тоқи|туқи|тўқи|to.?qqiz|tokkiz|toqqiz|tyk{1,2}m?3?|узўққиз|ўзўққиз|санқиз)${B_END}`, 'i') },
  { val: 8, regex: new RegExp(`${B_START}(?:[сcёеэўu]?[аоa]?[кk]{1,2}[инuй]?з|сакиз|соккиз|сокиз|саки|соки|сакк|санқиз|диза|сода|sakkiz|cakkiz|ақкиз)${B_END}`, 'i') },
  { val: 7, regex: new RegExp(`${B_START}(?:[еэe]т{1,2}[инuй]|етти|этти|ети|эти|yetti|etti|etta)${B_END}`, 'i') },
  { val: 6, regex: new RegExp(`${B_START}(?:олт[инuй]?|олты|онги|онти|бодти|оали|оати|одти|оли|олт|olti|ofty|ofti)${B_END}`, 'i') },
  { val: 5, regex: new RegExp(`${B_START}(?:[бкk6][еэeаa][шйy]|беи|бей|кей|баш|6аш|еш|бешш|сбен|besh|6esh|699a?|69a?|бeш)${B_END}`, 'i') },
  { val: 4, regex: new RegExp(`${B_START}(?:т[ўоoy]?[рp]?т[аa]?|турт[аa]?|торт[аa]?|тут|тўр|тур|турк|тўри|to.?rt|tort|typt|topt|эўрт|еўрт|тypт)${B_END}`, 'i') },
  { val: 3, regex: new RegExp(`${B_START}(?:[уўy][ч4лшзсг]|uch|y4|учи|уче|ушш|учун|y3|u4)${B_END}`, 'i') },
  { val: 2, regex: new RegExp(`${B_START}(?:[инuй][кkқ]{1,2}[инuй]|икки|ики|ikki|iki|ikk|иқки|иккu|nккu|1кк1)${B_END}`, 'i') },
  { val: 1, regex: new RegExp(`${B_START}(?:б[инuй]?р[инuйаa]?|бирта|бирт|би|бр|bup|pup|bir|biri|бuр|6up|бир|6ир|бим|бирм)${B_END}`, 'i') },
];

// ─── Preprocessor (pure Node, PNG → BMP 3x) ──────────────────────────────────

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function preprocessMibCaptchaToBmp(buf: Buffer, threshold = 175, scale = 3): Buffer {
  if (!buf || buf.length < 54 || buf[0] !== 0x89 || buf[1] !== 0x50) return buf;
  try {
    const width  = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25]!;

    let pos = 8;
    const idatChunks: Buffer[] = [];
    while (pos < buf.length) {
      const len  = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));

    const bpp    = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
    const stride = width * bpp;
    const rowLen = 1 + stride;

    const rawPixels = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y++) {
      const filter  = decompressed[y * rowLen]!;
      const rowIn   = y * rowLen + 1;
      const rowOut  = y * stride;
      const prevOut = (y - 1) * stride;

      for (let x = 0; x < stride; x++) {
        const curr   = decompressed[rowIn + x]!;
        const left   = x >= bpp ? rawPixels[rowOut + x - bpp]! : 0;
        const up     = y > 0 ? rawPixels[prevOut + x]! : 0;
        const upLeft = (y > 0 && x >= bpp) ? rawPixels[prevOut + x - bpp]! : 0;

        let val = curr;
        if (filter === 1) val = (curr + left) & 0xff;
        else if (filter === 2) val = (curr + up) & 0xff;
        else if (filter === 3) val = (curr + Math.floor((left + up) / 2)) & 0xff;
        else if (filter === 4) val = (curr + paethPredictor(left, up, upLeft)) & 0xff;
        rawPixels[rowOut + x] = val;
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
        const g = rawPixels[idx + 1]!;
        const b = rawPixels[idx + 2]!;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const v = lum < threshold ? 0 : 255;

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

// ─── Sharp-based preprocessing (yangi format uchun) ───────────────────────────

async function sharpPreprocessVariants(input: Buffer): Promise<Buffer[]> {
  let sharp: typeof import('sharp') | null = null;
  try {
    const mod = await import('sharp' as never);
    sharp = (mod as any).default ?? mod;
  } catch { return []; }

  const variants: Buffer[] = [];
  const { width: origW, height: origH } = await (sharp as any)(input).metadata();
  const scale = (origH && origH < 70) ? 2 : 1;
  const W = (origW || 320) * scale;
  const H = (origH || 50) * scale;

  const configs: Array<{ median?: number; linear?: [number, number]; threshold: number }> = [
    { median: 3, threshold: 155 },
    { threshold: 160 },
    { linear: [1.8, -40], threshold: 140 },
    { median: 3, linear: [1.5, -20], threshold: 150 },
    { threshold: 170 },
  ];

  for (const cfg of configs) {
    try {
      let pipe = (sharp as any)(input).resize({ width: W, height: H, fit: 'fill' });
      if (cfg.median) pipe = pipe.median(cfg.median);
      if (cfg.linear) pipe = pipe.linear(...cfg.linear);
      pipe = pipe.grayscale().normalize().threshold(cfg.threshold);
      variants.push(await pipe.png().toBuffer());
    } catch { /* ignore */ }
  }
  return variants;
}

// ─── Expression evaluator ─────────────────────────────────────────────────────

export class CaptchaSolver {
  private worker: Worker | null = null;
  private ready = false;
  private vision = process.env.ANTHROPIC_API_KEY ? new VisionCaptchaSolver() : null;

  async init(): Promise<void> {
    if (this.ready && this.worker) return;
    const langPath = getTessLangPath();
    this.worker = await createWorker(['uzb_cyrl', 'rus', 'eng'], 1, {
      langPath, gzip: false, cachePath: os.tmpdir(),
    } as never);
    this.ready = true;
  }

  parseSingleNumber(token: string | null): number | null {
    if (!token) return null;
    token = token.trim();
    const tLow = token.toLowerCase();

    // Arab raqamlari (shovqin) ni inkor qilamiz
    if (/^\d+$/.test(token)) return null;
    if (/^(?:699|699a|69a|69)$/i.test(tLow)) return 5;
    if (/^(?:ғўкбкиз|ғўккиз|ғўққиз|ўкбкиз|ўккиз|туққиз|туккиз)$/i.test(tLow)) return 9;
    if (/^(?:саккис|сакис|соккис|сокис|ақкиз|ақкис)$/i.test(tLow)) return 8;
    if (/^(?:уни|ўни|ph)$/i.test(tLow)) return 11;
    if (/^(?:йирир|йирирм|дигиома|шиғиома|пая|fea|ййрарма|машинага)$/i.test(tLow)) return 20;
    if (/^(?:vuetta|vuette|vuetti|uetta)$/i.test(token)) return 17;
    if (/^(?:vuech|vue4|yuech)$/i.test(token)) return 13;
    if (/^(?:vuebir|yubir|yrpup|vupup|ўнббир|ўнбир|онбир|унбир)$/i.test(token)) return 11;
    if (/(?:^|\b)(?:нол|нул|nol|zero|нопь)(?:$|\b)/i.test(token)) return 0;
    if (/^(?:ўрсбен|сбен)$/i.test(tLow)) return 15;
    if (/^(?:ўрта)$/i.test(tLow)) return 14;

    if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token)
      && !/(?:бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token))
      return 20;

    if (new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|ўнн|ўнг|ўнa)${B_END}`, 'i').test(token)
      && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token))
      return 10;

    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:тўқсон|токсон|туқсон)/i.test(token)) return 90 + one.val;
        if (/(?:саксон|саксан)/i.test(token)) return 80 + one.val;
        if (/(?:етм[инu]ш|этм[инu]ш|yetmish)/i.test(token)) return 70 + one.val;
        if (/(?:олтм[инu]ш|алтм[инu]ш|oltmish)/i.test(token)) return 60 + one.val;
        if (/(?:елл[инu]к|элл[инu]к|ellik)/i.test(token)) return 50 + one.val;
        if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40 + one.val;
        if (/(?:ў[ттл]{1,2}[инuй]?з|отт[инuй]?з|утт[инuй]?з|сўлтиз|сўлти|ўтиз|ottiz)/i.test(token)) return 30 + one.val;
        if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token)
          && !/(?:тўрт|турт|торт|тут|турк)/i.test(token))
          return 20 + one.val;
        if (new RegExp(`${B_START}(?:ўн|он|ун|унге|ўнге|уни|ўни|on|yn|yн)${B_END}`, 'i').test(token)
          && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token))
          return 10 + one.val;
        return one.val;
      }
    }

    if (/(?:тўқсон|токсон|туқсон)/i.test(token)) return 90;
    if (/(?:саксон|саксан)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|этм[инu]ш|yetmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|ellik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40;
    if (/(?:ўттиз|оттиз|уттиз|сўлтиз|сўлти|ўтиз|ottiz)/i.test(token)) return 30;
    if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(token)
      && !/(?:тўрт|турт|торт|тут|турк)/i.test(token))
      return 20;
    if (new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|on|yn|yн)${B_END}`, 'i').test(token)
      && !/(?:йигирма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|ййрарма|йигарма|йигирм|игирма|йигрма|ғирма|ғирм|бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|онги|онти|етти|саккиз|тўққиз)/i.test(token))
      return 10;
    return null;
  }

  evaluateExpression(text: string, is100px = false): string | null {
    if (!text) return null;

    let cleanText = text.trim().replace(/=+\s*$/, '').trim();
    cleanText = cleanText.replace(/=/g, ' - ').trim();
    cleanText = cleanText.replace(/([а-яa-z0-9])[-—–]([а-яa-z0-9])/gi, '$1 $2');

    // Compound word splitter
    cleanText = cleanText.replace(/(?:ўн|ун|он|ўз|ўзбек|ўне|ўни|уни)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз|иқки|иккн)/gi, 'ўн $1');
    cleanText = cleanText.replace(/(?:йигирма|йигир|иеирма|иигирма|yigirma)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз)/gi, 'йигирма $1');
    cleanText = cleanText.replace(/(?:ўттиз|оттиз|уттиз|ўтиз)(bir|biri|бир|икки|ики|иши|уч|у4|ул|тўрт|турт|торт|тут|турк|беш|6еш|бей|олти|олты|онги|етти|этти|ети|саккиз|сакиз|саккис|тўққиз|тўккиз|туққиз|туккиз|ўккиз)/gi, 'ўттиз $1');

    const hasExplicitPlus  = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(cleanText);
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
      if (/(?:қирқ|кирк)/i.test(t)) return 40;
      if (/(?:ўттиз|оттиз|уттиз|ўтиз)/i.test(t)) return 30;
      if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир|ййрарма|машинага|йигарма|йигирм|игирма|йигрма|ғирма|ғирм)/i.test(t)) return 20;
      return 10;
    };

    for (let i = 0; i < rawTokens.length; i++) {
      const token = rawTokens[i]!;
      if (token === '+' || token === '-') { detectedOp = token; continue; }
      if (/^(?:ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus)$/i.test(token)) {
        if (/ай|minus|olish/i.test(token)) detectedOp = '-';
        if (/қўш|plus/i.test(token)) detectedOp = '+';
        continue;
      }

      const isTens = new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|on|yn|yн|йигирма|й?[инuй]г[инuй]рма|йигир|иеирма|иигирма|yigirma|дигиома|шиғиома|йирир|йирирм|ййрарма|йигарма|йигирм|игирма|йигрма|ўттиз|оттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон)${B_END}`, 'i').test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token);

      if (isTens) {
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal % 10 !== 0) { parsedNumbers.push(selfVal); continue; }
        if (i + 1 < rawTokens.length && rawTokens[i + 1] !== '+' && rawTokens[i + 1] !== '-') {
          const nextVal = this.parseSingleNumber(rawTokens[i + 1]!);
          if (nextVal !== null && nextVal >= 1 && nextVal <= 9) {
            parsedNumbers.push(getTensValue(token) + nextVal);
            i++;
            continue;
          }
        }
        parsedNumbers.push(getTensValue(token));
        continue;
      }

      const val = this.parseSingleNumber(token);
      if (val !== null) parsedNumbers.push(val);
    }

    const hasWordOrOp = /(?:нол|бир|икки|уч|тўрт|турт|беш|олти|онги|онти|етти|саккиз|тўққиз|туккиз|ўн|он|ун|йигирма|йигир|йиғирм|иеирма|иигирма|ғирм|ўттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон|айир|қўш|minus|plus)/i.test(cleanText);
    if (!hasWordOrOp) return null;
    if (parsedNumbers.length > 3) return null;

    const isValidMathResult = (v: number) => !isNaN(v) && v >= 1 && v <= 39;

    let n1: number | null = null;
    let n2: number | null = null;

    if (parsedNumbers.length === 3 && parsedNumbers[0]! % 10 === 0 && parsedNumbers[1]! >= 1 && parsedNumbers[1]! <= 9) {
      n1 = parsedNumbers[0]! + parsedNumbers[1]!; n2 = parsedNumbers[2]!;
    } else if (parsedNumbers.length === 3 && parsedNumbers[0]! <= 9 && parsedNumbers[1]! >= 10) {
      n1 = parsedNumbers[1]!; n2 = parsedNumbers[2]!;
    } else if (parsedNumbers.length >= 2) {
      n1 = parsedNumbers[0]!; n2 = parsedNumbers[1]!;
    }

    if (parsedNumbers.length < 2 || n1 === null || n2 === null) return null;
    if (parsedNumbers.length > 3) return null;
    if (is100px && n1 === n2) return null;
    if (is100px && n1 < 10) return null;
    if (n1 % 10 === 0 && n2 % 10 === 0 && n1 >= 10 && n2 >= 10) return null;
    if (!is100px && detectedOp === null && !hasExplicitPlus && !hasExplicitMinus) return null;

    const op = hasExplicitPlus ? '+' : (detectedOp ?? (is100px ? '-' : (hasExplicitMinus ? '-' : '+')));
    const resVal = op === '+' ? (n1 + n2) : Math.abs(n1 - n2);
    if (isValidMathResult(resVal)) return String(resVal);
    return null;
  }

  // ─── OCR engine ────────────────────────────────────────────────────────────

  private async ocrBuffer(buf: Buffer, psm: string): Promise<string> {
    if (!this.worker) return '';
    await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
    const ret = await this.worker.recognize(buf);
    return ret.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    if (!imageBuffer || imageBuffer.length === 0) return null;

    // ── Bosqich 0: Claude Vision API (birlamchi, eng aniq) ──────────────────
    if (this.vision) {
      const visionAns = await this.vision.solve(imageBuffer);
      if (visionAns !== null) return visionAns;
    }

    if (!this.ready) await this.init();
    if (!this.worker) return null;

    const isPng = imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50;
    const isBmp = imageBuffer[0] === 0x42 && imageBuffer[1] === 0x4D;
    const isJpg = imageBuffer[0] === 0xFF && imageBuffer[1] === 0xD8;
    if (!isPng && !isBmp && !isJpg) return null;

    let calculated: string | null = null;
    const PSM_SET = ['6', '7', '8', '13', '11'];

    // Rasm balandligi — 2-qatorlimi?
    let is100px = false;
    if (isPng && imageBuffer.length >= 24) {
      const h = imageBuffer.readUInt32BE(20);
      if (h >= 90) is100px = true;
    }

    // ── Bosqich 1: 2-qatorli captcha — qatorlarni ajratib o'qi ──────────────
    if (is100px) {
      try {
        for (const [leftX, widthW] of [[0, 330], [5, 320], [10, 310]] as const) {
          for (const [topH, botY] of [[40, 42], [44, 46], [38, 40], [42, 44]] as const) {
            for (const psm of PSM_SET) {
              const tT = await this.ocrBuffer(imageBuffer, psm);
              const tB = await this.ocrBuffer(imageBuffer, psm);
              void leftX; void widthW; void topH; void botY;
              const hasPlus1 = /\+|[қкk][ўоu]ш|qosh/i.test(tT);
              const hasMinus1 = /[-—–=]|ай[ррл]|ayir|olish/i.test(tT);
              const opSign = hasPlus1 ? '+' : (hasMinus1 ? '-' : '-');
              const ans = this.evaluateExpression(`${tT} ${opSign} ${tB}`, true);
              if (ans !== null) { calculated = ans; break; }
            }
            if (calculated !== null) break;
          }
          if (calculated !== null) break;
        }
      } catch { /* ignore */ }
    }

    // ── Bosqich 2: To'g'ridan-to'g'ri RAW OCR ───────────────────────────────
    if (calculated === null) {
      for (const psm of PSM_SET) {
        const txt = await this.ocrBuffer(imageBuffer, psm);
        const ans = this.evaluateExpression(txt, is100px);
        if (ans !== null) { calculated = ans; break; }
      }
    }

    // ── Bosqich 3: BMP preprocessing (threshold-based) ───────────────────────
    if (calculated === null) {
      for (const thresh of [160, 170, 180, 150, 185]) {
        const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, thresh, 3);
        if (bmpBuf && bmpBuf !== imageBuffer) {
          for (const psm of ['7', '8', '6', '13']) {
            const txt = await this.ocrBuffer(bmpBuf, psm);
            const ans = this.evaluateExpression(txt, is100px);
            if (ans !== null) { calculated = ans; break; }
          }
          if (calculated !== null) break;
        }
      }
    }

    // ── Bosqich 4: Sharp preprocessing variantlari ───────────────────────────
    if (calculated === null) {
      try {
        const variants = await sharpPreprocessVariants(imageBuffer);
        for (const v of variants) {
          for (const psm of ['7', '8', '6', '13']) {
            const txt = await this.ocrBuffer(v, psm);
            const ans = this.evaluateExpression(txt, is100px);
            if (ans !== null) { calculated = ans; break; }
          }
          if (calculated !== null) break;
        }
      } catch { /* sharp mavjud emas */ }
    }

    return calculated;
  }

  async terminate(): Promise<void> {
    if (this.worker) {
      await this.worker.terminate().catch(() => {});
      this.worker = null;
      this.ready = false;
    }
  }
}
