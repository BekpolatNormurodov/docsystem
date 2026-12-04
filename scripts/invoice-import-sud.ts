/**
 * To'ldirilgan «SUD - invois 22,000» faylini (har firma alohida varaq) importga yuklaydi:
 * har varaqni alohida xlsx qilib, importInvoicesFromXlsx'ga o'sha firma + snapshot bilan beradi.
 * Default — faqat ko'rib chiqish (preview); --apply bo'lsa bazaga yozadi.
 *
 *   npx tsx scripts/invoice-import-sud.ts <fayl.xlsx> <snapshotId> [--apply]
 */
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { prisma } from '../src/lib/db';
import { importInvoicesFromXlsx } from '../src/lib/invoice-import';

const MKO_CODE: Record<string, string> = {
  BRIGHT: '12842', URBAN: '06292', COMMUNITY: '55890', FUNDFLOW: '14276',
  ZAYMLY: '31685', DARROWMAD: '31734', MUVAFFAQIYAT: '05557',
};

async function main() {
  const [file, snap] = process.argv.slice(2);
  const snapshotId = Number(snap);
  const apply = process.argv.includes('--apply');
  if (!file || !fs.existsSync(file) || !Number.isInteger(snapshotId)) throw new Error('fayl va snapshotId kerak');

  const src = new ExcelJS.Workbook();
  await src.xlsx.readFile(file);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'invimp-'));
  let tot = { rows: 0, assign: 0, notFound: 0, ambiguous: 0, already: 0, assigned: 0 };

  for (const ws of src.worksheets) {
    const key = ws.name.trim().toUpperCase().split(/\s+/)[0];
    const code = MKO_CODE[key];
    if (!code) { console.log(`⚠ «${ws.name}» varag'i firmaga mos emas — o'tkazildi`); continue; }
    const firm = await prisma.firm.findUnique({ where: { code }, select: { id: true, shortName: true } });
    if (!firm) { console.log(`⚠ ${code} firma topilmadi`); continue; }

    const one = new ExcelJS.Workbook();
    const out = one.addWorksheet(ws.name);
    ws.eachRow({ includeEmpty: false }, (r, n) => {
      out.getRow(n).values = (r.values as unknown[]).map((v) => (v && typeof v === 'object' && 'text' in (v as object) ? (v as { text: string }).text : v)) as ExcelJS.CellValue[];
    });
    const part = path.join(tmp, `${code}.xlsx`);
    await one.xlsx.writeFile(part);

    const r = await importInvoicesFromXlsx(part, { snapshotId, firmId: firm.id, apply });
    tot = { rows: tot.rows + r.totalRows, assign: tot.assign + r.willAssign, notFound: tot.notFound + r.notFound, ambiguous: tot.ambiguous + r.ambiguous, already: tot.already + r.alreadyHas, assigned: tot.assigned + r.assigned };
    console.log(`${ws.name}: raqamli qator ${r.totalRows}, biriktiriladi ${r.willAssign}${apply ? `, biriktirildi ${r.assigned}` : ''}, topilmadi ${r.notFound}, noaniq ${r.ambiguous}, allaqachon bor ${r.alreadyHas}`);
    if (r.notFoundSamples.length) console.log(`   topilmaganlar: ${r.notFoundSamples.slice(0, 5).join('; ')}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${apply ? 'IMPORT' : 'PREVIEW'} JAMI: qator ${tot.rows}, biriktiriladi ${tot.assign}${apply ? `, biriktirildi ${tot.assigned}` : ''}, topilmadi ${tot.notFound}, noaniq ${tot.ambiguous}, allaqachon ${tot.already}`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
