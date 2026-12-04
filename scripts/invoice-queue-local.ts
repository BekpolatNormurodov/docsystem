/**
 * Mac'da navbatli invoice yaratish — captcha va «Yaratish»ni ODAM bosadi.
 * invoice-import-template.ts chiqargan Excel'lardagi bo'sh «Квитанция рақами» qatorlari uchun
 * Chromium tablarida billing formasini to'ldiradi; siz captcha + «Yaratish» bosgach raqam va PDF
 * olinadi, raqam darhol o'sha Excel qatoriga yoziladi (qayta ishga tushirsa — qolganidan davom).
 * Tugagach Excel'lar /konveyer → invoice import bilan yuklanadi (PINFL bo'yicha ishga biriktiriladi).
 *
 *   npx tsx scripts/invoice-queue-local.ts <papka> [--tabs 5] [--firm 12842] [--fill-test]
 */
import * as fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { chromium, type Locator, type Page } from 'playwright';

const BILLING_CREATE = 'https://billing.sud.uz/create-receipt';
const STEP_TIMEOUT = 12_000;
const HUMAN_TIMEOUT = 30 * 60_000;

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--')) ?? '';
const opt = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const TABS = Math.max(1, Math.min(10, Number(opt('--tabs') ?? 5)));
const ONLY_FIRM = opt('--firm');
const FILL_TEST = args.includes('--fill-test');

// Billing «Yuridik shaxs» manzil modali uchun — ro'yxatdan tanlanadigan Viloyat/Tuman (kirill o'zak).
const FIRM_ADDR: Record<string, { region: string; district: string; street: string }> = {
  '12842': { region: 'Тошкент шаҳ', district: 'Олмазор', street: 'Guruchariq MFY, Sagʻbon koʻchasi 30 berk, 7/1-uy' },
  '05557': { region: 'Тошкент шаҳ', district: 'Олмазор', street: 'Guruchariq MFY, Sagʻbon koʻchasi 30 berk, 7/1-uy' },
  '31734': { region: 'Тошкент шаҳ', district: 'Олмазор', street: 'Chinniobod MFY, Chinniobod-2 mavzesi, 7-uy' },
  '06292': { region: 'Фарғона вил', district: 'Фарғона ш', street: 'Navroʻz MFY, Universitet koʻchasi, 24/4-uy' },
  '55890': { region: 'Андижон вил', district: 'Андижон ш', street: 'Boburshoh koʻchasi, 20/g-uy' },
  '14276': { region: 'Самарқанд вил', district: 'Самарқанд ш', street: 'Mirzo Bedil MFY, Buyuk ipak yoʻli koʻchasi, 41-uy, 19-xonadon' },
  '31685': { region: 'Қашқадарё вил', district: 'Қарши ш', street: 'Gʻafur Gʻulom MFY, Gʻuzor koʻchasi, 14-uy' },
};
// billing «Sud id» → sud ro'yxatidagi nom o'zagi (sud hududi — Toshkent shahar).
const COURT_BY_ID: Record<string, string> = { '525': 'Учтепа', '527': 'Шайхонтоҳур' };
const COURT_TYPE = 'Фуқаролик ишлари бўйича суд';
const COURT_REGION = 'Тошкент шаҳ';
const PAYMENT_TYPE = 'Давлат божи';
const PURPOSE = opt('--purpose') ?? 'Даъво аризаси (ариза) учун';

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\s'`ʻʼ’‘.,-]/g, '');

interface Job { file: number; row: number; code: string; name: string; org: string; stir: string; courtId: string; amount: number }
interface Book { file: string; code: string; wb: ExcelJS.Workbook; ws: ExcelJS.Worksheet; col: Record<string, number> }

async function withRetry(page: Page, label: string, fn: () => Promise<void>, attempts = 5) {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try { await fn(); return; } catch (e) { last = e; if (i < attempts) await page.waitForTimeout(800); }
  }
  throw new Error(`«${label}»: ${last instanceof Error ? last.message.split('\n')[0] : String(last)}`);
}

