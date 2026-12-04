// Snapshot ishlariga billing.sud.uz davlat boji invoice — snapshot #7 dagi inv-run.ts (2026-11-07, 2431 ta,
// /app/uploads/tlb-29.09/nm0611) bilan AYNAN bir xil yadro va yozuvlar: getCaptchaToken → createInvoiceRest →
// downloadInvoicePdf; ArizaCase{receiptNumber, invoiceNo, batchId, INVOICE_CREATED} + InvoiceRecord{caseId,
// 'Давлат божи'} + firma bo'yicha InvoiceBatch (farmoyish). Payload sudi = ishning courtId.
// TEZLIK: ketma-ket, har invoice orasida kamida PACE_MS (default 20 s), parallel yo'q.
// Captcha challenge so'rasa — invoice xato sanalmaydi, CAPTCHA_WAIT_MS kutib o'sha ishning o'zi qayta uriladi.
// Firma tugagach: /app/exports/inv-snap<N>/<FIRMA — Sud (N ta)>/ — Farmoyish .docx/.xlsx, Invoyslar/*.pdf, _FIRMA_invoyslar.xlsx, _TAYYOR.
// Qayta ishga tushirsa davom etadi (receiptNumber bor ish o'tkaziladi, firma InvoiceBatch'i state.json'dan).
// To'xtatish: touch /app/exports/inv-snap<N>/inv.stop
//   npx tsx scripts/inv-run-snapshot.ts 8                         → reja (hech narsa yaratmaydi)
//   npx tsx scripts/inv-run-snapshot.ts 8 --amount=22000 --yes    → ishga tushirish (summa majburiy)
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { Court } from '@prisma/client';
import { prisma } from '../src/lib/db';
import { getCaptchaToken, createInvoiceRest, downloadInvoicePdf, buildRestPayload } from '../src/lib/invoice-rest';
import { getBojiAmount } from '../src/lib/konveyer-buxgalter';
import { dueForStage } from '../src/lib/konveyer-sla';
import { buildFarmoyishDocx } from '../src/lib/farmoyish-docx';
import { buildFarmoyishExcel } from '../src/lib/farmoyish-excel';

