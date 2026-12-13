import { createWorker, Worker } from 'tesseract.js';
import path from 'path';
import os from 'os';

const LANG_PATH = path.join(process.cwd(), 'data');

const B_START = '(?:^|[^а-яА-Яa-zA-Z0-9])';
const B_END = '(?=[^а-яА-Яa-zA-Z0-9]|$)';

interface Ones {
  val: number;
  regex: RegExp;
}

const ONES: Ones[] = [
  // 9: тўққиз, тўккиз, туққиз, туккиз, тоққиз, токкиз, ўққиз, ўккиз, уккиз, ўкқиз, ғўкбкиз, ғўккиз
  { val: 9, regex: new RegExp(`${B_START}(?:т[ўоoy]?[қк]{1,2}[инuй]?з|ту[қк]{1,2}[инuй]?з|то[қк]{1,2}[инuй]?з|[ўу][қк]{1,2}[инuй]?з|—?ғўк[бк]?киз|ўк[бк]?киз|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm)${B_END}`, 'i') },
  // 8: саккиз, сакиз, соккиз, сокиз, саккыз, сзкиз
  { val: 8, regex: new RegExp(`${B_START}(?:[сcёеэўu]?[аоa]?[кk]{1,2}[инuй]?з|сакиз|соккиз|сокиз|sakkiz|cakkiz)${B_END}`, 'i') },
  // 7: етти, этти, ети, эти, етту, yetti
  { val: 7, regex: new RegExp(`${B_START}(?:[еэaаж]?[ет][ттинuй]{1,2}[инuйс]?|етти|этти|ети|эти|yetmish|yetti|etti|etta|peta|petta)${B_END}`, 'i') },
  // 6: олти, олты, оати, оали, бодти, одти, olti
  { val: 6, regex: new RegExp(`${B_START}(?:олт[инuй]?|олты|бодти|бодт|оали|оати|одти|olti|ofty|ofti)${B_END}`, 'i') },
  // 5: беш, 6еш, бей, кей, беи, баш, 6аш, еш, 699
  { val: 5, regex: new RegExp(`${B_START}(?:[бкk6][еэeаa][шйy]|беи|бей|кей|баш|6аш|еш|besh|6esh|699|699a|69a|69)${B_END}`, 'i') },
  // 4: тўрт, турт, торт, тут, тўр, тур, тўрта, турта, турк
  { val: 4, regex: new RegExp(`${B_START}(?:т[ўоoy]?[рp]?т[аa]?|турт[аa]?|торт[аa]?|тут|тўр|тур|турк|to.?rt|tort|typt|topt|эўрт|еўрт|эр)${B_END}`, 'i') },
  // 3: уч, у4, ул, уш, yч, uch, yu, y4, уз, ус, уг, tyes, yas
  { val: 3, regex: new RegExp(`${B_START}(?:[уўy][ч4лшзсг]|uch|yu|uy|tyes|yas)${B_END}`, 'i') },
  // 2: икки, ики, иши, иш, икк, икс, ikki
  { val: 2, regex: new RegExp(`${B_START}(?:[инuйaа][кkш]{1,2}[инuй]?|иши|иш|ikki|iki|ikk)${B_END}`, 'i') },
  // 1: бир, бири, бирга, бирта, бирт, би, бр, bup, pup, bir, biri, син, сир
  { val: 1, regex: new RegExp(`${B_START}(?:б[инuй]?р[инuйаa]?|бирта|бирт|би|бр|bup|pup|bir|biri|син|сир|бuр|бup)${B_END}`, 'i') },
];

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
    if (/^\d+$/.test(token)) {
      const v = parseInt(token, 10);
      if (v >= 0 && v <= 39) return v;
    }
    const tLower = token.toLowerCase();
    if (/^(?:699|699a|69a|69)$/i.test(tLower)) return 5;
    if (/^(?:—?ғўкбкиз|ғўккиз|ўкбкиз|ўккиз)$/i.test(tLower)) return 9;
    if (/^(?:уни|ўни)$/i.test(tLower)) return 11;
    if (/^(?:йирир|йирирм|дигиома|шиғиома|пая|fea)$/i.test(tLower)) return 20;

    if (/^(?:vuetta|vuette|vuetti|uetta)$/i.test(token)) return 17;
    if (/^(?:vuech|vue4|yuech)$/i.test(token)) return 13;
    if (/^(?:vuebir|yubir|yrpup|vupup|ўнббир|ўнбир|онбир|унбир|уни|ўни)$/i.test(token)) return 11;
    if (/(?:^|\b)(?:нол|нул|nol|zero|нопь)(?:$|\b)/i.test(token)) return 0;

    // Direct check for standalone 20 or 10 before ONES loop
    if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир)/i.test(token) && !/(?:бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|етти|саккиз|тўққиз)/i.test(token)) return 20;
    if (/(?:ўн|он|ун|уни|ўни|энг|on|yn|yн)/i.test(token) && !/(?:бир|икки|уч|тўрт|турт|торт|тут|турк|беш|олти|етти|саккиз|тўққиз)/i.test(token)) return 10;

    for (const one of ONES) {
      if (one.regex.test(token)) {
        if (/(?:тўқсон|токсон|туқсон|toqson|tokson)/i.test(token)) return 90 + one.val;
        if (/(?:саксон|саксан|sakson)/i.test(token)) return 80 + one.val;
        if (/(?:етм[инu]ш|етмыш|этм[инu]ш|yetmish)/i.test(token)) return 70 + one.val;
        if (/(?:олтм[инu]ш|олтмыш|алтм[инu]ш|oltmish)/i.test(token)) return 60 + one.val;
        if (/(?:елл[инu]к|элл[инu]к|эл[инu]к|ел[инu]к|ellik)/i.test(token)) return 50 + one.val;
        if (/(?:қирқ|к[инu]рқ|кырк|qirq|kirk)/i.test(token)) return 40 + one.val;
        if (/(?:ў[ттл]{1,2}[инuй]?з|отт[инuй]?з|утт[инuй]?з|утка|уту|ottiz)/i.test(token)) return 30 + one.val;
        if (/(?:[aа]{1,2}r[nм][eе]|[йнрў][инuйaа][гвн][инuй]?[рмё][мае]|й[инuй]г[инuй]рма|йиларма|иеирма|иигирма|йигир|р[инuй]г[инuй]рма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир)/i.test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token)) return 20 + one.val;
        if (/(?:ўн|он|ун|унге|ўнге|уни|ўни|энг|on|yn|yн)/i.test(token) && !/(?:бир|икки|уч|тўрт|турт|беш|олти|етти|саккиз|тўққиз)/i.test(token)) return 10 + one.val;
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
    if (/(?:[aа]{1,2}r[nм][eе]|[йнрў][инuйaа][гвн][инuй]?[рмё][мае]|й[инuй]г[инuй]рма|йиларма|иеирма|иигирма|йигир|р[инuй]г[инuй]рма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир)/i.test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token)) return 20;
    if (/(?:ўн|он|ун|уни|ўни|энг|on|yn|yн)/i.test(token) && !/(?:бир|икки|уч|тўрт|турт|беш|олти|етти|саккиз|тўққиз)/i.test(token)) return 10;
    return null;
  }

  evaluateExpression(text: string, is100px = false): string | null {
    if (!text) return null;

    let cleanText = text.replace(/((?:ўн|он|ун|йигирма|ўттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон))\s*[-—–]\s*((?:бир|икки|уч|тўрт|беш|олти|етти|саккиз|тўққиз|иши|ул))/gi, '$1 $2');
    const hasExplicitPlus = /\+|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus|[сc]$/i.test(cleanText);
    const hasExplicitMinus = /(?:\s[-—–]\s|ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus)/i.test(cleanText);

    let clean = cleanText.replace(/[€£]/g, 'e').replace(/[@]/g, 'a').toLowerCase()
      .replace(/[|="?~`_\r\n]/g, ' ').trim();

    clean = clean.replace(/[-+*—–\s]6\s*ёш/gi, ' беш').replace(/[-+*—–\s]6\s*еш/gi, ' беш')
      .replace(/иги\s*иа/gi, 'йигирма').replace(/играет\b/gi, 'йигирма')
      .replace(/\blr\b/gi, '').trim();

    const cleanTokensText = clean.replace(/[-+*—–]/g, ' ');
    const tokens = cleanTokensText.split(/\s+/).filter(Boolean);
    const parsedNumbers: number[] = [];

    const getTensValue = (t: string): number => {
      if (/(?:тўқсон|токсон|туқсон)/i.test(t)) return 90;
      if (/(?:саксон|саксан)/i.test(t)) return 80;
      if (/(?:етмиш|yetmish)/i.test(t)) return 70;
      if (/(?:олтмиш|oltmish)/i.test(t)) return 60;
      if (/(?:еллик|эллик|ellik)/i.test(t)) return 50;
      if (/(?:қирқ|кирк)/i.test(t)) return 40;
      if (/(?:ўттиз|оттиз)/i.test(t)) return 30;
      if (/(?:йигирма|йигир|иеирма|иигирма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир)/i.test(t)) return 20;
      return 10;
    };

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (/^(?:ай[инu]р[инu]ш|ayirish|ол[инu]ш|olish|м[инu]нус|minus|қўш[инu]ш|qoshish|qushish|пл[юu]с|plus)$/i.test(token)) continue;

      const isTens = new RegExp(`${B_START}(?:ўн|он|ун|уни|ўни|энг|on|yn|yн|йигирма|й?[инuй]г[инuй]рма|йигир|иеирма|иигирма|yigirma|играет|пая|fea|дигиома|шиғиома|йирир|ўттиз|оттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон)${B_END}`, 'i').test(token) && !/(?:тўрт|турт|торт|тут|турк)/i.test(token);
      const tensVal = getTensValue(token);

      if (isTens) {
        const selfVal = this.parseSingleNumber(token);
        if (selfVal !== null && selfVal % 10 !== 0) {
          parsedNumbers.push(selfVal);
          continue;
        }
        if (i + 1 < tokens.length) {
          const nextToken = tokens[i + 1];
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

    const hasWordOrOp = /(?:нол|бир|икки|уч|тўрт|турт|беш|олти|етти|саккиз|тўққиз|туккиз|ўн|он|ун|йигирма|йигир|ўттиз|қирқ|еллик|олтмиш|етмиш|саксон|тўқсон|айир|қўш|minus|plus)/i.test(cleanText);
    if (!hasWordOrOp) return null;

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

    if (n1 === null || n2 === null) return null;

    let op = '+';
    if (hasExplicitPlus) {
      op = '+';
    } else if (hasExplicitMinus && n1 > n2) {
      op = '-';
    } else {
      op = is100px ? '-' : '+';
    }

    const resVal = op === '+' ? (n1 + n2) : Math.abs(n1 - n2);
    if (isValidMathResult(resVal)) return String(resVal);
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
      let is100px = false;
      if (isPng && imageBuffer.length >= 24) {
        const h = imageBuffer.readUInt32BE(20);
        if (h >= 90) is100px = true;
      }

      // 1-bosqich: 2 qatorli (100px) captchalarni to'g'ridan-to'g'ri RAW rasmdan top 52/bot 45 formatida o'qish
      if (is100px) {
        try {
          for (const [leftX, widthW] of [[10, 310], [0, 330], [20, 290]] as const) {
            for (const [topH, botY] of [[52, 45], [48, 48], [50, 46]] as const) {
              for (const psm of ['8', '13', '7', '6']) {
                await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
                const rT = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                const rB = await this.worker.recognize(imageBuffer, { rectangle: { left: leftX, top: botY, width: widthW, height: 100 - botY } });
                const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';

                const hasPlus = /\+|қўш|qosh/i.test(tT) || /\+|қўш|qosh/i.test(tB) || /[сc]$/i.test(tT);
                const opSign = hasPlus ? '+' : '-';
                const combined = `${tT} ${opSign} ${tB}`.trim();
                const ans = this.evaluateExpression(combined, true);
                if (ans !== null) { calculated = ans; break; }
              }
              if (calculated !== null) break;
            }
            if (calculated !== null) break;
          }
        } catch { /* ignore */ }
      }

      // 2-bosqich: RAW image buffer bo'yicha har xil PSM rejimlarida o'qish
      if (calculated === null) {
        for (const psm of ['7', '8', '13', '6', '11']) {
          await this.worker.setParameters({ tessedit_pageseg_mode: psm as never });
          const ret = await this.worker.recognize(imageBuffer);
          const txt = ret.data?.text?.trim() || '';
          if (process.env.DEBUG_CAPTCHA === 'true') {
            console.log(`[captcha debug] Pass 1 (raw, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
          }
          const ans = this.evaluateExpression(txt, false);
          if (ans !== null) { calculated = ans; break; }
        }
      }
    } catch {
      calculated = null;
    }
    return calculated;
  }
}
