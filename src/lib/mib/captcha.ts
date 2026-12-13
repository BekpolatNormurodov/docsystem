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
const B_START = '(?:^|\\s|[^а-яА-Яўқғҳa-zA-Z0-9])';
const B_END = '(?:$|\\s|[^а-яА-Яўқғҳa-zA-Z0-9])';

const ONES: Ones[] = [
  { val: 9, regex: new RegExp(`${B_START}(?:(?:т[ўоoy]|ту|то|[ўоoyг]{1,2})?ққ?[инuй]?з|тўққиз|токкиз|туққиз|тоққиз|ўкқиз|ўўкқиз|гўққи|гўққиз|тукки|туққ|тоққ|тўққ|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm|tyan|tya|tuan)${B_END}`, 'i') },
  { val: 8, regex: new RegExp(`${B_START}(?:[сcёеэўu]?[аоa]?кк?[инuй]?з|соки|сисий|кк?[инuй]з|sakkiz|cakkiz|cakk|cakkm|carkns|carkis|taggns|taggis|takkins|sakkins|cakkns|arru|arrue|carru)${B_END}`, 'i') },
  { val: 7, regex: new RegExp(`${B_START}(?:[еэaаж]?[ет][ттинuй]{2}[инuйс]?|етти|этти|айти|ойти|97т[инuй]?|997|997т[инuй]?|peta|petta|petti|ettu|etti|yetti|ett|eTt|eTT|etta|vuetta|uetta|реленетти|релен|еленетти|rb|pb|r6|tb|ltte|ltti|ltii|ltt|itte|ete|eTE|yete|yiet|yietmd)${B_END}`, 'i') },
  { val: 6, regex: new RegExp(`${B_START}(?:олт[инuй]?|олты|бодти|бодт|оали|оати|одти|olti|ontu|onTn|ofit|ofity|ofitys|sify|ofty|ofti|otli)${B_END}`, 'i') },
  { val: 5, regex: new RegExp(`${B_START}(?:[бкk][еэe]ш|5й|бей|кей|key|bey|hey|беи|бане|в5|бваш|бан|аш|эш|ёш|еш|бенги|бенг|6esh|besh|6ew)${B_END}`, 'i') },
  { val: 4, regex: new RegExp(`${B_START}(?:т[ўоoy]?рт?|турт?|торт?|tyra|вўр|вўрт|нвўр|нвўри|ёрт|ерт|эўрт|еўрт|тут|тути|to.?rt|tort|typt|topt)${B_END}`, 'i') },
  { val: 3, regex: new RegExp(`${B_START}(?:[уў]ч|у4|y4|uy|uch|yч|yu|уз|уср|учч|ye|yg|yc|yq|yr|yha|yga)${B_END}`, 'i') },
  { val: 2, regex: new RegExp(`${B_START}(?:[инuйaаг][аaкkб]{1,2}[кk][инuй]?|[инuйaаг][аaкkб]{2,}[инuй]?|[инuй]?кк[инuй]?|кки|аки|аики|мики|гибки|уикеи|ййкки|[инuй]нн[инuй]к|[инuй]нн[инuй]кс|ўрикки|урикки|вкки|[инuй]ккu|ukk|ikk|mkk)${B_END}`, 'i') },
  { val: 1, regex: new RegExp(`${B_START}(?:б[инuй]?р|[инuй]р|lif|би|bis|bhc|pae|оир|вр|5ир|вup|бuр|бирт|6up|6mp|bir|pup|bup|ghlt|glt|gip|bip|ghp|bhp)${B_END}`, 'i') },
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

    // 3.5. Gorizontal to'lqinli chiziqlarni (Wavy Lines Filter) olib tashlash
    const vHeight = new Uint8Array(width * height);
    for (let x = 0; x < width; x++) {
      let runStart = -1;
      for (let y = 0; y <= height; y++) {
        const dark = y < height && cleanBinary[y * width + x] === 1;
        if (dark && runStart === -1) runStart = y;
        else if (!dark && runStart !== -1) {
          const h = y - runStart;
          for (let ry = runStart; ry < y; ry++) vHeight[ry * width + x] = h;
          runStart = -1;
        }
      }
    }

    const finalBinary = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (cleanBinary[idx] === 1) {
          if (vHeight[idx] <= 2) {
            let leftSpan = 0;
            while (x - leftSpan > 0 && cleanBinary[y * width + (x - leftSpan - 1)] === 1) leftSpan++;
            let rightSpan = 0;
            while (x + rightSpan < width - 1 && cleanBinary[y * width + (x + rightSpan + 1)] === 1) rightSpan++;
            // Minus belgisi '—' qisqa (<= 30 piksel). To'lqinli chiziqlar butun rasm bo'ylab cho'zilgan (> 45 piksel).
            if (leftSpan + rightSpan + 1 > 45) continue;
          }
          finalBinary[idx] = 1;
        }
      }
    }

    // 4. Kattalashtirish (Enlarged BMP Stream)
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
        const isText = finalBinary[y * width + x] === 1;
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

