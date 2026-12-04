/**
 * Barcha firmalar bo'yicha billing.sud.uz invoice ma'lumotlarini yig'adi.
 * Har 1 soatda progress logga yoziladi (stdout + fayl).
 * Oxirida firma bo'yicha Excel + bitta umumiy ZIP yaratiladi.
 *
 * Prodda:  docker compose exec web npx tsx scripts/invoice-data-collect.ts
 * Fonda:   docker compose exec -d web npx tsx scripts/invoice-data-collect.ts \
 *            > exports/invoice-collect/run.log 2>&1
 */

import * as fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const archiver = require('archiver') as typeof import('archiver');
import ExcelJS from 'exceljs';
import { prisma } from '../src/lib/db';
import { FIRMS } from '../src/lib/firms';

const BILLING = 'https://billing.sud.uz';
const OUT_DIR = path.join(process.cwd(), 'exports', 'invoice-collect');
const LOG_FILE = path.join(OUT_DIR, 'run.log');
const CONCURRENCY = 4;        // parallel billing requests
const TIMEOUT_MS = 15_000;
const REPORT_EVERY_MS = 60 * 60 * 1000; // 1 soat

fs.mkdirSync(OUT_DIR, { recursive: true });

function log(msg: string) {
  const line = `${new Date().toISOString()}  ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}

async function billingStatus(invoiceNo: string): Promise<{
  invoiceStatus: string; mustPayAmount: number | null; paidAmount: number | null;
  court: string | null; payer: string | null; account: string | null;
} | null> {
  try {
    const res = await fetch(
      `${BILLING}/api/invoice/checkStatus?invoice=${invoiceNo}&lang=ru`,
      { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } }
    );
    if (!res.ok) return null;
    const b: any = await res.json();
    return {
      invoiceStatus: b.invoiceStatus ?? '',
      mustPayAmount: b.mustPayAmount != null ? Number(b.mustPayAmount) : null,
      paidAmount: b.paidAmount != null ? Number(b.paidAmount) : null,
      court: b.court ?? null,
      payer: b.payer ?? null,
      account: b.payerInn ?? b.account ?? null,
    };
  } catch {
    return null;
  }
}

function mapStatus(raw: string): string {
  const r = raw.toUpperCase();
  if (r === 'PAID' || r === '1') return 'TO\'LANGAN';
  if (r === 'USED') return 'ISHLATILGAN (sudda)';
  if (r === 'PARTIALLY_PAID') return 'QISMAN TO\'LANGAN';
  if (r === 'CREATED' || r === 'NOT_PAID' || r === '0') return 'TO\'LANMAGAN';
  if (r === 'CANCELLED' || r === 'CANCEL') return 'BEKOR';
  return raw;
}

interface Row {
  firmCode: string; firmName: string;
  invoiceNo: string;
  clientName: string; pinfl: string; kod: string; clientAccount: string;
  billingStatus: string; billingStatusRaw: string;
  mustPay: number | null; paid: number | null;
  court: string | null; payer: string | null;
  caseStage: string; courtSentAt: string;
  createdAt: string;
  error: string;
}

async function runChunk<T, R>(items: T[], fn: (item: T) => Promise<R>, concurrency: number): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const r = await Promise.all(chunk.map(fn));
    results.push(...r);
  }
  return results;
}

async function main() {
  log('=== invoice-data-collect BOSHLANMOQDA ===');

  // Barcha firmalar
  const firms = await prisma.firm.findMany({ select: { id: true, code: true, shortName: true, stir: true } });
  const firmById = new Map(firms.map((f) => [f.id, f]));

  // Barcha InvoiceRecord + ArizaCase bog'lanishi
  const records = await prisma.invoiceRecord.findMany({
    select: {
      id: true, invoiceNo: true, firmId: true, amount: true,
      paymentType: true, status: true, createdAt: true,
      case: {
        select: {
          pinfl: true, clientName: true, kod: true,
          stage: true, courtSentAt: true,
        },
      },
    },
    orderBy: [{ firmId: 'asc' }, { id: 'asc' }],
  });

  log(`Jami InvoiceRecord: ${records.length} ta — billing.sud.uz'dan tekshiriladi...`);

  const rows: Row[] = [];
  let done = 0;
  let lastReport = Date.now();

  const process_ = async (rec: (typeof records)[number]): Promise<Row> => {
    const firm = firmById.get(rec.firmId);
    const b = await billingStatus(rec.invoiceNo);
    done++;

    if (Date.now() - lastReport >= REPORT_EVERY_MS) {
      lastReport = Date.now();
      const pct = Math.round((done / records.length) * 100);
      const paid = rows.filter((r) => r.billingStatus === "TO'LANGAN").length;
      const unpaid = rows.filter((r) => r.billingStatus === "TO'LANMAGAN").length;
      log(`PROGRESS ${done}/${records.length} (${pct}%) — to'langan: ${paid}, to'lanmagan: ${unpaid}, xato: ${rows.filter((r) => r.error).length}`);
      firmById.forEach((f) => {
        const cnt = rows.filter((r) => r.firmCode === f.code).length;
        if (cnt > 0) log(`  ${f.shortName}: ${cnt} ta qayta ishlandi`);
      });
    }

    return {
      firmCode: firm?.code ?? '',
      firmName: firm?.shortName ?? '',
      invoiceNo: rec.invoiceNo,
      clientName: rec.case?.clientName ?? '',
      pinfl: rec.case?.pinfl ?? '',
      kod: rec.case?.kod ?? '',
      clientAccount: firm?.stir ?? '',
      billingStatus: b ? mapStatus(b.invoiceStatus) : 'XATO',
      billingStatusRaw: b?.invoiceStatus ?? '',
      mustPay: b?.mustPayAmount ?? null,
      paid: b?.paidAmount ?? null,
      court: b?.court ?? null,
      payer: b?.payer ?? null,
      caseStage: rec.case?.stage ?? '',
      courtSentAt: rec.case?.courtSentAt ? new Date(rec.case.courtSentAt).toISOString().slice(0, 10) : '',
      createdAt: new Date(rec.createdAt).toISOString().slice(0, 10),
      error: b ? '' : 'billing javob bermadi',
    };
  };

  const allRows = await runChunk(records, process_, CONCURRENCY);
  rows.push(...allRows);

  // === Yakuniy statistika ===
  const paid = rows.filter((r) => r.billingStatus === "TO'LANGAN").length;
  const unpaid = rows.filter((r) => r.billingStatus === "TO'LANMAGAN").length;
  const errors = rows.filter((r) => r.error).length;
  log(`=== TUGADI: ${rows.length} ta invoice — to'langan: ${paid}, to'lanmagan: ${unpaid}, xato: ${errors} ===`);
  FIRMS.forEach((f) => {
    const fRows = rows.filter((r) => r.firmCode === f.branchCode);
    const fPaid = fRows.filter((r) => r.billingStatus === "TO'LANGAN").length;
    const fUnpaid = fRows.filter((r) => r.billingStatus === "TO'LANMAGAN").length;
    if (fRows.length) log(`  ${f.name}: jami ${fRows.length} — to'langan ${fPaid}, to'lanmagan ${fUnpaid}`);
  });

  // === Excel fayllar ===
  const excelFiles: string[] = [];

  // Har firma uchun alohida Excel
  for (const f of FIRMS) {
    const fRows = rows.filter((r) => r.firmCode === f.branchCode);
    if (!fRows.length) continue;
    const filePath = path.join(OUT_DIR, `${f.branchCode}_${f.name.replace(/\s+/g, '_')}_invoices_${today()}.xlsx`);
    await writeExcel(f.name, f.branchCode, fRows, filePath);
    excelFiles.push(filePath);
    log(`Excel: ${path.basename(filePath)} (${fRows.length} qator)`);
  }

  // Umumiy Excel (barcha firmalar)
  const allFile = path.join(OUT_DIR, `ALL_invoices_${today()}.xlsx`);
  await writeExcel('BARCHA FIRMALAR', '', rows, allFile);
  excelFiles.push(allFile);
  log(`Excel (umumiy): ${path.basename(allFile)} (${rows.length} qator)`);

  // === ZIP ===
  const zipPath = path.join(OUT_DIR, `invoices_${today()}.zip`);
  await createZip(excelFiles, zipPath);
  log(`ZIP: ${zipPath}`);
  log(`=== TAYYOR. exports/invoice-collect/ papkasida ${excelFiles.length + 1} fayl ===`);
  log(`Yuklab olish: scp docsystem-prod:~/docsystem/exports/invoice-collect/${path.basename(zipPath)} ~/Desktop/`);

  await prisma.$disconnect();
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function writeExcel(firmName: string, firmCode: string, rows: Row[], filePath: string) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Invoices');

  const COLS = [
    { header: 'Firma', key: 'firmName', width: 28 },
    { header: 'Firma kodi', key: 'firmCode', width: 12 },
    { header: 'Invoice raqam', key: 'invoiceNo', width: 18 },
    { header: 'Mijoz ismi', key: 'clientName', width: 30 },
    { header: 'PINFL', key: 'pinfl', width: 16 },
    { header: 'Mijoz kodi (shoti)', key: 'kod', width: 16 },
    { header: 'Firma STIR (hisob)', key: 'clientAccount', width: 16 },
    { header: 'Holat', key: 'billingStatus', width: 16 },
    { header: 'Holat (asl)', key: 'billingStatusRaw', width: 14 },
    { header: "To'lash kerak", key: 'mustPay', width: 16 },
    { header: "To'langan", key: 'paid', width: 14 },
    { header: 'Sud', key: 'court', width: 36 },
    { header: "To'lovchi", key: 'payer', width: 24 },
    { header: 'Bosqich', key: 'caseStage', width: 14 },
    { header: 'Sudga yuborildi', key: 'courtSentAt', width: 16 },
    { header: 'Yaratildi', key: 'createdAt', width: 14 },
    { header: 'Xato', key: 'error', width: 20 },
  ];

  ws.columns = COLS;

  // Header style
  const hRow = ws.getRow(1);
  hRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  hRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  hRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  hRow.height = 28;

  const STATUS_COLORS: Record<string, string> = {
    "TO'LANGAN": 'FF70AD47',
    'ISHLATILGAN (sudda)': 'FF9DC3E6',
    "TO'LANMAGAN": 'FFFF0000',
    'BEKOR': 'FFBFBFBF',
    'XATO': 'FFFFD700',
  };

  for (const row of rows) {
    const r = ws.addRow(row);
    const statusCell = r.getCell('billingStatus');
    const col = STATUS_COLORS[row.billingStatus];
    if (col) {
      statusCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col } };
      statusCell.font = { bold: true, color: { argb: row.billingStatus === "TO'LANMAGAN" ? 'FFFFFFFF' : 'FF000000' } };
    }
    if (row.error) {
      r.getCell('error').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
    }
  }

  // Auto-filter
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: COLS.length } };

  // Summary tab
  const ws2 = wb.addWorksheet('Xulosa');
  ws2.columns = [
    { header: 'Ko\'rsatkich', key: 'k', width: 32 },
    { header: 'Qiymat', key: 'v', width: 20 },
  ];
  const h2 = ws2.getRow(1);
  h2.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  h2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };

  const paid = rows.filter((r) => r.billingStatus === "TO'LANGAN").length;
  const unpaid = rows.filter((r) => r.billingStatus === "TO'LANMAGAN").length;
  const totalMustPay = rows.reduce((s, r) => s + (r.mustPay ?? 0), 0);
  const totalPaid = rows.reduce((s, r) => s + (r.paid ?? 0), 0);

  [
    ['Firma', firmName || 'Barcha'],
    ['Jami invoice', rows.length],
    ["To'langan", paid],
    ["To'lanmagan", unpaid],
    ['Bekor / xato', rows.length - paid - unpaid],
    ["To'lash kerak (jami, so'm)", totalMustPay.toLocaleString('ru-RU')],
    ["To'langan (jami, so'm)", totalPaid.toLocaleString('ru-RU')],
    ['Hisobot sanasi', today()],
  ].forEach(([k, v]) => ws2.addRow({ k, v }));

  await wb.xlsx.writeFile(filePath);
}

function createZip(files: string[], zipPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);
    files.forEach((f) => archive.file(f, { name: path.basename(f) }));
    archive.append(fs.createReadStream(LOG_FILE), { name: 'run.log' });
    archive.finalize();
  });
}

main().catch((e) => {
  log(`FATAL: ${e.message}\n${e.stack}`);
  process.exit(1);
});