// mat-select: ochib, matni o'zakka mos variantni tanlaydi (aniq moslik ustun).
async function pick(page: Page, control: Locator, stem: string, label: string) {
  const want = norm(stem);
  const panelOpen = () => page.locator('[role="listbox"], .mat-mdc-select-panel').first().isVisible().catch(() => false);
  await withRetry(page, label, async () => {
    if (!(await panelOpen())) await control.click({ timeout: STEP_TIMEOUT, force: true });
    const opts = page.getByRole('option');
    await opts.first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT });
    const deadline = Date.now() + STEP_TIMEOUT;
    for (;;) {
      const raw = await opts.allInnerTexts();
      const texts = raw.map((t) => norm(t));
      let i = texts.findIndex((t) => t === want);
      if (i < 0 && want) i = texts.findIndex((t) => t.includes(want));
      if (i >= 0) { await opts.nth(i).click({ timeout: STEP_TIMEOUT }); break; }
      if (Date.now() > deadline) throw new Error(`«${stem}» ro'yxatda yo'q. Variantlar: ${raw.map((t) => t.trim()).join(' | ')}`);
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(700);
  });
}

// Formani captcha'gacha to'ldiradi. Captcha va «Yaratish» — ODAM.
async function fill(page: Page, j: Job) {
  const a = FIRM_ADDR[j.code];
  const court = COURT_BY_ID[j.courtId];
  if (!a) throw new Error(`firma ${j.code} manzili sozlanmagan`);
  if (!court) throw new Error(`sud id ${j.courtId} sozlanmagan`);
  await withRetry(page, 'Yuridik shaxs', () => page.getByText('Yuridik shaxs', { exact: false }).first().click({ timeout: STEP_TIMEOUT }));
  await withRetry(page, 'Tashkilot nomi', () => page.locator('input[formcontrolname="organizationName"]').fill(j.org, { timeout: STEP_TIMEOUT }));
  await withRetry(page, 'STIR', () => page.locator('input[formcontrolname="INN"]').fill(j.stir, { timeout: STEP_TIMEOUT }));
  await withRetry(page, 'Manzil oynasi', () => page.locator('mat-form-field:has(input[formcontrolname="address"])').click({ timeout: STEP_TIMEOUT }));
  const dialog = page.locator('mat-dialog-container');
  await dialog.waitFor({ timeout: STEP_TIMEOUT });
  await pick(page, dialog.locator('mat-select').nth(0), a.region, 'Viloyat');
  await pick(page, dialog.locator('mat-select').nth(1), a.district, 'Tuman');
  await withRetry(page, 'Koʻcha', () => dialog.getByRole('textbox').fill(a.street, { timeout: STEP_TIMEOUT }));
  await withRetry(page, 'Manzilni saqlash', () => dialog.getByRole('button', { name: 'Saqlash' }).click({ timeout: STEP_TIMEOUT }));
  await pick(page, page.locator('mat-select[formcontrolname="courtType"]'), COURT_TYPE, 'Sud turi');
  await pick(page, page.locator('mat-select[formcontrolname="region"]'), COURT_REGION, 'Sud hududi');
  await pick(page, page.locator('mat-select[formcontrolname="court"]'), court, 'Sud');
  await pick(page, page.locator('mat-select[formcontrolname="paymentType"]'), PAYMENT_TYPE, "Toʻlov turi");
  await pick(page, page.locator('mat-select[formcontrolname="paymentPurpose"]'), PURPOSE, "Toʻlov maqsadi");
  await withRetry(page, 'Summa', () => page.locator('input[formcontrolname="paymentAmount"]').fill(String(j.amount), { timeout: STEP_TIMEOUT }));
}

async function loadBooks(): Promise<{ books: Book[]; jobs: Job[] }> {
  const files = fs.readdirSync(dir).filter((f) => /^\d{5}_.*\.xlsx$/.test(f) && !f.endsWith('.bak.xlsx') && (!ONLY_FIRM || f.startsWith(ONLY_FIRM))).sort();
  const books: Book[] = []; const jobs: Job[] = [];
  for (const f of files) {
    const file = path.join(dir, f);
    const bak = file.replace(/\.xlsx$/, '.bak.xlsx');
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
    const ws = wb.worksheets[0];
    const col: Record<string, number> = {};
    ws.getRow(1).eachCell((c, i) => { col[String(c.value).trim()] = i; });
    const code = f.slice(0, 5);
    books.push({ file, code, wb, ws, col });
    ws.eachRow((r, n) => {
      if (n === 1) return;
      const v = (k: string) => String(r.getCell(col[k]).value ?? '').trim();
      if (v('Квитанция рақами')) return;
      jobs.push({ file: books.length - 1, row: n, code, name: v('Қарздор ФИО'), org: v('Firma'), stir: v('Firma STIR').replace(/\D/g, ''), courtId: v('Sud ID (billing)'), amount: Number(v('Почта харажати')) || 22000 });
    });
  }
  return { books, jobs };
}