export function cropBmpHalf(bmp: Buffer, part: 'top' | 'bottom'): Buffer {
  try {
    if (!bmp || bmp.length < 54 || bmp[0] !== 0x42 || bmp[1] !== 0x4D) return bmp;
    const width = bmp.readUInt32LE(18);
    const height = Math.abs(bmp.readInt32LE(22));
    const rowSize = Math.floor((width * 3 + 3) / 4) * 4;
    const pixelOffset = bmp.readUInt32LE(10);

    const halfH = Math.floor(height / 2);
    const outRowSize = Math.floor((width * 3 + 3) / 4) * 4;
    const outPixelArraySize = outRowSize * halfH;
    const outFileSize = 54 + outPixelArraySize;

    const out = Buffer.alloc(outFileSize);
    out.write('BM', 0);
    out.writeUInt32LE(outFileSize, 2);
    out.writeUInt32LE(54, 10);
    out.writeUInt32LE(40, 14);
    out.writeInt32LE(width, 18);
    out.writeInt32LE(-halfH, 22);
    out.writeUInt16LE(1, 26);
    out.writeUInt16LE(24, 28);
    out.writeUInt32LE(outPixelArraySize, 34);

    const yStart = part === 'top' ? 0 : halfH;
    for (let i = 0; i < halfH; i++) {
      const srcY = yStart + i;
      const srcRow = pixelOffset + srcY * rowSize;
      const dstRow = 54 + i * outRowSize;
      bmp.copy(out, dstRow, srcRow, srcRow + width * 3);
    }
    return out;
  } catch {
    return bmp;
  }
}

export class CaptchaSolver {
  private worker: Worker | null = null;
  private ready = false;

  async init(): Promise<void> {
    if (this.ready && this.worker) return;
    const langPath = LANG_PATH;
    const lang = ['uzb_cyrl', 'rus', 'eng'];

    this.worker = await createWorker(lang, 1, { langPath, gzip: false, cachePath: os.tmpdir() } as never);
    this.ready = true;
  }

