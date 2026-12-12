// MIB (mib.uz) captcha solver — Uzbek worded / numeric math expressions (0..30), solved locally by
// tesseract.js OCR across multiple PSM modes. Ported from tests/src/captcha_solver.js; disk audit
// logging dropped (a long-running worker keeps one shared tesseract worker in memory).
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createWorker, type Worker } from 'tesseract.js';

// Load the OCR language model from a BUNDLED file (tessdata/eng.traineddata), NOT the CDN — the prod
// server can reach mib.uz but its egress may block jsdelivr/unpkg, which would hang createWorker
// forever. gzip:false because the shipped file is uncompressed; cachePath must be writable.
const LANG_PATH = process.env.MIB_TESSDATA_PATH || path.join(process.cwd(), 'tessdata');

interface Ones { val: number; regex: RegExp }
const ONES: Ones[] = [
  { val: 9, regex: /(?:^|\b)(?:т[ўоo]?[қкk]{2,}[инu]?з?|ўшўқ|тоққ[инu]з|тоққ|туққ[инu]з|туққ|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm)(?:$|\b)/i },
  { val: 8, regex: /(?:^|\b|\s)(?:[сc]акк[инu]з|акк[инu]з|акк[инu]|[сc]акк|[сc]ак[инu]з|sakkiz|cakkiz|cakk|cakkm)(?:$|\b|\s)/i },
  { val: 7, regex: /(?:^|\b|\s)(?:[еэaа]тт[инu]|[еэaа]т[инu]|аттис|зсатти|еттис|гетти|ettu|etti|yetti|ett|eTt|eTT|реленетти|релен|еленетти)(?:$|\b|\s)/i },
  { val: 6, regex: /(?:^|\b)(?:олт[инu]|олты|бодти|бодт|olti|ontu|onTn)(?:$|\b)/i },
  { val: 5, regex: /(?:^|\b|\s)(?:беш|бэш|бeш|в5|бваш|бенги|бенг|6esh|besh|6ew)(?:$|\b|\s)/i },
  { val: 4, regex: /(?:^|\b)(?:т[ўоoy]рт|тўрт|турт|торт|to.?rt|tort|typt|topt)(?:$|\b)/i },
  { val: 3, regex: /(?:^|\b)(?:уч|y4|uy|uch|yч|yu|учч|у4)(?:$|\b)/i },
  { val: 2, regex: /(?:^|\b)(?:[инu]кк[инu]|[инu]к[инu]|мики|[инu]нн[инu]к|[инu]нн[инu]кс|ўрикки|урикки|вкки|[инu]ккu|ukk|ikk|mkk)(?:$|\b)/i },
  { val: 1, regex: /(?:^|\b)(?:б[инu]р|оир|вир|вup|бuр|бирт|6up|6mp|bir)(?:$|\b)/i },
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

export function preprocessMibCaptchaToBmp(buf: Buffer, threshold = 175, scale = 3): Buffer {
  if (!buf || buf.length < 54 || buf[0] !== 0x89 || buf[1] !== 0x50) return buf;
  try {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const bitDepth = buf[24];
    const colorType = buf[25];

    let pos = 8;
    const idatChunks: Buffer[] = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') {
        idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
      }
      pos += 12 + len;
    }
    const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));

    const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 0 ? 1 : 3));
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

    // 1. Dinamik kontrast va luminance stretching
    let minLum = 255;
    let maxLum = 0;
    const lums = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * bpp;
        const r = rawPixels[idx];
        const g = rawPixels[idx + 1];
        const b = rawPixels[idx + 2];
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        lums[y * width + x] = l;
        if (l < minLum) minLum = l;
        if (l > maxLum) maxLum = l;
      }
    }
    const range = maxLum > minLum ? (maxLum - minLum) : 1;

    // 2. Binarizatsiya maskasi
    const binary = new Uint8Array(width * height);
    for (let i = 0; i < lums.length; i++) {
      const normL = ((lums[i] - minLum) / range) * 255;
      binary[i] = normL < threshold ? 1 : 0;
    }

    // 3. Shovqin va yakka piksellarni tozalash (3x3 Despeckle Filter)
    const cleanBinary = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (binary[idx] === 1) {
          let neighbors = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              const ny = y + dy;
              if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
                if (binary[ny * width + nx] === 1) neighbors++;
              }
            }
          }
          cleanBinary[idx] = neighbors >= 1 ? 1 : 0;
        } else {
          cleanBinary[idx] = 0;
        }
      }
    }

    // 4. 3x Kattalashtirish (Enlarged 3x BMP Stream)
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
        const isText = cleanBinary[y * width + x] === 1;
        const v = isText ? 0 : 255;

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

export class CaptchaSolver {
  private worker: Worker | null = null;
  private ready = false;