async function main() {
  if (!dir || !fs.existsSync(dir)) throw new Error('Papka kerak: npx tsx scripts/invoice-queue-local.ts <papka>');
  const { books, jobs } = await loadBooks();
  const pdfDir = path.join(dir, 'pdf'); fs.mkdirSync(pdfDir, { recursive: true });
  console.log(`Navbat: ${jobs.length} ta (${books.map((b) => b.code).join(', ')}), tablar: ${TABS}`);
  if (!jobs.length) return;

  if (FILL_TEST) {
    // Har firmadan bittadan — to'ldiradi, skrinshot oladi, HECH NARSA yubormaydi.
    const browser = await chromium.launch({ headless: true });
    const seen = new Set<string>();
    for (const j of jobs) {
      if (seen.has(j.code)) continue; seen.add(j.code);
      const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
      try {
        await page.goto(BILLING_CREATE, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1500);
        await fill(page, j);
        console.log(`FILL-OK ${j.code} sud=${j.courtId}`);
      } catch (e) { console.log(`FILL-XATO ${j.code}: ${e instanceof Error ? e.message : e}`); }
      await page.screenshot({ path: path.join(dir, `filltest_${j.code}.png`), fullPage: true }).catch(() => {});
      await page.close();
    }
    await browser.close();
    return;
  }

  let writeChain = Promise.resolve();
  const save = (b: Book) => { writeChain = writeChain.then(() => b.wb.xlsx.writeFile(b.file)); return writeChain; };
  let next = 0; let ok = 0; const total = jobs.length;
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: null });

  let closed = false;
  browser.on('disconnected', () => { closed = true; });
  process.on('SIGINT', () => { closed = true; void writeChain.then(() => process.exit(0)); });
  const worker = async (w: number) => {
    const page = await ctx.newPage();
    while (next < jobs.length && !closed) {
      const j = jobs[next++];
      const b = books[j.file];
      let filled = false;
      for (let t = 1; t <= 3 && !filled; t++) {
        try {
          await page.goto(BILLING_CREATE, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1200);
          await fill(page, j); filled = true;
        } catch (e) { if (closed) return; if (t === 3) console.log(`✗ [tab ${w}] ${j.code} ${j.name}: ${e instanceof Error ? e.message : e} — o'tkazildi`); }
      }
      if (!filled) continue;
      console.log(`… [tab ${w}] ${j.code} ${j.name} — captcha + «Yaratish» ni bosing`);
      try {
        await page.waitForURL(/\/invoice\/\d+/, { timeout: HUMAN_TIMEOUT });
      } catch { if (closed || page.isClosed()) return; console.log(`⏱ [tab ${w}] ${j.name} — 30 daqiqada bosilmadi, keyingi safarga qoldi`); continue; }
      const no = (page.url().match(/\/invoice\/(\d+)/) ?? [])[1];
      if (!no) continue;
      b.ws.getRow(j.row).getCell(b.col['Квитанция рақами']).value = no;
      await save(b);
      ok++;
      try {
        const r = await page.request.get(`https://billing.sud.uz/api/invoice/asDocument?invoice=${no}`, { timeout: 30_000 });
        if (r.ok()) { fs.mkdirSync(path.join(pdfDir, j.code), { recursive: true }); fs.writeFileSync(path.join(pdfDir, j.code, `${no}.pdf`), await r.body()); }
      } catch { /* PDF ixtiyoriy */ }
      console.log(`✓ ${ok}/${total} [tab ${w}] ${j.code} ${j.name} → ${no}`);
    }
    await page.close().catch(() => {});
  };
  await Promise.all(Array.from({ length: Math.min(TABS, jobs.length) }, (_, i) => worker(i + 1)));
  await writeChain;
  console.log(`${closed ? 'TO‘XTATILDI' : 'TUGADI'}: ${ok}/${total} yaratildi. Qayta ishga tushirsangiz — qolganidan davom etadi.`);
  await browser.close().catch(() => {});
}

main().catch((e) => { console.error(e); process.exit(1); });