  parseSingleNumber(token: string | null): number | null {
    if (!token) return null;
    token = token.trim();
    if (/^\d+$/.test(token)) return parseInt(token, 10);
    if (/^(?:vuetta|vuette|vuetti|uetta)$/i.test(token)) return 17;
    if (/^(?:vuech|vue4|yuech)$/i.test(token)) return 13;
    if (/^(?:vuebir|yubir|yrpup|vupup|ўнббир|ўнбир|онбир|унбир)$/i.test(token)) return 11;
    if (/(?:^|\b)(?:нол|нул|nol|zero|нопь)(?:$|\b)/i.test(token)) return 0;
    if (/(?:юз|йуз|yuz)/i.test(token)) return 100;
    if (/(?:тўқсон|токсон|туқсон|toqson|tokson|toqsan)/i.test(token)) return 90;
    if (/(?:саксон|саксан|sakson|saksan)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish|yettmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik|elik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk|kyrk)/i.test(token)) return 40;
    if (/(?:ўтт[инu]з|отт[инu]з|утт[инu]з|утка|уту|ottiz|o.?ttiz|ytt|uttiz)/i.test(token)) return 30;
    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90 + one.val;
        if (/(?:саксон|саксан|sakson)/i.test(token)) return 80 + one.val;
        if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70 + one.val;
        if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60 + one.val;
        if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50 + one.val;
        if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40 + one.val;
        if (/(?:ў[ттл]{1,2}[инuй]?з|отт[инuй]?з|утт[инuй]?з|утка|уту|ottiz)/i.test(token)) return 30 + one.val;
        if (/(?:[aа]{1,2}r[nм][eе]|[йнрў][инuйaа][гвн][инuй]?[рмё][мае]|й[инuй]г[инuй]рма|йиларма|р[инuй]г[инuй]рма|[инuй]нг[инuй]рма|й[инuй]г[инuй]р|р[инuй]г[инuй]р|й[инuй]ғир|й[инuй]р[инuй]рма|р[инuй]р[инuй]рма|[инuй][инuй]рма|yigirma|yugurma)/i.test(token)) return 20 + one.val;
        if (/(?:ўн|он|ун|унге|ўнге|on|yn|yн|ўне|ўнеб|ўнеби|ўнга|онга)/i.test(token)) return 10 + one.val;
        return one.val;
      }
    }
    if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90;
    if (/(?:саксон|саксан|sakson)/i.test(token)) return 80;
    if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70;
    if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60;
    if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50;
    if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40;
    if (/(?:ў[ттл]{1,2}[инuй]?з|отт[инuй]?з|утт[инuй]?з|утка|уту|ottiz)/i.test(token)) return 30;
    if (/(?:[aа]{1,2}r[nм][eе]|[йнрў][инuйaа][гвн][инuй]?[рмё][мае]|й[инuй]г[инuй]рма|йиларма|р[инuй]г[инuй]рма|[инuй]нг[инuй]рма|й[инuй]г[инuй]р|р[инuй]г[инuй]р|й[инuй]ғир|й[инuй]р[инuй]рма|р[инuй]р[инuй]рма|[инuй][инuй]рма|yigirma|yugurma)/i.test(token)) return 20;
    if (/(?:ўн|он|ун|on|yn|yн|ўне|ўнеб|ўнга|онга)/i.test(token)) return 10;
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

    // OCR buzilishlari (Lr=, ———, 1 - й 1, chetdagi keraksiz chiziqlar) ni tozalash
    clean = clean.replace(/[-+*—–\s]6\s*ёш/gi, ' беш').replace(/[-+*—–\s]6\s*еш/gi, ' беш')
      .replace(/иги\s*иа/gi, 'йигирма').replace(/играет\b/gi, 'йигирма')
      .replace(/\blr\b/gi, '').replace(/—{2,}/g, '-').replace(/\b[1i!l]\s*[-—]\s*[йy]\s*[1i!l]\b/gi, '').trim();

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
      if (/(?:ўттиз|оттиз|уттиз|утка|уту|ottiz)/i.test(t)) return 30;
      if (/(?:[aа]{1,2}r[nмbб][eеаa]|[йнрўия][инuйaае][гвнлр]?[инuй]?[рмё][мае][а-яА-Яa-zA-Z]{0,2}|йигирма|йиларма|иеирма|й?[инuй]г[инuй]р|гир|йиғир|йирирма|иирма|yigirma|yugurma)/i.test(t)) return 20;
      return 10;
    };

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      // Operator so'zlarini o'tkazib yuboramiz
      if (/^(?:ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus|кўпайт[инu]р[инu]ш|kupaytirish)$/i.test(token)) {
        continue;
      }

      const isTens = new RegExp(`${B_START}(?:[aа]{1,2}r[nмbб][eеаa]|[йнрўия][инuйaае][гвнлр]?[инuй]?[рмё][мае][а-яА-Яa-zA-Z]{0,2}|ўн|он|ун|on|yn|yн|ўне|ўнеб|ўнга|онга|й?[инuй]г[инuй]рма|йиларма|иеирма|р[инuй]г[инuй]рма|[инuй]нг[инuй]рма|й?[инuй]г[инuй]р|гир|р[инuй]г[инuй]р|й[инuй]ғир|й[инuй]р[инuй]рма|[инuй][инuй]рма|yigirma|yugurma|ў[ттл]{1,2}[инuй]?з|отт[инuй]з|утт[инuй]з|утка|ottiz|қирқ|к[инuй]рқ|кырк|qirq|kirk|елл[инuй]к|элл[инuй]к|эл[инuй]к|ел[инuй]к|ellik|олтм[инuй]ш|олтмыш|алтм[инuй]ш|oltmish|етм[инuй]ш|етмыш|этм[инuй]ш|yetmish|саксон|саксан|sakson|тўқсон|токсон|туқсон|toqson)${B_END}`, 'i').test(token);
      const tensVal = getTensValue(token);

      if (isTens) {
        // Tokenning o'zi allaqachon birikkan son bo'lsa (masalan "ўнбеш" yoki "қирқбеш")
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal % 10 !== 0) {
          parsedNumbers.push(selfVal);
          continue;
        }

        // Keyingi token 1..9 oralig'idagi birlik bo'lsa (masalan "қирқ" + "беш" = 45)
        // Faqat o'rtada matematik operator (-, +, *, айириш, қўшиш) bo'lmagandagina birlashtiramiz!
        if (i + 1 < tokens.length) {
          const nextToken = tokens[i + 1];
          const nextVal = this.parseSingleNumber(nextToken);
          const pos1 = clean.indexOf(token);
          const pos2 = clean.indexOf(nextToken, pos1 + token.length);
          const textBetween = pos1 !== -1 && pos2 !== -1 ? clean.slice(pos1 + token.length, pos2) : '';
          const hasOpBetween = /[-+*—–]|ай[инu]р|қўш|кўп/i.test(textBetween);

          if (!hasOpBetween && nextVal !== null && nextVal >= 1 && nextVal <= 9) {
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

    // MIB captchalari har doim kamida bitta o'zbek so'zi ("йигирма", "ўн", "айириш", "беш" va h.k.) qatnashgan matematik amal bo'ladi.
    // Shovqindan tasodifiy raqamlar (masalan "7" va "5" yoki "2" va "12") noto'g'ri o'qilib MIBga yuborilmasligi uchun,
    // matnda kamida bitta o'zbekcha matematik so'z bo'lishi qat'iyan shart!
    const hasWordOrOp = /(?:нол|бир|икки|уч|тўрт|турт|беш|олти|етти|саккиз|тўққиз|туккиз|ўн|он|ун|on|yn|yн|ўне|йигирма|йиларма|иеирма|йигир|ўттиз|оттиз|қирқ|кирк|еллик|эллик|олтмиш|етмиш|саксон|тўқсон|токсон|айир|қўш|кўп|minus|plus)/i.test(text);
    if (!hasWordOrOp) return null;

    const isValidMathResult = (v: number) => !isNaN(v) && v >= 1 && v <= 39;

    // 1. Agar 3 ta son topilgan bo'lsa:
    // A) tens + ones + operand (masalan: [10, 5, 1] -> (10+5) - 1 = 14)
    if (parsedNumbers.length === 3 && parsedNumbers[0]! % 10 === 0 && parsedNumbers[1]! >= 1 && parsedNumbers[1]! <= 9) {
      const n1 = parsedNumbers[0]! + parsedNumbers[1]!;
      const n2 = parsedNumbers[2]!;
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }
    // B) noise + tens + operand (masalan: [1, 20, 8] -> 20 - 8 = 12 yoki [2, 10, 8] -> 10 - 8 = 2 yoki [2, 19, 8] -> 19 - 8 = 11)
    if (parsedNumbers.length === 3 && parsedNumbers[0]! <= 9 && parsedNumbers[1]! >= 10) {
      const n1 = parsedNumbers[1]!;
      const n2 = parsedNumbers[2]!;
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }
    // C) operand + tens + ones (masalan: [1, 20, 5] -> (20+5) - 1 = 24)
    if (parsedNumbers.length === 3 && parsedNumbers[1]! % 10 === 0 && parsedNumbers[2]! >= 1 && parsedNumbers[2]! <= 9) {
      const n1 = parsedNumbers[1]! + parsedNumbers[2]!;
      const n2 = parsedNumbers[0]!;
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }

    if (parsedNumbers.length >= 2) {
      const n1 = parsedNumbers[0]!;
      const n2 = parsedNumbers[1]!;
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }

    return null;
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
      // 100px balandlikdagi captchalar har doim 2 qatordan iborat bo'ladi (yuqori qator 1-son, pastki qator 2-son).
      // Ularni butun rasm qilib o'qiganda tesseract shovqindan noto'g'ri soxta raqamlar chiqarib olmasligi uchun,
      // avval 2 qatorga ajratib (2-Line Vertical Split) o'qiladi:
      let is100px = false;
      if (isPng && imageBuffer.length >= 24) {
        const h = imageBuffer.readUInt32BE(20);
        if (h >= 90) is100px = true;
      }

      if (is100px) {
        try {
          for (const [leftX, widthW] of [[30, 280], [10, 310], [0, 330]] as const) {
            for (const [topH, botY] of [[50, 48], [48, 46], [52, 50]] as const) {
              for (const psm of ['8', '13', '6']) {
                await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
                const rT = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                const rB = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: botY, width: widthW, height: 100 - botY } });
                const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                const combined = `${tT} - ${tB}`.trim();
                const ans = this.evaluateExpression(combined);
                if (ans !== null) { calculated = ans; break; }
              }
              if (calculated !== null) break;
            }
            if (calculated !== null) break;
          }
        } catch { /* ignore */ }
      }

      // Pass 1: Original RAW image buffer (Yangi ingichka shriftli MIB captchalari uchun 100% eng yuqori aniqlik)
      // PSM 8 va 13 bir qatorli captchalarda shovqinsiz eng aniq matnni beradi
      if (calculated === null) {
        for (const psm of ['8', '13', '7', '6', '11']) {
          await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
          const ret = await this.worker.recognize(imageBuffer);
          const txt = ret.data?.text?.trim() || '';
          if (process.env.DEBUG_CAPTCHA === 'true') {
            console.log(`[captcha debug] Pass 1 (raw, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
          }
          const ans = this.evaluateExpression(txt);
          if (ans !== null) { calculated = ans; break; }
        }
      }

      // Pass 2: Fallback — Preprocessed Binarized 3x BMP (Threshold 175)
      if (calculated === null) {
        const bmpBuffer175 = preprocessMibCaptchaToBmp(imageBuffer, 175, 3);
        if (bmpBuffer175 && bmpBuffer175 !== imageBuffer) {
          for (const psm of ['6', '11', '8', '7']) {
            await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
            const ret = await this.worker.recognize(bmpBuffer175);
            const txt = ret.data?.text?.trim() || '';
            if (process.env.DEBUG_CAPTCHA === 'true') {
              console.log(`[captcha debug] Pass 2 (thresh 175, scale 3, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
            }
            const ans = this.evaluateExpression(txt);
            if (ans !== null) { calculated = ans; break; }
          }
        }
      }

      // Pass 2.5: Ikki qatorli (2-Line Vertical Split) captchalar uchun yuqori va pastki qatorlarni alohida o'qish
      if (calculated === null) {
        // A) Native raw crop (eng yuqori aniqlik)
        try {
          for (const [topH, botY] of [[50, 48], [48, 46], [52, 50]] as const) {
            for (const psm of ['6', '8', '13']) {
              await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
              const rT = await this.worker.recognize(imageBuffer, { rectangle: { left: 0, top: 0, width: 330, height: topH } });
              const rB = await this.worker.recognize(imageBuffer, { rectangle: { left: 0, top: botY, width: 330, height: 100 - botY } });
              const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
              const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
              const combined = `${tT} - ${tB}`.trim();
              const ans = this.evaluateExpression(combined);
              if (ans !== null) { calculated = ans; break; }
            }
            if (calculated !== null) break;
          }
        } catch { /* ignore */ }

        // B) BMP crop fallback
        if (calculated === null) {
          const bmp175 = preprocessMibCaptchaToBmp(imageBuffer, 175, 3);
          if (bmp175 && bmp175 !== imageBuffer) {
            const topCrop = cropBmpHalf(bmp175, 'top');
            const botCrop = cropBmpHalf(bmp175, 'bottom');
            for (const psm of ['8', '13', '7', '6']) {
              await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
              const rTop = await this.worker.recognize(topCrop);
              const rBot = await this.worker.recognize(botCrop);
              const tTop = rTop.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
              const tBot = rBot.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
              const combined = `${tTop} - ${tBot}`.trim();
              const ans = this.evaluateExpression(combined);
              if (ans !== null) { calculated = ans; break; }
            }
          }
        }
      }

      // Pass 3: Fallback — Preprocessed Binarized 3x BMP (Threshold 150/140/160 - Ingichka/xira shriftlar uchun)
      if (calculated === null) {
        for (const t of [150, 160, 140]) {
          const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, t, 3);
          if (bmpBuf && bmpBuf !== imageBuffer) {
            for (const psm of ['6', '8', '13', '11']) {
              await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
              const ret = await this.worker.recognize(bmpBuf);
              const txt = ret.data?.text?.trim() || '';
              const ans = this.evaluateExpression(txt);
              if (ans !== null) { calculated = ans; break; }
            }
            if (calculated !== null) break;
          }
        }
      }

      // Pass 3.6: Fallback — Preprocessed 4x Scale BMP (Threshold 120/130 - Juda ingichka yoki o'ta xira rasmlar uchun)
      if (calculated === null) {
        for (const [s, t, psm] of [[4, 120, '6'], [4, 130, '11'], [2, 130, '6'], [4, 150, '6']] as const) {
          const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, t, s);
          if (bmpBuf && bmpBuf !== imageBuffer) {
            await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
            const ret = await this.worker.recognize(bmpBuf);
            const txt = ret.data?.text?.trim() || '';
            const ans = this.evaluateExpression(txt);
            if (ans !== null) { calculated = ans; break; }
          }
        }
      }

      // Pass 4: Original raw image buffer (Fallback)
      if (calculated === null) {
        for (const psm of ['8', '7', '13', '6', '11']) {
          await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
          const ret = await this.worker.recognize(imageBuffer);
          const txt = ret.data?.text?.trim() || '';
          if (process.env.DEBUG_CAPTCHA === 'true') {
            console.log(`[captcha debug] Pass 4 (raw, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
          }
          const ans = this.evaluateExpression(txt);
          if (ans !== null) { calculated = ans; break; }
        }
      }

      // Pass 5: 3-Segment Horizontal Recognition for challenging 60px single-line captchas
      if (calculated === null && isPng) {
        try {
          for (const w1 of [90, 85, 100]) {
            for (const p of ['8', '13', '6']) {
              await this.worker.setParameters({ tessedit_pageseg_mode: p as never });
              const seg1 = await this.worker.recognize(imageBuffer, { rectangle: { left: 0, top: 0, width: w1, height: 60 } });
              const seg2 = await this.worker.recognize(imageBuffer, { rectangle: { left: 60, top: 0, width: 130, height: 60 } });
              const seg3 = await this.worker.recognize(imageBuffer, { rectangle: { left: 160, top: 0, width: 170, height: 60 } });
              const combined = `${seg1.data?.text?.trim() || ''} ${seg2.data?.text?.trim() || ''} - ${seg3.data?.text?.trim() || ''}`.replace(/\n+/g, ' ').trim();
              const ans = this.evaluateExpression(combined);
              if (ans !== null) { calculated = ans; break; }
            }
            if (calculated !== null) break;
          }
        } catch { /* ignore */ }
      }

      // Pass 6: Multi-Box Line Recognition for complex 100px two-line captchas
      if (calculated === null && isPng) {
        try {
          for (const p of ['8', '13']) {
            await this.worker.setParameters({ tessedit_pageseg_mode: p as never });
            const w1 = (await this.worker.recognize(imageBuffer, { rectangle: { left: 0, top: 0, width: 130, height: 48 } })).data?.text?.trim() || '';
            const w2 = (await this.worker.recognize(imageBuffer, { rectangle: { left: 110, top: 0, width: 130, height: 48 } })).data?.text?.trim() || '';
            const w3 = (await this.worker.recognize(imageBuffer, { rectangle: { left: 210, top: 0, width: 120, height: 48 } })).data?.text?.trim() || '';
            const w4 = (await this.worker.recognize(imageBuffer, { rectangle: { left: 0, top: 48, width: 160, height: 50 } })).data?.text?.trim() || '';
            const w5 = (await this.worker.recognize(imageBuffer, { rectangle: { left: 140, top: 48, width: 190, height: 50 } })).data?.text?.trim() || '';
            const combined = `${w1} ${w2} ${w3} - ${w4} ${w5}`.replace(/\n+/g, ' ').trim();
            const ans = this.evaluateExpression(combined);
            if (ans !== null) { calculated = ans; break; }
          }
        } catch { /* ignore */ }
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
