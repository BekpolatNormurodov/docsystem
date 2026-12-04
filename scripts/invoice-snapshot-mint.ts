/**
 * Snapshot ishlari uchun billing.sud.uz boji invoice YARATADI va har birini o'z ArizaCase'iga
 * biriktiradi (startRestBatchForCases — konveyer BOJ qadami bilan bir xil yadro).
 * Firmalar ketma-ket, har firma 300 talik paketlarda, kvitansiyasiz ish qolmaguncha.
 * Har 1 soatda progress; oxirida firma bo'yicha Excel + ZIP (PDF'lar bilan).
 *
 *   npx tsx scripts/invoice-snapshot-mint.ts <snapshotId> [--dry]
 */
import * as fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const archiver = require('archiver') as typeof import('archiver');
import { prisma } from '../src/lib/db';
import { startRestBatchForCases, getRestBatch, abortRestBatch, getCaptchaToken } from '../src/lib/invoice-rest';

const snapshotId = Number(process.argv[2]);
const DRY = process.argv.includes('--dry');
const OUT = path.join(process.cwd(), 'exports', `invoice-snap${snapshotId}`);
const LOG = path.join(OUT, 'run.log');
const HOUR = 3600_000;
fs.mkdirSync(OUT, { recursive: true });

const log = (m: string) => { const l = `${new Date().toISOString()}  ${m}`; console.log(l); fs.appendFileSync(LOG, l + '\n'); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function remaining(firmId: number) {
  return prisma.arizaCase.count({ where: { snapshotId, firmId, receiptNumber: null } });
}

async function report(firms: { id: number; shortName: string }[], tag: string) {
  log(`── ${tag} ──`);
  let tot = 0, left = 0;
  for (const f of firms) {
    const n = await prisma.arizaCase.count({ where: { snapshotId, firmId: f.id } });
    const l = await remaining(f.id);
    tot += n; left += l;
    log(`  ${f.shortName}: ${n - l}/${n} biriktirildi, qoldi ${l}`);
  }
  log(`  JAMI: ${tot - left}/${tot}`);
}

type FirmLite = { id: number; shortName: string };
let lastReport = Date.now();
async function maybeReport(firms: FirmLite[], note = '') {
  if (Date.now() - lastReport < HOUR) return;
  lastReport = Date.now();
  await report(firms, `SOATLIK HISOBOT${note}`);
}

async function captchaOk(): Promise<boolean> {
  try { await getCaptchaToken(); return true; } catch { return false; }
}

// Captcha challenge so'rasa paketni bekorga yoqmaymiz — ochilguncha 30 daqiqada bir tekshiramiz.
async function waitCaptcha(firms: FirmLite[]) {
  let waited = false;
  while (!(await captchaOk())) {
    if (!waited) log('  captcha tekshiruv talab qilyapti — 30 daqiqada qayta tekshiriladi');
    waited = true;
    await sleep(30 * 60_000);
    await maybeReport(firms, ' (captcha kutilmoqda)');
  }
  if (waited) log('  captcha ochildi — davom etamiz');
}

async function main() {
  if (!Number.isInteger(snapshotId) || snapshotId <= 0) throw new Error('snapshotId kerak');
  const firmIds = (await prisma.arizaCase.groupBy({ by: ['firmId'], where: { snapshotId } })).map((g) => g.firmId);
  const firms = await prisma.firm.findMany({ where: { id: { in: firmIds } }, orderBy: { id: 'asc' } });
  log(`=== snapshot #${snapshotId}: ${firms.length} firma ${DRY ? '(DRY)' : ''} ===`);
  await report(firms, 'BOSHLANISH');
  if (DRY) {
    log(`  captcha: ${(await captchaOk()) ? 'OCHIQ (token tekshiruvsiz keldi)' : 'TEKSHIRUV TALAB QILYAPTI'}`);
    return;
  }

  for (const f of firms) {
    let stuck = 0;
    while ((await remaining(f.id)) > 0) {
      await waitCaptcha(firms);
      const before = await remaining(f.id);
      let r;
      try {
        r = await startRestBatchForCases({ firmId: f.id, snapshotId, count: 300 });
      } catch (e: any) { log(`  ${f.shortName}: START XATO — ${e.message}; firma o'tkazib yuborildi`); break; }
      if (!r.restBatchId) break;
      log(`  ${f.shortName}: paket ${r.restBatchId} (${r.total} ta) boshlandi`);
      let lastOk = 0, prevFailed = 0, failStreak = 0, aborted = false;
      for (;;) {
        await sleep(15_000);
        const p = await getRestBatch(r.restBatchId);
        await maybeReport(firms);
        if (!p || ['DONE', 'CANCELED', 'BLOCKED'].includes(p.phase)) {
          log(`  ${f.shortName}: paket tugadi — ok ${p?.ok ?? '?'}, xato ${p?.failed ?? '?'}, faza ${p?.phase}`);
          break;
        }
        failStreak += p.failed - prevFailed; prevFailed = p.failed;
        if (p.ok > lastOk) { lastOk = p.ok; failStreak = 0; }
        if (failStreak >= 10 && !aborted) {
          aborted = true;
          abortRestBatch(r.restBatchId);
          log(`  ${f.shortName}: ketma-ket ${failStreak} xato — paket to'xtatilmoqda, captcha kutiladi`);
        }
      }
      if (aborted) continue; // keyingi aylanishda waitCaptcha kutadi; siljishsiz hisoblanmaydi
      const after = await remaining(f.id);
      if (after >= before) { if (++stuck >= 3) { log(`  ${f.shortName}: 3 paketda siljish yo'q — to'xtatildi`); break; } await sleep(60_000); }
      else stuck = 0;
    }
  }
  await report(firms, 'YAKUN');
  await exportAll(firms);
}

async function exportAll(firms: { id: number; code: string; shortName: string; stir: string | null }[]) {
  const files: string[] = [];
  const all = new ExcelJS.Workbook();
  const allWs = all.addWorksheet('Hammasi');
  const cols = [
    { header: 'Firma', key: 'firm', width: 28 }, { header: 'Firma STIR', key: 'stir', width: 14 },
    { header: 'Invoice raqam', key: 'inv', width: 16 }, { header: 'Mijoz F.I.O', key: 'name', width: 34 },
    { header: 'PINFL', key: 'pinfl', width: 16 }, { header: 'Mijoz kodi / shoti', key: 'kod', width: 16 },
    { header: 'Qarz', key: 'debt', width: 14 }, { header: 'Summa', key: 'amount', width: 12 },
    { header: 'Sud', key: 'court', width: 40 }, { header: 'Bosqich', key: 'stage', width: 16 },
    { header: 'PDF', key: 'pdf', width: 22 }, { header: 'Case ID', key: 'caseId', width: 9 },
  ];
  allWs.columns = cols;
  const pdfs: string[] = [];
  for (const f of firms) {
    const cases = await prisma.arizaCase.findMany({
      where: { snapshotId, firmId: f.id }, orderBy: { id: 'asc' },
      select: { id: true, clientName: true, pinfl: true, kod: true, totalDebt: true, stage: true, receiptNumber: true,
        court: { select: { shortName: true, nameUz: true } },
        invoiceRecords: { select: { invoiceNo: true, amount: true, pdfPath: true }, take: 1, orderBy: { id: 'desc' } } },
    });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(f.shortName.slice(0, 30));
    ws.columns = cols;
    for (const c of cases) {
      const ir = c.invoiceRecords[0];
      const pdfName = ir?.pdfPath ? `${f.code}/${ir.invoiceNo}.pdf` : '';
      if (ir?.pdfPath) {
        const abs = path.isAbsolute(ir.pdfPath) ? ir.pdfPath : path.join(process.cwd(), ir.pdfPath);
        if (fs.existsSync(abs)) pdfs.push(`${abs}|${pdfName}`);
      }
      const row = {
        firm: f.shortName, stir: f.stir ?? '', inv: c.receiptNumber ?? ir?.invoiceNo ?? 'YARATILMADI',
        name: c.clientName ?? '', pinfl: c.pinfl ?? '', kod: c.kod ?? '', debt: Number(c.totalDebt),
        amount: ir ? Number(ir.amount) : null, court: c.court?.shortName ?? c.court?.nameUz ?? '',
        stage: c.stage, pdf: pdfName, caseId: c.id,
      };
      ws.addRow(row); allWs.addRow(row);
    }
    for (const w of [ws]) { w.getRow(1).font = { bold: true }; w.autoFilter = { from: 'A1', to: 'L1' }; }
    const file = path.join(OUT, `${f.code}_${f.shortName.replace(/\W+/g, '_')}.xlsx`);
    await wb.xlsx.writeFile(file); files.push(file);
    log(`Excel: ${path.basename(file)} (${cases.length})`);
  }
  allWs.getRow(1).font = { bold: true }; allWs.autoFilter = { from: 'A1', to: 'L1' };
  const allFile = path.join(OUT, `HAMMASI_snapshot${snapshotId}.xlsx`);
  await all.xlsx.writeFile(allFile); files.push(allFile);

  const zip = path.join(OUT, `invoices_snapshot${snapshotId}.zip`);
  await new Promise<void>((res, rej) => {
    const out = fs.createWriteStream(zip); const a = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => res()); a.on('error', rej); a.pipe(out);
    files.forEach((x) => a.file(x, { name: path.basename(x) }));
    pdfs.forEach((p) => { const [abs, name] = p.split('|'); a.file(abs, { name: `pdf/${name}` }); });
    a.file(LOG, { name: 'run.log' });
    void a.finalize();
  });
  log(`=== TAYYOR: ${zip} (${pdfs.length} PDF) ===`);
}

main().catch((e) => { log(`FATAL ${e.message}`); process.exit(1); }).finally(() => prisma.$disconnect());
