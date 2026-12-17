import { createWorker, Worker } from 'tesseract.js';
import path from 'path';
import os from 'os';
import zlib from 'zlib';
import { VisionCaptchaSolver } from './captcha_vision';

const LANG_PATH = path.join(process.cwd(), 'data');

const B_START = '(?:^|[^а-яА-Яa-zA-Z0-9])';
const B_END = '(?=[^а-яА-Яa-zA-Z0-9]|$)';

interface Ones {
  val: number;
  regex: RegExp;
}

const ONES: Ones[] = [
  // 9: тўққиз, тўккиz, туққиз, туккиз, тоққиз, токкиз, ўққиз, ўккиз, уккиз, ўкқиз, ғўкбкиз, ғўккиз, тоқи, туқи
  { val: 9, regex: new RegExp(`${B_START}(?:т[ўоoy]?[қк]{1,2}[инuй]?з|ту[қк]{1,2}[инuй]?з|то[қк]{1,2}[инuй]?з|[ўу][қк]{1,2}[инuй]?з|—?ғўк[бк]?киз|—?ғўқ[бк]?киз|ўк[бк]?киз|тоқи|туқи|тўқи|to.?qqiz|tokkiz|toqqiz|tyk|tykk|tykkm|узўққиз|ўзўққиз|санқиз)${B_END}`, 'i') },
  // 8: саккиз, сакиз, соккиз, сокиз, саккыз, сзкиз, саки, соки, санқиз, диза, сода
  { val: 8, regex: new RegExp(`${B_START}(?:[сcёеэўu]?[аоa]?[кk]{1,2}[инuй]?з|сакиз|соккиз|сокиз|саки|соки|сакк|санқиз|диза|сода|cаккиз|сaккиз|sakkiz|cakkiz|ақкиз|диза|сода)${B_END}`, 'i') },
  // 7: етти, этти, ети, эти, етту, yetti, etti
  { val: 7, regex: new RegExp(`${B_START}(?:[еэe]т{1,2}[инuй]|етти|этти|ети|эти|yetti|etti|etta)${B_END}`, 'i') },
  // 6: олти, олты, онги, онти, бодти, бодт, оали, оати, одти, olti, оли, олт
  { val: 6, regex: new RegExp(`${B_START}(?:олт[инuй]?|олты|онги|онти|бодти|бодт|оали|оати|одти|оли|олт|olti|ofty|ofti)${B_END}`, 'i') },
  // 5: беш, 6еш, бей, кей, беи, баш, 6аш, еш, 699, бешш, сбен
  { val: 5, regex: new RegExp(`${B_START}(?:[бкk6][еэeаa][шйy]|беи|бей|кей|баш|6аш|еш|бешш|сбен|besh|6esh|699|699a|69a|69|бeш)${B_END}`, 'i') },
  // 4: тўрт, турт, торт, тут, тўр, тур, тўрта, турта, турк, тўри, ёеёрти
  { val: 4, regex: new RegExp(`${B_START}(?:т[ўоoy]?[рp]?т[аa]?|турт[аa]?|торт[аa]?|тут|тўр|тур|турк|тўри|ёеёрти|to.?rt|tort|typt|topt|эўрт|еўрт|эр|тypт)${B_END}`, 'i') },
  // 3: уч, у4, ул, уш, yч, uch, y4, уз, учи, уче, ушш, учун
  { val: 3, regex: new RegExp(`${B_START}(?:[уўy][ч4лшзсг]|uch|y4|учи|уче|ушш|учун|y3|u4)${B_END}`, 'i') },
  // 2: икки, ики, икк, иқки, ikki, iki, ikk
  { val: 2, regex: new RegExp(`${B_START}(?:[инuй][кkқ]{1,2}[инuй]|икки|ики|ikki|iki|ikk|иқки|иккu|nккu|1кк1)${B_END}`, 'i') },
  // 1: бир, бири, бирга, бирта, бирт, би, бр, bup, pup, bir, biri, син, сир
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

export function preprocessMibCaptchaToBmp(buf: Buffer, threshold = 175, scale = 3): Buffer {
  if (!buf || buf.length < 54 || buf[0] !== 0x89 || buf[1] !== 0x50) return buf;
  try {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf[25];

    let pos = 8;
    const idatChunks: Buffer[] = [];
    while (pos < buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === 'IDAT') idatChunks.push(buf.subarray(pos + 8, pos + 8 + len));
      pos += 12 + len;
    }
    const decompressed = zlib.inflateSync(Buffer.concat(idatChunks));

    const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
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

export class CaptchaSolver {
  private worker: Worker | null = null;
  private ready = false;
  private vision = process.env.ANTHROPIC_API_KEY ? new VisionCaptchaSolver() : null;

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
    const tLower = token.toLowerCase();

    // MIB captchalarida sonlar har doim o'zbekcha so'z bilan yoziladi ("бир".."тўққиз", "ўн".."ўттиз").
    // Arab raqamlari (1..9, 10..39) esa fonga ataylab chalg'itish uchun sepilgan shovqinlar (noise)!
    // Shuning uchun sof raqamlarni (masalan "27", "90", "8") BUTUNLAY inkor qilamiz!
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

    // 1. Oxirgi tenglikni (=) olib tashlaymiz
    let cleanText = text.trim().replace(/=+\s*$/, '').trim();

    // 2. O'rtadagi '=' belgisi minus ('-') amali o'rnida keladi: "Ўттиз = тўққиз" -> 30 - 9 = 21
    cleanText = cleanText.replace(/=/g, ' - ').trim();

    // 3. Faqat so'zlar orasida BO'SHLIQSIZ yopishib qolgan tireni (masalan "йигирма-уч") bo'shliq qilamiz.
    // DIQQAT: Orasi bo'shliqli "йигирма - уч" esa AYIRISH ('-') amali, uni yo'qotmaslik shart!
    cleanText = cleanText.replace(/([а-яa-z0-9])[-—–]([а-яa-z0-9])/gi, '$1 $2');

    // 4. Compound word splitter: "ўнтўрт" -> "ўн тўрт", "ўнбеш" -> "ўн беш"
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

    // Belgilarni ('+', '-') ajratib tokenlarga aylantiramiz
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
        // Agar keyingi token operator bo'lmasa va birlik bo'lsa (masalan "йигирма" "бир"):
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

    // Shovqin matnlarni (3 dan ortiq raqam chiqqan iboralarni) inkor qilamiz — real MIB captchada maks 2 ta operand bo'ladi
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

    // Shovqinli chala matnlarni inkor qilamiz: MIB captchalarida HAR DOIM 2 ta operand (n1 va n2) bo'lishi shart!
    if (parsedNumbers.length < 2 || n1 === null || n2 === null) return null;
    if (parsedNumbers.length > 3) return null;

    // 2-qatorli (100px) captchalarda agar n1 va n2 bir xil bo'lsa (masalan 5 va 5), bu 1-qator o'rniga pastki qator o'qilgan xato
    if (is100px && n1 === n2) return null;

    // 2-qatorli (100px) captchalarda 1-son (n1) haqiqiy o'nlik (>= 10) bo'lishi shart! Agar n1 < 10 bo'lsa, demak yuqori qator to'liq o'qilmagan.
    if (is100px && n1 < 10) return null;

    // Agar matnda ikkita o'nlik ketma-ket kelsa (masalan "йигирма ўн"), bu OCR xatosi (hallucination), bitta kapchada 2 ta o'nlik bo'lmaydi!
    if (n1 % 10 === 0 && n2 % 10 === 0 && n1 >= 10 && n2 >= 10) return null;

    // 1-qatorli captchalarda agar explicit operator (+ yoki -) topilmagan bo'lsa, taxmin qilmaymiz (null qaytarib boshqa thresholdni kutamiz)
    if (!is100px && detectedOp === null && !hasExplicitPlus && !hasExplicitMinus) {
      return null;
    }

    // DIQQAT: Agar matnda '+' (qo'shish) belgisi bo'lsa, u har doim '-' (chiziqcha va '=' shovqinlari) dan ustun!
    let op = hasExplicitPlus ? '+' : (detectedOp ?? (is100px ? '-' : (hasExplicitMinus ? '-' : '+')));

    const resVal = op === '+' ? (n1 + n2) : Math.abs(n1 - n2);
    if (isValidMathResult(resVal)) return String(resVal);
    return null;
  }

  async terminate(): Promise<void> {
    if (this.worker) {
      await this.worker.terminate().catch(() => {});
      this.worker = null;
      this.ready = false;
    }
  }

  async solve(imageBuffer: Buffer): Promise<string | null> {
    if (!imageBuffer || imageBuffer.length === 0) return null;
    if (this.vision) {
      // Vaqtincha faqat Claude Vision ishlatiladi. Tesseract/ONNX fallback
      // test qilinayotgan paytda captcha natijasini aralashtirmaslik uchun o‘chirildi.
      return this.vision.solve(imageBuffer);
    }
    // ANTHROPIC_API_KEY bo‘lmasa captcha yechilmaydi — OCR fallback yo‘q.
    return null;
    /* Tesseract/ONNX fallback vaqtincha o‘chirildi — Claude Vision null qaytarsa yuborilmaydi.
    if (!this.ready) await this.init();
    if (!this.worker) return null;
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

      // 1-bosqich: 2 qatorli (100px) captchalarni to'g'ridan-to'g'ri RAW rasmdan top va bottom formatida o'qish (To'liq kenglik left=0, width=330)
      if (is100px) {
        try {
          for (const [leftX, widthW] of [[0, 330], [5, 320], [10, 310]] as const) {
            for (const [topH, botY] of [[40, 42], [44, 46], [38, 40], [42, 44]] as const) {
              for (const psm of ['6', '8', '13', '7', '11']) {
                await this.worker!.setParameters({ tessedit_pageseg_mode: psm as never });
                const rT = await this.worker!.recognize(imageBuffer, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                const rB = await this.worker!.recognize(imageBuffer, { rectangle: { left: leftX, top: botY, width: widthW, height: Math.min(100 - botY, 60) } });
                const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';

                const hasPlus1 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tT) || /[сc]$/i.test(tT);
                const hasMinus1 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tT);
                const hasPlus2 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tB);
                const hasMinus2 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tB);
                const opSign = hasPlus1 ? '+' : (hasMinus1 ? '-' : (hasPlus2 ? '+' : (hasMinus2 ? '-' : (is100px ? '-' : '+'))));
                const combined = `${tT} ${opSign} ${tB}`.trim();
                const ans = this.evaluateExpression(combined, true);
                if (ans !== null) { calculated = ans; break; }
              }
              if (calculated !== null) break;
            }
            if (calculated !== null) break;
          }

          // Fallback: 100px rasmlar uchun binarizatsiyalangan 3x BMP da sinab ko'rish
          if (calculated === null) {
            for (const thresh of [165, 175, 185]) {
              const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, thresh, 3);
              if (bmpBuf && bmpBuf !== imageBuffer) {
                for (const [leftX, widthW] of [[0, 330 * 3], [15, 310 * 3]] as const) {
                  for (const [topH, botY] of [[46 * 3, 38 * 3], [48 * 3, 40 * 3]] as const) {
                    for (const psm of ['6', '8', '13', '7']) {
                      await this.worker!.setParameters({ tessedit_pageseg_mode: psm as never });
                      const rT = await this.worker!.recognize(bmpBuf, { rectangle: { left: leftX, top: 0, width: widthW, height: topH } });
                      const rB = await this.worker!.recognize(bmpBuf, { rectangle: { left: leftX, top: botY, width: widthW, height: Math.min(300 - botY, 180) } });
                      const tT = rT.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                      const tB = rB.data?.text?.trim()?.replace(/\n+/g, ' ') || '';
                      const hasPlus1 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tT) || /[сc]$/i.test(tT);
                      const hasMinus1 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tT);
                      const hasPlus2 = /\+|[қкk][ўоu]ш|qosh|qush|plus|пл[юu]с/i.test(tB);
                      const hasMinus2 = /[-—–=]|ай[ррл]|ayir|olish|minus|м[инu]нус/i.test(tB);
                      const opSign = hasPlus1 ? '+' : (hasMinus1 ? '-' : (hasPlus2 ? '+' : (hasMinus2 ? '-' : (is100px ? '-' : '+'))));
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
        } catch { // ignore
        if (calculated !== null) return calculated;
      }

      // 2-bosqich: RAW image buffer bo'yicha har xil PSM rejimlarida o'qish
      if (calculated === null) {
        for (const psm of ['6', '7', '8', '13', '11']) {
          await this.worker!.setParameters({ tessedit_pageseg_mode: psm as never });
          const ret = await this.worker!.recognize(imageBuffer);
          const txt = ret.data?.text?.trim() || '';
          if (process.env.DEBUG_CAPTCHA === 'true') {
            console.log(`[captcha debug] Pass 1 (raw, psm ${psm}) raw: "${txt.replace(/\n+/g, ' ')}"`);
          }
          const ans = this.evaluateExpression(txt, is100px);
          if (ans !== null) { calculated = ans; break; }
        }
      }

      // 3-bosqich: Fallback — Preprocessed Binarized BMP (Faqat toza thresholdlar: 165, 175, 185 va scale: 3)
      if (calculated === null) {
        for (const thresh of [165, 175, 185]) {
          const bmpBuf = preprocessMibCaptchaToBmp(imageBuffer, thresh, 3);
          if (bmpBuf && bmpBuf !== imageBuffer) {
            for (const psm of ['7', '8', '13', '6']) {
              await this.worker!.setParameters({ tessedit_pageseg_mode: psm as never });
              const ret = await this.worker!.recognize(bmpBuf);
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
    return calculated;
    */
  }
}