const SNAPSHOT = Number(process.argv[2]);
const OUT = `/app/exports/inv-snap${SNAPSHOT}`;
const STATE = `${OUT}/state.json`;
const STOP = `${OUT}/inv.stop`;
const PACE_MS = Number(process.env.PACE_MS || 20_000);
const CAPTCHA_WAIT_MS = Number(process.env.CAPTCHA_WAIT_MS || 10 * 60_000);
const HOUR = 3600_000;
const ORDER = ['05557', '31734', '06292', '12842', '55890', '14276', '31685']; // kichigidan kattasiga
const SHORT: Record<string, string> = { '12842': 'BRIGHT', '06292': 'URBAN', '55890': 'COMMUNITY', '05557': 'MUVAFFAQIYAT', '14276': 'FUNDFLOW', '31685': 'ZAYMLY', '31734': 'DARROWMAD' };
const APPLY = process.argv.includes('--yes');
const MAX = Number(process.argv.find((a) => a.startsWith('--max='))?.slice(6) ?? 0);
const AMOUNT = Number(process.argv.find((a) => a.startsWith('--amount='))?.slice(9));
let made = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${m}`);
type State = { batches: Record<string, number>; done: Record<string, boolean> };
const readState = (): State => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { batches: {}, done: {} }; } };
const writeState = (s: State) => fs.writeFileSync(STATE, JSON.stringify(s, null, 1));

let lastStart = 0;
async function pace() {
  const wait = lastStart + PACE_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastStart = Date.now();
}

let lastReport = Date.now();
async function hourly(allIds: number[]) {
  if (Date.now() - lastReport < HOUR) return;
  lastReport = Date.now();
  const rows = await prisma.arizaCase.groupBy({ by: ['firmId'], where: { id: { in: allIds }, receiptNumber: { not: null } }, _count: { _all: true } });
  const firms = new Map((await prisma.firm.findMany({ select: { id: true, code: true } })).map((f) => [f.id, f.code]));
  const done = rows.reduce((s, r) => s + r._count._all, 0);
  log(`── SOATLIK HISOBOT: ${done}/${allIds.length} · ${rows.map((r) => `${SHORT[firms.get(r.firmId) ?? ''] ?? r.firmId} ${r._count._all}`).join(', ')}`);
}

// Captcha challenge — o'tkazib yubormaymiz va xato sanamaymiz: ochilguncha kutamiz.
async function tokenWhenOpen(allIds: number[]): Promise<string | null> {
  let waited = false;
  for (;;) {
    if (fs.existsSync(STOP)) return null;
    try {
      const t = await getCaptchaToken();
      if (waited) log('  captcha ochildi — davom');
      return t;
    } catch (e) {
      const msg = String((e as Error).message);
      if (!/challenge/i.test(msg)) throw e;
      if (!waited) log(`  captcha tekshiruv talab qilyapti — har ${CAPTCHA_WAIT_MS / 60000} daqiqada qayta tekshiriladi`);
      waited = true;
      await sleep(CAPTCHA_WAIT_MS);
      await hourly(allIds);
    }
  }
}

async function main() {
  if (!Number.isInteger(SNAPSHOT) || SNAPSHOT <= 0) throw new Error('snapshotId kerak');
  fs.mkdirSync(OUT, { recursive: true });
  const cases = await prisma.arizaCase.findMany({
    where: { snapshotId: SNAPSHOT },
    select: { id: true, firmId: true, courtId: true, receiptNumber: true, firm: { select: { code: true } } },
    orderBy: { id: 'asc' },
  });
  const allIds = cases.map((c) => c.id);
  const amount = Number.isFinite(AMOUNT) && AMOUNT > 0 ? Math.round(AMOUNT) : await getBojiAmount();
  if (APPLY && !(Number.isFinite(AMOUNT) && AMOUNT > 0)) throw new Error('--amount=<summa> berilmadi — toʻxtatildi');
  const courts = new Map<number, Court>((await prisma.court.findMany()).map((c) => [c.id, c]));
  log(`snapshot #${SNAPSHOT} · ishlar ${cases.length} · boji ${amount} · tezlik 1 ta / ${PACE_MS / 1000}s`);
  for (const code of ORDER) {
    const mine = cases.filter((c) => c.firm.code === code);
    const left = mine.filter((c) => !c.receiptNumber).length;
    log(`  ${SHORT[code]}: ${mine.length} ta · invoice yoʻq ${left} · ~${Math.round((left * PACE_MS) / 60000)} daqiqa`);
  }
  for (const cid of [...new Set(cases.map((c) => c.courtId))]) {
    const ct = courts.get(cid ?? 0); const f = await prisma.firm.findUniqueOrThrow({ where: { id: cases.find((c) => c.courtId === cid)!.firmId } });
    const p = buildRestPayload(f, { amount, courtId: ct?.billingCourtId, courtType: ct?.courtType });
    log(`  sud #${cid} ${ct?.shortName}: billing courtId=${p.courtId} courtType=${p.courtType} · ishlar ${cases.filter((c) => c.courtId === cid).length}`);
  }
  const extra = [...new Set(cases.map((c) => c.firm.code))].filter((c) => !ORDER.includes(c));
  if (extra.length) log(`  ! ORDER'da yo'q firmalar: ${extra.join(', ')} — ular o'tkaziladi`);
  if (!APPLY) return;

  const state = readState();
  const dueAt = await dueForStage('INVOICE_CREATED', new Date());
  for (const code of ORDER) {
    const firmCases = cases.filter((c) => c.firm.code === code);
    if (!firmCases.length || state.done[code]) continue;
    const firm = await prisma.firm.findUniqueOrThrow({ where: { id: firmCases[0].firmId } });
    const courtName = courts.get(firmCases[0].courtId ?? 0)?.shortName ?? null;
    let batchId = state.batches[code];
    if (!batchId) {
      batchId = (await prisma.invoiceBatch.create({ data: { firmId: firm.id, court: courtName, requestedCount: firmCases.length, createdCount: 0, status: 'GENERATING' } })).id;
      state.batches[code] = batchId; writeState(state);
    }
    log(`▶ ${SHORT[code]} — InvoiceBatch #${batchId}`);
    for (let pass = 1; pass <= 3; pass++) {
      const todo = await prisma.arizaCase.findMany({ where: { id: { in: firmCases.map((c) => c.id) }, receiptNumber: null }, select: { id: true, courtId: true }, orderBy: { id: 'asc' } });
      if (!todo.length) break;
      if (pass > 1) log(`  ${SHORT[code]}: ${pass}-oʻtish — qolgan ${todo.length} ta`);
      let ok = 0, fail = 0;
      for (const c of todo) {
        if (fs.existsSync(STOP)) { log('■ inv.stop — toʻxtatildi (qayta ishga tushirsa davom etadi)'); return; }
        await hourly(allIds);
        const court = courts.get(c.courtId ?? 0);
        if (!court || !/^\d+$/.test(court.billingCourtId)) { log(`  ! ish #${c.id}: sudi yoʻq — oʻtkazildi`); fail++; continue; }
        const payload = buildRestPayload(firm, { amount, courtId: court.billingCourtId, courtType: court.courtType });
        let invoiceNo: string | null = null;
        for (let a = 1; a <= 3 && !invoiceNo; a++) {
          await pace();
          try {
            const token = await tokenWhenOpen(allIds);
            if (!token) { log('■ inv.stop — toʻxtatildi'); return; }
            invoiceNo = await createInvoiceRest(token, payload);
          } catch (e) { log(`  ! ish #${c.id} urinish ${a}: ${String((e as Error).message).slice(0, 140)}`); }
        }
        if (!invoiceNo) { fail++; continue; }
        // MINT bo'ldi — bundan keyin qayta yaratilmaydi.
        let pdfPath: string | null = null;
        try { pdfPath = await downloadInvoicePdf(invoiceNo); } catch { /* raqam bor; PDF keyin olinadi */ }
        try {
          await prisma.$transaction(async (tx) => {
            const claimed = await tx.arizaCase.updateMany({
              where: { id: c.id, receiptNumber: null },
              data: { receiptNumber: invoiceNo!, invoiceNo: invoiceNo!, batchId, stage: 'INVOICE_CREATED', stageEnteredAt: new Date(), dueAt },
            });
            await tx.invoiceRecord.upsert({
              where: { invoiceNo: invoiceNo! },
              update: { pdfPath: pdfPath ?? undefined, caseId: claimed.count > 0 ? c.id : null },
              create: { invoiceNo: invoiceNo!, firmId: firm.id, caseId: claimed.count > 0 ? c.id : null, paymentType: 'Давлат божи', amount, courtType: payload.courtType, courtRegion: '', court: payload.courtId, pdfPath: pdfPath ?? undefined, status: 'CREATED' },
            });
          });
        } catch (e) {
          log(`  !! ish #${c.id}: invoice ${invoiceNo} YARATILDI, lekin bazaga yozilmadi — ${String((e as Error).message).slice(0, 120)}`);
          fs.appendFileSync(`${OUT}/inv-orphans.txt`, `${c.id}\t${invoiceNo}\n`);
        }
        ok++;
        if (MAX && ++made >= MAX) { log(`■ --max=${MAX} — toʻxtatildi (invoice ${invoiceNo})`); return; }
        const n = await prisma.arizaCase.count({ where: { batchId } });
        if (ok % 10 === 0) log(`  ${SHORT[code]}: ${n}/${firmCases.length} (shu oʻtishda +${ok}, xato ${fail})`);
        await prisma.invoiceBatch.update({ where: { id: batchId }, data: { createdCount: n } }).catch(() => {});
      }
    }
    await finishFirm(code, batchId, firmCases.length);
    state.done[code] = true; writeState(state);
  }
  log('✔ HAMMA FIRMALAR TUGADI');
}

