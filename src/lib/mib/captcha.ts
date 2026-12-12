// MIB (mib.uz) captcha solver — Uzbek worded / numeric math expressions (0..30), solved locally by
// tesseract.js OCR across multiple PSM modes. Ported from tests/src/captcha_solver.js; disk audit
// logging dropped (a long-running worker keeps one shared tesseract worker in memory).
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createWorker, type Worker } from 'tesseract.js';

// Load the OCR language model from a BUNDLED file (tessdata/eng.traineddata), NOT the CDN — the prod
// server can reach mib.uz but its egress may block jsdelivr/unpkg, which would hang createWorker
// forever. gzip:false because the shipped file is uncompressed; cachePath must be writable.
const LANG_PATH = process.env.MIB_TESSDATA_PATH || path.join(process.cwd(), 'tessdata');

interface Ones { val: number; regex: RegExp }
const ONES: Ones[] = [
  { val: 9, regex: /(?:т[ўоo]?[қкk]+|ўшўқ|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm|tykkm3)/i },
  { val: 8, regex: /(?:сак|саккиз|sakkiz|cak|cakk|cakkm|cakkus|cakkms)/i },
  { val: 7, regex: /(?:[еэaа]тти|[еэaа]ти|аттис|зсатти|еттис|гетти|ettu|etti|yetti|ett|eTt|eTT|eTTu|eTTH|eTTm)/i },
  { val: 6, regex: /(?:олти|олты|бодти|бодт|o[jln1]+i?t[a-z0-9]*|olti|ont[a-z0-9]*|oat[a-z0-9]*|ojit[a-z0-9]*|oitu|ontu|onTn|onTM)/i },
  { val: 5, regex: /(?:беш|бэш|бваш|бенги|бенг|6e[lwus]+|be[lwus]+|besh|gew[s]*|6ew|6elu)/i },
  { val: 4, regex: /(?:т[ўоo]рт|тур|тўр|t[yuoó]+[rp]+|to.?rt|tort|typt|topt|typT)/i },
  { val: 3, regex: /(?:уч|уч|y4|uy|uch|yч|yu|y4y)/i },
  { val: 2, regex: /(?:икки|ики|мики|ўрикки|ўрик|урик|урикки|кабай|ukk|ikk|mkk|vkkm|vkk|mkkn|ukkn)/i },
  { val: 1, regex: /(?:бир|оир|вир|вup|6up|6mp|bir)/i },
];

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
    if (/(?:нол|нул|nol|zero)/i.test(token)) return 0;
    if (/(?:ўттиз|оттиз|ottiz|o.?ttiz|ytt)/i.test(token)) return 30;
    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:йигирма|йигир|йиғир|йирирма|йирир|иирма|иирм|кабай|yigirma|yugurma|yigir|yug)/i.test(token)) return 20 + one.val;
        if (/(?:ўн|он|ун|унге|ўнге|on|yn|yh|yн|vh|ўне|ўнеб|ўнеби)/i.test(token)) return 10 + one.val;
        return one.val;
      }
    }
    if (/(?:йигирма|йигир|йиғир|йирирма|йирир|иирма|иирм|кабай|yigirma|yugurma|yigir|yug)/i.test(token)) return 20;
    if (/(?:ўн|он|ун|on|yn|yh|yн|vh|ўне|ўнеб)/i.test(token)) return 10;
    const d = token.match(/\d+/);
    if (d) return parseInt(d[0], 10);
    return null;
  }

  evaluateExpression(text: string): string | null {
    if (!text) return null;

    const hasMinus = /-|—|–|айириш|ayirish|олиш|olish|минус|minus/i.test(text);
    const hasMultiply = /\*|x|х|кўпайтириш|kupaytirish/i.test(text);
    const hasPlus = /\+|қўшиш|qoshish|qushish|плюс|plus/i.test(text);

    const op = hasMinus ? '-' : (hasMultiply ? '*' : '+');

    let clean = text.replace(/[€]/g, 'e').replace(/[£]/g, 'e').replace(/[@]/g, 'a').toLowerCase()
      .replace(/[|="?~`_\r\n]/g, ' ').trim();

    // Standalone raqamlar bo'lsa (masalan: "15 - 7" yoki "15 7")
    const rawDigits = clean.match(/\b\d+\b/g);
    if (rawDigits && rawDigits.length >= 2) {
      const n1 = parseInt(rawDigits[0], 10);
      const n2 = parseInt(rawDigits[1], 10);
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (!isNaN(resVal) && resVal >= 0 && resVal <= 60) {
        return String(resVal);
      }
    }

    // Operator belgilarini bo'sh joyga almashtirib tokenlarga ajratamiz
    const cleanTokensText = clean.replace(/[-+*—–]/g, ' ');
    const tokens = cleanTokensText.split(/\s+/).filter(Boolean);
    const parsedNumbers: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      // Operator so'zlarini o'tkazib yuboramiz
      if (/^(?:айириш|ayirish|олиш|olish|минус|minus|қўшиш|qoshish|qushish|плюс|plus|кўпайтириш|kupaytirish)$/i.test(token)) {
        continue;
      }

      const isTens = /(?:^|\b)(?:ўн|он|ун|on|yn|yh|yн|vh|ўне|ўнеб|йигирма|йигир|йиғир|йирирма|иирма|yigirma|yugurma)(?:$|\b)/i.test(token);
      const tensVal = /(?:йигирма|йигир|йиғир|йирирма|иирма|yigirma|yugurma)/i.test(token) ? 20 : 10;

      if (isTens) {
        // Tokenning o'zi allaqachon birikkan son bo'lsa (masalan "ўнбеш")
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal !== 10 && selfVal !== 20) {
          parsedNumbers.push(selfVal);
          continue;
        }

        // Keyingi token 1..9 oralig'idagi birlik bo'lsa (masalan "ўн" + "беш" = 15)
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

    const isValidMathResult = (v: number) => !isNaN(v) && v >= 0 && v <= 60;

    if (parsedNumbers.length >= 2) {
      const n1 = parsedNumbers[0];
      const n2 = parsedNumbers[1];
      const resVal = op === '+' ? (n1 + n2) : (op === '-' ? Math.abs(n1 - n2) : (n1 * n2));
      if (isValidMathResult(resVal)) return String(resVal);
    }

    if (parsedNumbers.length === 1 && isValidMathResult(parsedNumbers[0])) {
      return String(parsedNumbers[0]);
    }

    return null;
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    if (!this.ready) await this.init();
    if (!this.worker || !imageBuffer || imageBuffer.length === 0) return null;
    let calculated: string | null = null;
    try {
      for (const psm of ['7', '8', '6', '13', '11']) {
        await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
        const ret = await this.worker.recognize(imageBuffer);
        const txt = ret.data?.text?.trim() || '';
        const ans = this.evaluateExpression(txt);
        if (ans !== null) { calculated = ans; break; }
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
