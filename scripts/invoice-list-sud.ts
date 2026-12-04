/**
 * «SUD - invois 22,000.xlsx» formatidagi ro'yxat (snapshot #7 da shu fayl orqali qilingan):
 * har firma alohida varaq, ustunlar: № | Қарздор ФИО | MKO | Код | Почта харажати | Квитанция рақами | PINFL.
 * Код = mijoz kodi — kredit hisob raqamining 10–17-belgilari (14801000760139415001 → 60139415).
 * «Квитанция рақами» to'ldirilgach /konveyer → invoice import bilan yuklanadi.
 *
 *   npx tsx scripts/invoice-list-sud.ts <snapshotId> [summa=22000]
 */
import * as fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { prisma } from '../src/lib/db';

const snapshotId = Number(process.argv[2]);
const amount = Number(process.argv[3] ?? 22000);
const MKO: Record<string, string> = {
  '12842': 'BRIGHT', '06292': 'URBAN', '55890': 'COMMUNITY', '14276': 'FUNDFLOW',
  '31685': 'ZAYMLY', '31734': 'DARROWMAD', '05557': 'MUVAFFAQIYAT',
};
const ORDER = ['12842', '06292', '55890', '14276', '31685', '31734', '05557'];

async function main() {
  if (!Number.isInteger(snapshotId) || snapshotId <= 0) throw new Error('snapshotId kerak');
  const cases = await prisma.arizaCase.findMany({
    where: { snapshotId, receiptNumber: null },
    select: { clientName: true, pinfl: true, firm: { select: { code: true } } },
  });
  const loans = await prisma.loan.findMany({
    where: { snapshotId, pinfl: { in: cases.map((c) => c.pinfl).filter((p): p is string => !!p) } },
    select: { pinfl: true, branchCode: true, account: true },
  });
  const codes = new Map<string, Set<string>>();
  for (const l of loans) {
    if (!l.pinfl || !l.account || l.account.length < 17) continue;
    const k = `${l.branchCode}|${l.pinfl}`;
    const s = codes.get(k) ?? new Set<string>(); s.add(l.account.slice(9, 17)); codes.set(k, s);
  }

  const wb = new ExcelJS.Workbook();
  let total = 0, noCode = 0;
  for (const code of [...ORDER, ...new Set(cases.map((c) => c.firm.code))].filter((v, i, a) => a.indexOf(v) === i)) {
    const list = cases.filter((c) => c.firm.code === code)
      .sort((a, b) => (a.clientName ?? '').localeCompare(b.clientName ?? ''));
    if (!list.length) continue;
    const ws = wb.addWorksheet(MKO[code] ?? code);
    ws.columns = [
      { header: '№', key: 'n', width: 6 }, { header: 'Қарздор ФИО', key: 'name', width: 40 },
      { header: 'MKO', key: 'mko', width: 14 }, { header: 'Код', key: 'kod', width: 12 },
      { header: 'Почта харажати', key: 'amount', width: 15 }, { header: 'Квитанция рақами', key: 'receipt', width: 18 },
      { header: 'PINFL', key: 'pinfl', width: 17 },
    ];
    list.forEach((c, i) => {
      const kod = [...(codes.get(`${code}|${c.pinfl}`) ?? [])].join(', ');
      if (!kod) noCode++;
      ws.addRow({ n: i + 1, name: c.clientName ?? '', mko: MKO[code] ?? code, kod, amount, receipt: '', pinfl: c.pinfl ?? '' });
    });
    ws.getRow(1).font = { bold: true };
    ws.getColumn('receipt').numFmt = '@'; ws.getColumn('pinfl').numFmt = '@'; ws.getColumn('kod').numFmt = '@';
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    total += list.length;
    console.log(`${MKO[code] ?? code}: ${list.length}`);
  }
  const out = path.join(process.cwd(), 'exports', `invoice-template-snap${snapshotId}`);
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, `SUD - invois ${amount.toLocaleString('en-US')} - snapshot${snapshotId}.xlsx`);
  await wb.xlsx.writeFile(file);
  console.log(`JAMI ${total}, kodsiz ${noCode} → ${file}`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