async function finishFirm(code: string, batchId: number, total: number) {
  const rows = await prisma.arizaCase.findMany({
    where: { batchId }, orderBy: { clientName: 'asc' },
    select: { id: true, clientName: true, pinfl: true, receiptNumber: true, court: { select: { shortName: true } } },
  });
  const missing = total - rows.length;
  await prisma.invoiceBatch.update({ where: { id: batchId }, data: { createdCount: rows.length, status: missing ? 'FAILED' : 'DONE' } });
  const courtShort = (rows[0]?.court?.shortName ?? '').replace(' tumanlararo sudi', ' sudi');
  const dir = path.join(OUT, `${SHORT[code]} — ${courtShort} (${rows.length} ta)`);
  fs.mkdirSync(path.join(dir, 'Invoyslar'), { recursive: true });
  const docx = await buildFarmoyishDocx(batchId); fs.writeFileSync(path.join(dir, docx.fileName), docx.buffer);
  const xlsx = await buildFarmoyishExcel(batchId); fs.writeFileSync(path.join(dir, xlsx.fileName), xlsx.buffer);
  const recs = new Map((await prisma.invoiceRecord.findMany({ where: { invoiceNo: { in: rows.map((r) => r.receiptNumber!) } }, select: { invoiceNo: true, pdfPath: true, amount: true, court: true } })).map((r) => [r.invoiceNo, r]));
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(SHORT[code]);
  ws.columns = [{ header: '№', key: 'n', width: 6 }, { header: 'F.I.Sh', key: 'fio', width: 38 }, { header: 'PINFL', key: 'pinfl', width: 16 }, { header: 'Invoice raqami', key: 'inv', width: 16 },
    { header: 'Summa', key: 'sum', width: 10, style: { numFmt: '#,##0' } }, { header: 'Sud', key: 'court', width: 28 }, { header: 'Billing sud id', key: 'cid', width: 9 }, { header: 'PDF', key: 'pdf', width: 8 }, { header: 'Ish ID', key: 'id', width: 8 }];
  let pdfs = 0;
  rows.forEach((r, i) => {
    const rec = recs.get(r.receiptNumber!);
    let has = false;
    if (rec?.pdfPath) { try { fs.copyFileSync(path.join('/app', rec.pdfPath), path.join(dir, 'Invoyslar', `${String(i + 1).padStart(3, '0')} ${r.receiptNumber} ${(r.clientName ?? '').slice(0, 60)}.pdf`)); has = true; pdfs++; } catch { /* yo'q */ } }
    ws.addRow({ n: i + 1, fio: r.clientName, pinfl: r.pinfl, inv: r.receiptNumber, sum: Number(rec?.amount ?? 0), court: r.court?.shortName, cid: rec?.court, pdf: has ? 'bor' : 'YOʻQ', id: r.id });
  });
  ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }];
  await wb.xlsx.writeFile(path.join(dir, `_${SHORT[code]}_invoyslar.xlsx`));
  fs.writeFileSync(path.join(dir, '_TAYYOR'), `${rows.length}/${total} invoice · PDF ${pdfs} · ${new Date().toISOString()}\n`);
  log(`✔ ${SHORT[code]}: ${rows.length}/${total} invoice · PDF ${pdfs} · farmoyish tayyor → ${dir}`);
}

main().catch((e) => { log(`✗ ${String((e as Error)?.stack ?? e).slice(0, 400)}`); process.exitCode = 1; }).finally(() => prisma.$disconnect());
