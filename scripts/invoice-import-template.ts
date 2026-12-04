/**
 * Snapshot ishlari uchun invoice IMPORT shabloni: har firma uchun alohida Excel.
 * «Квитанция рақами» bo'sh — billing'da yaratilgan raqam shu ustunga yoziladi, keyin
 * /konveyer → invoice import bilan yuklanadi (PINFL bo'yicha ishga o'zi biriktiradi).
 *
 *   npx tsx scripts/invoice-import-template.ts <snapshotId> [summa=22000]
 */
import * as fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const archiver = require('archiver') as typeof import('archiver');
import { prisma } from '../src/lib/db';

const snapshotId = Number(process.argv[2]);
const amount = Number(process.argv[3] ?? 22000);
const OUT = path.join(process.cwd(), 'exports', `invoice-template-snap${snapshotId}`);

async function main() {
  if (!Number.isInteger(snapshotId) || snapshotId <= 0) throw new Error('snapshotId kerak');
  fs.mkdirSync(OUT, { recursive: true });
  const cases = await prisma.arizaCase.findMany({
    where: { snapshotId, receiptNumber: null },
    orderBy: [{ firmId: 'asc' }, { id: 'asc' }],
    select: {
      id: true, clientName: true, pinfl: true, kod: true, totalDebt: true,
      firm: { select: { code: true, shortName: true, stir: true } },
      court: { select: { shortName: true, billingCourtId: true } },
    },
  });
  const byFirm = new Map<string, typeof cases>();
  for (const c of cases) { const a = byFirm.get(c.firm.code) ?? []; a.push(c); byFirm.set(c.firm.code, a); }

  const files: string[] = [];
  for (const [code, list] of byFirm) {
    const f = list[0].firm;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Import');
    ws.columns = [
      { header: '№', key: 'n', width: 6 },
      { header: 'Қарздор ФИО', key: 'name', width: 36 },
      { header: 'PINFL', key: 'pinfl', width: 17 },
      { header: 'Код', key: 'kod', width: 14 },
      { header: 'Квитанция рақами', key: 'receipt', width: 18 },
      { header: 'Почта харажати', key: 'amount', width: 15 },
      { header: 'Firma', key: 'firm', width: 26 },
      { header: 'Firma STIR', key: 'stir', width: 13 },
      { header: 'Sud', key: 'court', width: 30 },
      { header: 'Sud ID (billing)', key: 'courtId', width: 14 },
      { header: 'Qarz', key: 'debt', width: 15 },
      { header: 'Case ID', key: 'caseId', width: 9 },
    ];
    list.forEach((c, i) => ws.addRow({
      n: i + 1, name: c.clientName ?? '', pinfl: c.pinfl ?? '', kod: c.kod ?? '', receipt: '', amount,
      firm: f.shortName, stir: (f.stir ?? '').replace(/\D/g, ''), court: c.court?.shortName ?? '',
      courtId: c.court?.billingCourtId ?? '', debt: Number(c.totalDebt), caseId: c.id,
    }));
    ws.getRow(1).font = { bold: true };
    ws.getColumn('pinfl').numFmt = '@';
    ws.getColumn('receipt').numFmt = '@';
    ws.getColumn('receipt').eachCell((cell, r) => { if (r > 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } }; });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const file = path.join(OUT, `${code}_${f.shortName.replace(/\W+/g, '_')}_${list.length}ta.xlsx`);
    await wb.xlsx.writeFile(file);
    files.push(file);
    console.log(`${f.shortName}: ${list.length} -> ${path.basename(file)}`);
  }

  const zip = path.join(OUT, `invoice_import_shablon_snapshot${snapshotId}.zip`);
  await new Promise<void>((res, rej) => {
    const out = fs.createWriteStream(zip); const a = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => res()); a.on('error', rej); a.pipe(out);
    files.forEach((x) => a.file(x, { name: path.basename(x) }));
    void a.finalize();
  });
  console.log(`JAMI ${cases.length} ta ish, ZIP: ${zip}`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