  async init(): Promise<void> {
    if (this.ready && this.worker) return;
    const debianPath5 = '/usr/share/tesseract-ocr/5/tessdata/uzb_cyrl.traineddata';
    const debianPath4 = '/usr/share/tesseract-ocr/4.00/tessdata/uzb_cyrl.traineddata';
    const localUzbPath = path.join(LANG_PATH, 'uzb_cyrl.traineddata');

    let langPath = LANG_PATH;
    let lang = 'eng';

    if (fs.existsSync(debianPath5)) {
      langPath = '/usr/share/tesseract-ocr/5/tessdata';
      lang = 'uzb_cyrl';
    } else if (fs.existsSync(debianPath4)) {
      langPath = '/usr/share/tesseract-ocr/4.00/tessdata';
      lang = 'uzb_cyrl';
    } else if (fs.existsSync(localUzbPath)) {
      langPath = LANG_PATH;
      lang = 'uzb_cyrl';
    }

    this.worker = await createWorker(lang, 1, { langPath, gzip: false, cachePath: os.tmpdir() } as never);
    this.ready = true;
  }

  parseSingleNumber(token: string | null): number | null {
    if (!token) return null;
    token = token.trim();
    if (/^\d+$/.test(token)) return parseInt(token, 10);
    if (/(?:^|\b)(?:нол|нул|nol|zero|нопь)(?:$|\b)/i.test(token)) return 0;
    if (/(?:юз|йуз|yuz)/i.test(token)) return 100;
    if (/(?:тўқсон|токсон|туқсон|toqson|tokson|toqsan)/i.test(token)) return 90;
    if (/(?:саксон|саксан|sakson|saksan)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish|yettmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik|elik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk|kyrk)/i.test(token)) return 40;
    if (/(?:ўтт[инu]з|отт[инu]з|утт[инu]з|ottiz|o.?ttiz|ytt|uttiz)/i.test(token)) return 30;
    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90 + one.val;
        if (/(?:саксон|саксан|sakson)/i.test(token)) return 80 + one.val;
        if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70 + one.val;
        if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60 + one.val;
        if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50 + one.val;
        if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40 + one.val;
        if (/(?:ўтт[инu]з|отт[инu]з|утт[инu]з|ottiz)/i.test(token)) return 30 + one.val;
        if (/(?:й[инu]г[инu]рма|й[инu]г[инu]р|й[инu]ғир|й[инu]р[инu]рма|й[инu]р[инu]р|[инu][инu]рма|[инu][инu]рм|кабай|yigirma|yugurma|yigir|yug)/i.test(token)) return 20 + one.val;
        if (/(?:ўн|он|ун|унге|ўнге|on|yn|yh|yн|vh|ўне|ўнеб|ўнеби)/i.test(token)) return 10 + one.val;
        return one.val;
      }
    }
    if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90;
    if (/(?:саксон|саксан|sakson)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40;
    if (/(?:ўтт[инu]з|отт[инu]з|утт[инu]з|ottiz)/i.test(token)) return 30;
    if (/(?:й[инu]г[инu]рма|й[инu]г[инu]р|й[инu]ғир|й[инu]р[инu]рма|й[инu]р[инu]р|[инu][инu]рма|[инu][инu]рм|кабай|yigirma|yugurma|yigir|yug)/i.test(token)) return 20;
    if (/(?:ўн|он|ун|on|yn|yh|yн|vh|ўне|ўнеб)/i.test(token)) return 10;
    return null;
  }

  evaluateExpression(text: string): string | null {
    if (!text) return null;

    const hasMinus = /-|—|–|ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|ай[инu]р|айр|ар[инu]ш/i.test(text);
    const hasMultiply = /\*|x|х|кўпайт[инu]р[инu]ш|kupaytirish/i.test(text);
    const hasPlus = /\+|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus|кош[инu]ш|куш[инu]ш/i.test(text);

    const op = hasMinus ? '-' : (hasMultiply ? '*' : '+');

    let clean = text.replace(/[€]/g, 'e').replace(/[£]/g, 'e').replace(/[@]/g, 'a').toLowerCase()
      .replace(/[|="?~`_\r\n]/g, ' ').trim();

    // Operator belgilarini bo'sh joyga almashtirib tokenlarga ajratamiz
    const cleanTokensText = clean.replace(/[-+*—–]/g, ' ');
    const tokens = cleanTokensText.split(/\s+/).filter(Boolean);
    const parsedNumbers: number[] = [];

    const getTensValue = (t: string): number => {
      if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(t)) return 90;
      if (/(?:саксон|саксан|sakson)/i.test(t)) return 80;
      if (/(?:етмиш|етмыш|этмиш|yetmish)/i.test(t)) return 70;
      if (/(?:олтмиш|олтмыш|алтмиш|oltmish)/i.test(t)) return 60;
      if (/(?:еллик|эллик|элик|елик|ellik)/i.test(t)) return 50;
      if (/(?:қирқ|кирк|кырк|qirq|kirk)/i.test(t)) return 40;
      if (/(?:ўттиз|оттиз|уттиз|ottiz)/i.test(t)) return 30;
      if (/(?:йигирма|йигир|йиғир|йирирма|иирма|yigirma|yugurma)/i.test(t)) return 20;
      return 10;
    };

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      // Operator so'zlarini o'tkazib yuboramiz
      if (/^(?:ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus|кўпайт[инu]р[инu]ш|kupaytirish)$/i.test(token)) {
        continue;
      }

      const isTens = /(?:^|\b)(?:ўн|он|ун|on|yn|yh|yн|vh|ўне|ўнеб|й[инu]г[инu]рма|й[инu]г[инu]р|й[инu]ғир|й[инu]р[инu]рма|[инu][инu]рма|yigirma|yugurma|ўтт[инu]з|отт[инu]з|утт[инu]з|ottiz|қирқ|к[инu]рқ|кырк|qirq|kirk|елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik|олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish|етм[инu]ш|етмыш|этм[инu]ш|yetmish|саксон|саксан|sakson|тўқсон|токсон|туқсон|toqson)(?:$|\b)/i.test(token);
      const tensVal = getTensValue(token);

      if (isTens) {
        // Tokenning o'zi allaqachon birikkan son bo'lsa (masalan "ўнбеш" yoki "қирқбеш")
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal % 10 !== 0) {
          parsedNumbers.push(selfVal);
          continue;
        }

        // Keyingi token 1..9 oralig'idagi birlik bo'lsa (masalan "қирқ" + "беш" = 45)
        if (i + 1 < tokens.length) {
          const nextToken = tokens[i + 1];
          const nextVal = this.parseSingleNumber(nextToken);
          if (nextVal !== null && nextVal >= 1 && nextVal <= 9) {
            parsedNumbers.push(tensVal + nextVal);
            i++; // Keyingi tokenni ham ishlatdik
            continue;
          }
        }

        parsedNumbers.push(tensVal);
        continue;
      }

      const val = this.parseSingleNumber(token);
      if (val !== null) {
        parsedNumbers.push(val);
      }
    }

    const isValidMathResult = (v: number) => !isNaN(v) && v >= 1 && v <= 39;

    if (parsedNumbers.length >= 2) {
      const n1 = parsedNumbers[0]!;
      const n2 = parsedNumbers[1]!;
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }

    // MIB captchalari har doim 2 ta sonli matematik amal (masalan: "ўн беш айириш етти") bo'ladi.
    // Shovqindan tasodifiy 1 ta son o'qib olib noto'g'ri taxmin yuborilmasligi uchun kamida 2 ta son topilishi shart.
    return null;
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    if (!this.ready) await this.init();
    if (!this.worker || !imageBuffer || imageBuffer.length === 0) return null;
    let calculated: string | null = null;
    try {
      // Pass 1: Original image buffer
      for (const psm of ['7', '8', '6', '13', '11']) {
        await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
        const ret = await this.worker.recognize(imageBuffer);
        const txt = ret.data?.text?.trim() || '';
        const ans = this.evaluateExpression(txt);
        if (ans !== null) { calculated = ans; break; }
      }

      // Pass 2: Preprocessed Binarized 2x BMP image buffer (Threshold 180)
      if (calculated === null) {
        const bmpBuffer = preprocessMibCaptchaToBmp(imageBuffer, 180);
        if (bmpBuffer && bmpBuffer !== imageBuffer) {
          for (const psm of ['7', '8', '6', '13', '11']) {
            await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
            const ret = await this.worker.recognize(bmpBuffer);
            const txt = ret.data?.text?.trim() || '';
            const ans = this.evaluateExpression(txt);
            if (ans !== null) { calculated = ans; break; }
          }
        }
      }

      // Pass 3: Preprocessed Binarized 2x BMP image buffer (Alternative Threshold 150)
      if (calculated === null) {
        const bmpBuffer150 = preprocessMibCaptchaToBmp(imageBuffer, 150);
        if (bmpBuffer150 && bmpBuffer150 !== imageBuffer) {
          for (const psm of ['7', '8', '6', '13', '11']) {
            await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
            const ret = await this.worker.recognize(bmpBuffer150);
            const txt = ret.data?.text?.trim() || '';
            const ans = this.evaluateExpression(txt);
            if (ans !== null) { calculated = ans; break; }
          }
        }
      }

      // Pass 4: Preprocessed Binarized 2x BMP image buffer (Optimal Threshold 165)
      if (calculated === null) {
        const bmpBuffer165 = preprocessMibCaptchaToBmp(imageBuffer, 165);
        if (bmpBuffer165 && bmpBuffer165 !== imageBuffer) {
          for (const psm of ['7', '8', '6', '13', '11']) {
            await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
            const ret = await this.worker.recognize(bmpBuffer165);
            const txt = ret.data?.text?.trim() || '';
            const ans = this.evaluateExpression(txt);
            if (ans !== null) { calculated = ans; break; }
          }
        }
      }
    } catch (err) {
      console.error('[CaptchaSolver] Error processing image buffer:', err);
      return null;
    }
    return calculated;
  }

  async terminate(): Promise<void> {
    if (this.worker) { await this.worker.terminate(); this.worker = null; this.ready = false; }
  }
}
