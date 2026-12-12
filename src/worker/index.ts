import 'dotenv/config';
import { installEgress } from '../lib/egress';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../lib/db';
import { runJobById } from '../lib/job-runner';
import { firmsDueForSync, syncFirm, AUTO_EVERY_MS } from '../lib/billing-check/sync';
import { FIRMS } from '../lib/firms';
import { getStoredCabinetSession } from '../lib/cabinet/session';
import { ingestCabinetDetails } from '../lib/cabinet/detail-ingest';
import {
  runJudgeSync, readJudgeState, writeJudgeState, requestJudgeSync,
  JUDGE_SYNC_REQUEST, JUDGE_SYNC_STOP, JUDGE_SCHEDULE_MS,
} from '../lib/cabinet/judge-sync';
import { ingestCabinetStatuses } from '../lib/cabinet/status-ingest';
import { SessionExpiredError } from '../lib/session-store';
import { autoResumeTick } from '../lib/court-auto-resume';
import { draftAutoTick } from '../lib/court-draft-auto';
import { recoverInterruptedSendJob, sweepOrphanSending, isSendInFlight, requestSendShutdown } from '../lib/court-send-suits';
import { syncCourtOutcomes, resetDeclinedForResend } from '../lib/cabinet/outcome-sync';
import { getStoredHippoSession } from '../lib/hippo/session';
import { ingestHippoStatuses } from '../lib/hippo/status-ingest';
import { attachTalabnomaReceipts } from '../lib/hippo/attach-receipts';
import { refreshDeliveredReceipts } from '../lib/hippo/refresh-delivered-receipts';
import { attachTalabnomaLetters, backfillTalabnomaDates } from '../lib/hippo/attach-letters';
import { reconcileTraceAgainstLive } from '../lib/hippo/talabnoma-trace';
import { liveRegistryIds } from '../lib/hippo/xat';
import { resumeMibRunsOnBoot, startMibRun, isMibRunActive } from '../lib/mib/run';

// Standalone background worker. Runs in its own process (a Docker container in production) and is the
// ONLY executor of the heavy document jobs when the web app runs with JOB_MODE=worker. It polls the
// Job table, atomically claims one PENDING job at a time, and runs it to completion via the shared
// runJobById() — the exact same code path the web process uses inline. Chromium (playwright) lives
// here, off the request server.
//
// Only PACKET/COURT_SUBMIT/OFERTA/TALABNOMA are claimed. IMPORT stays on the web process (it needs the just-
// uploaded temp file in ./uploads); the worker never touches it.
// COURT_SUBMIT bu ro'yxatda EMAS — u o'z siklida ishlaydi (pastda courtSubmitLoop).
// Sabab: sud partiyasi soatlab davom etadi (100 ta ish × ~45s), doc-navbat esa bir vaqtda
// BITTA job bajaradi. 2026-09-07 da operator ZIP so'radi va u sud partiyasi orqasida
// «0/100» bo'lib bir soat kutdi. ZIP/oferta/talabnoma portalga tegmaydi — ular sud
// partiyasini kutishi mantiqsiz.
const DOC_TYPES = ['PACKET', 'OFERTA', 'TALABNOMA', 'TALABNOMA_FORM'] as const;
const POLL_MS = 2000;
// A RUNNING doc-job whose progress hasn't advanced in this long is treated as orphaned (its worker
// died). Job.updatedAt is only bumped once per CONCURRENCY-sized render batch, so this MUST stay well
// above the worst-case gap between those per-batch writes — otherwise a slow-but-live batch under
// chromium contention could be mistaken for a dead worker. Run ONE worker instance (see WORKER.md):
// with a single worker the startup sweep only ever sees genuinely-orphaned jobs (this worker holds
// none yet); a second concurrent instance is the only way a live job could be wrongly failed, and the
// Docker service pins container_name so an accidental `--scale worker=2` errors out.
const STALE_MS = 15 * 60_000;

// MAC_TUNNEL=true bo'lsa barcha tashqi so'rovlar Mac internetidan — sikllar boshlanishidan OLDIN.
installEgress();

let stopping = false;

/**
 * STARTDA TARTIB: tiklash sweep'i TUGAMAGUNCHA hech bir sikl yangi ish OLMAYDI.
 *
 * MUAMMO (2026-09-08, kod ko'rigi): sikllar modul yuklanganda `void courtSubmitLoop()` bilan
 * boshlanadi, tiklash esa `loop()` ichida — ya'ni sud sikli birinchi so'rovini sweep'dan
 * OLDIN yuboradi. Natijada poyga: sud sikli #250 ni PENDING→RUNNING qilib yuborishni
 * boshlaydi, bir zumdan keyin `resetInterruptedCourtJobs` uni RUNNING ko'rib
 * «Uzilib qoldi (4/185) — worker qayta ishga tushdi» deb FAILED qiladi va HALI YUBORILAYOTGAN
 * ishlarning kunlik limitini bo'shatadi. Partiya esa aslida ketaveradi: operator tirik
 * partiyani «yiqilgan» deb ko'radi, sud limiti hisobi esa yolg'on bo'lib qoladi.
 *
 * Xuddi shu poyga hujjat yo'lagida ham bor: `resumeInterruptedDocJobs` endigina olingan
 * PACKET job'ining chala ZIP'ini o'chirib, uni PENDING/progress 0 ga qaytaradi — shunda
 * bitta job IKKI marta parallel render bo'lishi mumkin. Shuning uchun ikkala sikl ham
 * shu va'daning ochilishini kutadi.
 */
/** Ayni damda portalga ish yuborayotgan partiya (bo'lmasa null) — chiqishdan oldin kutiladi. */
let busyCourtJobId: number | null = null;

let markRecoveryDone!: () => void;
const recoveryDone = new Promise<void>((resolve) => {
  markRecoveryDone = resolve;
});

// Atomically claim the oldest PENDING doc-job: flip PENDING→RUNNING and only proceed if THIS update
// won the row (count === 1). Guards against two workers grabbing the same job.
/**
 * TEZ YO'LAK chegarasi — shuncha yoki undan kam hujjatli ish «interaktiv» hisoblanadi.
 *
 * Nega kerak: doc-navbat BITTA ish bajaradi. 616 mijozlik ZIP ~10 daqiqa ketadi va shu
 * vaqtda boshqa yurist bitta mijozning hujjatini yuklamoqchi bo'lsa, uning so'rovi
 * navbatda kutib `awaitJob` chegarasiga (280 s) urilardi va 504 qaytardi — garchi uning
 * ishi 2 soniyalik bo'lsa ham. Endi kichik ishlar uchun alohida yo'lak bor.
 */
const QUICK_MAX_TOTAL = 5;

async function claimNext(opts: { maxTotal?: number } = {}): Promise<number | null> {
  const job = await prisma.job.findFirst({
    where: {
      status: 'PENDING',
      type: { in: DOC_TYPES as unknown as string[] },
      ...(opts.maxTotal != null ? { total: { lte: opts.maxTotal } } : {}),
    },
    // FIX 2 (queue priority): smallest job first (total = doc count), then oldest. A quick interactive
    // single-case download (total 1) must not wait behind a huge bulk batch (total ~1671) queued just
    // before it — that starvation is what times out the route's awaitJob. Ties break by createdAt (FIFO).
    // NB: a bulk job ALREADY RUNNING can't be preempted; this only reorders what's still PENDING.
    orderBy: [{ total: 'asc' }, { createdAt: 'asc' }],
    select: { id: true },
  });
  if (!job) return null;
  const claimed = await prisma.job.updateMany({ where: { id: job.id, status: 'PENDING' }, data: { status: 'RUNNING' } });
  return claimed.count > 0 ? job.id : null; // lost the race → caller retries next tick
}

/**
 * ZIP/hujjat job'i worker bilan birga o'ladi — startda uni DARHOL hal qilamiz.
 *
 * MUAMMO (2026-09-07, operator: «zip 0/100 deyabdi»): worker qayta ishga tushdi va PACKET
 * job #224 bazada RUNNING 24/100 bo'lib qoldi. Uni hech kim davom ettirmadi va hech kim
 * yiqilgan deb ham belgilamadi: `failStaleOrphans` faqat updatedAt STALE_MS (15 daqiqa)
 * dan eski job'ni oladi, bu esa endigina uzilgan job uchun to'g'ri kelmaydi. Natijada
 * operator ~20 daqiqa qimirlamaydigan «24/100» ga qarab o'tirdi, keyin job jimgina
 * FAILED bo'ldi va ZIP butunlay yo'qoldi.
 *
 * Worker BITTA nusxada ishlaydi (compose'da container_name pinlangan), ya'ni worker
 * endigina ko'tarilgan paytda RUNNING turgan hujjat job'i TIRIK BO'LISHI MUMKIN EMAS.
 * Shuning uchun:
 *   • yarim yozilgan arxiv o'chiriladi (37 MB chala ZIP diskda qolib ketgandi);
 *   • job PENDING'ga qaytariladi va o'zi qaytadan boshlanadi — ZIP faqat qayta render,
 *     u tashqi tizimga hech narsa yubormaydi, shuning uchun takrorlash xavfsiz;
 *   • lekin CHEKSIZ emas: job worker'ni ikki marta yiqitgan bo'lsa (yoki deploy ketma-ket
 *     kelsa) uchinchisida FAILED bo'ladi. Aks holda «har startda 616 ta mijozni qaytadan
 *     render qilish» tsikliga tushib qolish mumkin.
 */
const MAX_AUTO_RESTARTS = 2;
const EXPORTS_DIR = path.join(process.cwd(), 'exports');

async function resumeInterruptedDocJobs(): Promise<void> {
  const jobs = await prisma.job.findMany({
    where: { status: 'RUNNING', type: { in: DOC_TYPES as unknown as string[] } },
    select: { id: true, type: true, progress: true, total: true, params: true },
  });
  if (jobs.length === 0) return;
  let resumed = 0;
  let failed = 0;
  for (const j of jobs) {
    // Chala arxiv — bu job qaytadan boshlanadi yoki yiqiladi; ikkala holatda ham u keraksiz.
    await fsp.rm(path.join(EXPORTS_DIR, `${j.id}.zip`), { force: true }).catch(() => {});
    const p = (j.params ?? {}) as Record<string, unknown>;
    const tries = Number(p.autoRestarts ?? 0);
    if (tries >= MAX_AUTO_RESTARTS) {
      await prisma.job.update({
        where: { id: j.id },
        data: {
          status: 'FAILED',
          message: `Uzilib qoldi (${j.progress}/${j.total}) va ${MAX_AUTO_RESTARTS} marta avtomatik qayta boshlangan — to'xtatildi. Qaytadan bosing.`,
        },
      });
      failed++;
    } else {
      await prisma.job.update({
        where: { id: j.id },
        data: {
          status: 'PENDING',
          progress: 0,
          resultPath: null,
          message: `Uzilib qoldi (${j.progress}/${j.total}) — avtomatik qaytadan boshlanmoqda.`,
          params: { ...p, autoRestarts: tries + 1 },
        },
      });
      resumed++;
    }
  }
  console.log(`[worker] uzilgan hujjat job'lari: ${resumed} ta qaytadan boshlanadi, ${failed} ta to'xtatildi`);
}

/**
 * Har qanday turdagi ABADIY «RUNNING» job'ni yopish.
 *
 * `failStaleOrphans` faqat worker o'zi bajaradigan turlarni ko'radi. Web jarayonida inline
 * ketadigan turlar (MIB_RUN va h.k.) esa jarayon o'lsa MANGU RUNNING bo'lib qoladi:
 * 2026-09-07 da bazada 17 KUN oldingi 6 ta MIB_RUN «ketyapti» bo'lib turgan edi va
 * jurnalда ish hamon davom etayotgandek ko'rinardi.
 *
 * Chegara ataylab juda katta (6 soat): bu yerda maqsad tirik ishni to'xtatish emas, faqat
 * aniq o'lganini yopish. Hech bir job 6 soat davom etmaydi.
 */
const DEAD_MS = 6 * 60 * 60_000;

async function failLongDeadJobs(): Promise<void> {
  const res = await prisma.job.updateMany({
    where: { status: 'RUNNING', updatedAt: { lt: new Date(Date.now() - DEAD_MS) } },
    data: { status: 'FAILED', message: 'Jarayon uzilgan — bu job tugamagan holda qolib ketgan.' },
  });
  if (res.count > 0) console.log(`[worker] ${res.count} ta abadiy «ketyapti» job yopildi`);
}

// One-time, at startup: a doc-job left RUNNING with no fresh progress (updatedAt older than STALE_MS)
// has no live worker — it was orphaned by a crashed/killed worker or an old inline run the dev server
// abandoned. Mark it FAILED (not PENDING): these jobs restart from scratch anyway, and silently
// re-running a huge abandoned batch (e.g. a 1671-case packet) on every worker start is surprising and
// expensive. The user re-triggers from the UI if they still want the output. A genuinely in-flight job
// updates its progress per batch, so it is never this stale and is left alone.
async function failStaleOrphans(): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_MS);
  const res = await prisma.job.updateMany({
    where: { status: 'RUNNING', type: { in: DOC_TYPES as unknown as string[] }, updatedAt: { lt: cutoff } },
    data: { status: 'FAILED', message: 'Ishchi jarayon uzilgan — bu job yarim yoʻlda toʻxtagan. Qayta ishga tushiring.' },
  });
  if (res.count > 0) console.log(`[worker] marked ${res.count} orphaned RUNNING job(s) FAILED`);
}

/**
 * Sudga yuborish partiyasi worker qayta ishga tushganda TIRIK QOLMAYDI — uni davom ettirish
 * mantig'i yo'q, jarayon o'lgach ish shunchaki to'xtaydi. Umumiy orphan sweep esa 15 daqiqa
 * kutadi (STALE_MS), ya'ni shu vaqt davomida UI «Yuborilmoqda» deb YOLG'ON ko'rsatib turadi
 * va operator kutib o'tiraveradi (2026-09-07: deploy partiyani uzdi, job 15 daqiqa RUNNING
 * bo'lib qoldi).
 *
 * Shuning uchun startda COURT_SUBMIT joblari DARHOL yakunlanadi. Ishlarning o'zi yo'qolmaydi:
 * CourtQueueItem'dagi PENDING qatorlar joyida qoladi va operator qayta bosganda aynan shu
 * joydan davom etadi (caseId unique — takror yuborilmaydi). RUNNING qolgan bitta ish ham
 * PENDING'ga qaytariladi: uning taqdiri nomaʼlum, lekin idempotentlik uni himoya qiladi.
 */
async function resetInterruptedCourtJobs(): Promise<void> {
  // 1) Kunlik limitni MOSLASHTIRISH — jobdan mustaqil.
  //
  // `consumeCourtSend` partiya boshlanishida har bir ishga courtSentAt yozadi (limit sanog'i).
  // Ish yuborilmasa bu yozuv qolib ketadi va sud limiti «to'lib» ko'rinadi: 2026-09-07 da
  // Uchtepa «101/200 ishlatilgan» deb turdi, aslida atigi 2 ta ish ketgan edi.
  //
  // Shuning uchun har startda solishtiramiz: navbatda TUGAMAGAN (PENDING/FAILED) va bosqichi
  // sudda BO'LMAGAN ishlarning courtSentAt'i tozalanadi. Haqiqatan yuborilganlar (DONE yoki
  // stage=COURT_SUBMITTED) tegilmaydi — ular limitni haqli ravishda band qiladi.
  //
  // 2026-09-19: «Sudga o'tkazish» (sendSuits) ishlari bu yerda TEGILMAYDI, agar ular SENDING/CHECK
  // bo'lsa — PUT portalga ketgan-ketmagani noma'lum, ya'ni ish sudda bo'lishi mumkin va uning limiti
  // haqli band. Ularning navbat yozuvi (suit-tayyorlashdan qolgan) FAILED bo'lishi mumkin, shuning
  // uchun faqat navbat holatiga qarab bo'shatish ularni noto'g'ri ozod qilardi.
  const stale = (await prisma.courtQueueItem.findMany({
    where: {
      state: { in: ['PENDING', 'FAILED'] },
      case: { courtSentAt: { not: null }, stage: { not: 'COURT_SUBMITTED' } },
    },
    select: { caseId: true, case: { select: { meta: true } } },
  })).filter((x) => !isSendInFlight(x.case?.meta));
  if (stale.length) {
    await prisma.arizaCase.updateMany({ where: { id: { in: stale.map((x) => x.caseId) } }, data: { courtSentAt: null } });
    console.log(`[worker] ${stale.length} ta yuborilmagan ishning kunlik limiti bo'shatildi`);
  }

  // 2) OSILIB QOLGAN «RUNNING» NAVBAT YOZUVLARI — jobdan MUSTAQIL.
  //
  // Sudga yuborish partiyasi jarayon bilan birga o'ladi, ya'ni worker endigina ishga
  // tushgan paytda birorta ish HAQIQATAN «ketayotgan» bo'lishi mumkin emas. Ilgari bu
  // tozalash `jobs.length === 0` sharti ortida edi: job allaqachon FAILED bo'lib, faqat
  // navbat yozuvi RUNNING bo'lib qolgan holatda u UMUMAN ishlamasdi. Natijada sahifa
  // yashil puls bilan «Yuborilmoqda» deb turar, ish esa hech qachon davom etmasdi —
  // `resume` faqat PENDING yozuvlarni oladi, ya'ni o'sha ish navbatdan tushib qolardi.
  //
  // LEKIN HAMMASINI EMAS. Ish `save-suit` dan O'TIB, `send-to-court` da uzilgan bo'lishi
  // mumkin — bunda ADOLAT'da da'vo ALLAQACHON yaratilgan. Uni «navbatda» deb qaytarish
  // AYNI ODAMGA IKKINCHI da'vo ochadi, ya'ni qaytarib bo'lmaydigan zarar. Shuning uchun
  // faqat portalda IZI YO'Q ishlar qaytariladi: sud ish raqami ham, `courtCaseId` ham
  // yozilmagan. Izi borlari FAILED bo'lib qoladi va operator ularni qo'lda tekshiradi.
  const risky = await prisma.courtQueueItem.findMany({
    where: {
      state: 'RUNNING',
      OR: [{ caseNumber: { not: null } }, { case: { courtCaseId: { not: null } } }],
    },
    select: { id: true, caseId: true },
  });
  if (risky.length) {
    await prisma.courtQueueItem.updateMany({
      where: { id: { in: risky.map((r) => r.id) } },
      data: {
        state: 'FAILED',
        step: null,
        lastError: 'Worker uzilganda ADOLAT\'da ish allaqachon yaratilgan edi — qayta yuborilmaydi '
          + '(ikkinchi da\'vo xavfi). Portalda holatini qo\'lda tekshiring.',
      },
    });
    console.warn(`[worker] ${risky.length} ta uzilgan ish ADOLAT'da izi borligi uchun QAYTA YUBORILMAYDI (case: ${risky.map((r) => r.caseId).join(', ')})`);
  }
  const zombie = await prisma.courtQueueItem.updateMany({
    where: { state: 'RUNNING' },
    data: { state: 'PENDING', step: null },
  });
  if (zombie.count > 0) {
    console.log(`[worker] ${zombie.count} ta osilib qolgan «ketyapti» yozuvi navbatga qaytarildi`);
  }

  const allJobs = await prisma.job.findMany({ where: { status: 'RUNNING', type: 'COURT_SUBMIT' }, select: { id: true, progress: true, total: true, params: true } });

  // «SUDGA O'TKAZISH» partiyalari (params.sendSuits) — O'Z tiklash yo'li (2026-09-19). Ular
  // CourtQueueItem ishlatmaydi (holat ArizaCase.meta.courtSend'da), avto-davom ettirilmaydi (inson
  // tasdig'i o'sha partiya uchun edi), SENDING'dagi ish CHECK bo'ladi (PUT natijasi noma'lum —
  // limit saqlanadi), yuborilganlarga (courtCaseId) tegilmaydi. Pastdagi umumiy xabar «qaytadan
  // bosing, takrorlanmaydi» ular uchun noto'g'ri bo'lardi.
  const isSend = (j: { params: unknown }) => (j.params as { sendSuits?: boolean } | null)?.sendSuits === true;
  for (const j of allJobs.filter(isSend)) {
    try {
      const r = await recoverInterruptedSendJob(j.id);
      console.warn(`[worker] uzilgan sudga-o'tkazish partiyasi #${j.id}: ${r.check} ta ish «tekshirish kerak», ${r.released} ta limit bo'shatildi`);
    } catch (e) {
      console.error(`[worker] sudga-o'tkazish partiyasi #${j.id} tiklash xatosi`, e);
    }
  }
  // Job'i yopilgan, lekin SENDING'da qolib ketgan ishlar (yakuniy yozuv yiqilgan) → CHECK.
  try {
    const n = await sweepOrphanSending();
    if (n) console.warn(`[worker] ${n} ta «yuborilmoqda»da qolgan ish «tekshirish kerak» qilindi`);
  } catch (e) {
    console.error('[worker] SENDING sweep xatosi', e);
  }

  const jobs = allJobs.filter((j) => !isSend(j));
  if (jobs.length === 0) return;
  for (const j of jobs) {
    await prisma.job.update({
      where: { id: j.id },
      data: {
        status: 'FAILED',
        message: `Uzilib qoldi (${j.progress}/${j.total} yuborilgan) — worker qayta ishga tushdi. Qolganini yuborish uchun qaytadan bosing, takrorlanmaydi.`,
      },
    });
  }
  // Kunlik limitni qaytaramiz: partiya boshlanishida har bir ishga courtSentAt yozilgan,
  // lekin ular yuborilmadi. Aks holda sud limiti yuborilmagan ishlar bilan «to'lib» qoladi.
  const stuck = await prisma.courtQueueItem.findMany({
    where: { jobId: { in: jobs.map((j) => j.id) }, state: { in: ['PENDING', 'FAILED'] } },
    select: { caseId: true },
  });
  if (stuck.length) {
    await prisma.arizaCase.updateMany({ where: { id: { in: stuck.map((x) => x.caseId) } }, data: { courtSentAt: null } });
  }
  console.log(`[worker] ${jobs.length} ta uzilgan sud partiyasi yakunlandi, ${stuck.length} ta limit bo'shatildi`);
}

// FIX 4: how often the idle poll loop re-runs the orphan sweep (~5 min). The startup sweep alone misses
// a job left RUNNING by a mid-render restart: at boot it is younger than STALE_MS and thus skipped, and
// nothing rechecks it afterward. Re-sweeping on idle eventually fails it once it ages past STALE_MS.
const ORPHAN_SWEEP_MS = 5 * 60_000;

async function loop(): Promise<void> {
  console.log('[worker] started — polling PENDING PACKET/OFERTA/TALABNOMA jobs every', POLL_MS, 'ms');
  // TARTIB MUHIM: avval endigina uzilganlarni qaytadan boshlaymiz, keyin eski o'liklarni yopamiz.
  await resumeInterruptedDocJobs().catch((e) => console.error('[worker] uzilgan hujjat job\'larini tiklash xatosi', e));
  await failLongDeadJobs().catch((e) => console.error('[worker] eski job sweep xatosi', e));
  await failStaleOrphans().catch((e) => console.error('[worker] orphan sweep failed', e));
  await resetInterruptedCourtJobs().catch((e) => console.error('[worker] sud partiyasini tiklash xatosi', e));
  // Sweep tugadi — endi boshqa sikllar ish olishi xavfsiz (yuqoridagi `recoveryDone` izohiga q.).
  // Yuqoridagi to'rtta chaqiruv o'z xatosini `.catch` bilan yutadi, ya'ni bu qator HAR DOIM
  // bajariladi — sikllar bironta sweep yiqilgani uchun abadiy kutib qolmaydi.
  markRecoveryDone();
  let lastSweep = Date.now();
  while (!stopping) {
    try {
      const id = await claimNext();
      if (id != null) {
        console.log(`[worker] running job ${id}`);
        const t0 = Date.now();
        await runJobById(id).catch((e) => console.error(`[worker] job ${id} threw`, e));
        console.log(`[worker] job ${id} finished in ${Math.round((Date.now() - t0) / 1000)}s`);
        continue; // immediately look for the next job (no idle wait)
      }
    } catch (e) {
      console.error('[worker] poll error', e);
    }
    // Periodic re-sweep (idle only — a busy worker is inside runJobById above). STALE_MS is unchanged,
    // so a genuinely-live long job (progress bumped per batch) is never mistaken for an orphan.
    if (Date.now() - lastSweep >= ORPHAN_SWEEP_MS) {
      lastSweep = Date.now();
      await failStaleOrphans().catch((e) => console.error('[worker] periodic orphan sweep failed', e));
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  await prisma.$disconnect().catch(() => {});
  console.log('[worker] stopped');
  // JARAYONNI O'ZIMIZ YOPAMIZ.
  //
  // Bu siklda `stopping` bo'lgach chiqamiz, lekin jarayon TIRIK qolardi: fon sikllari
  // (billing 5 daq, sud statusi 30 daq) ref'li setTimeout ushlab turadi. Natijada Docker
  // 10 soniyadan keyin SIGKILL qilardi va aynan shu ketayotgan ZIP'ni o'ldirardi —
  // «joriy ishni tugatib chiqaman» degan himoya amalda hech qachon ishlamagan.
  //
  // SUD PARTIYASINI HAM KUTAMIZ.
  //
  // Ilgari bu yerda shartsiz `process.exit(0)` turardi va izohda «sud partiyasi uzilishga
  // chidamli» deyilardi. Partiya chidamli — LEKIN ayni damdagi BITTA ish emas: agar
  // jarayon `save-suit` (da'vo ADOLAT'da saqlandi) bilan `send-to-court` (rasman berildi)
  // orasida o'lsa, bizda `courtCaseId` yozilmay qoladi va ish «ketmagan» bo'lib ko'rinadi,
  // ADOLAT'da esa da'vo berilgan bo'lishi mumkin. Keyin uni qayta yuborish AYNI ODAMGA
  // IKKINCHI da'vo ochadi — butun tizim shundan qochadi (2026-09-08 kod ko'rigi).
  //
  // Shuning uchun ish o'rtasida chiqmaymiz, lekin cheksiz ham kutmaymiz: bitta ish ~60s,
  // Docker esa SIGKILL'gacha vaqt beradi. Kutish tugasa baribir chiqamiz — bu holat
  // idempotentlik bilan himoyalangan (courtCaseId yozilgan ish qayta yuborilmaydi).
  const EXIT_GRACE_MS = 90_000;
  const t0 = Date.now();
  while (busyCourtJobId != null && Date.now() - t0 < EXIT_GRACE_MS) {
    console.log(`[worker] sud partiyasi #${busyCourtJobId} tugashini kutmoqda…`);
    await new Promise((r) => setTimeout(r, 3_000));
  }
  if (busyCourtJobId != null) {
    console.warn(`[worker] sud partiyasi #${busyCourtJobId} ${EXIT_GRACE_MS / 1000}s ichida tugamadi — baribir chiqamiz`);
  }
  process.exit(0);
}

// billing.sud.uz kvitansiyalarini firma bo'yicha AVTOMAT yangilab turadi (AUTO_EVERY_MS, hozir 2 soat) —
// operator hech nima bosmaydi. Doc-job navbatidan MUSTAQIL o'z sikli: worker uzoq PDF paketi
// ustida band bo'lsa ham jadval kechikmaydi (ular boshqa resurslarni ishlatadi — bu yerda faqat
// tarmoq + kichik DB yozuvlari).
//
// Navbat `finishedAt` asosida: firma oxirgi MUVAFFAQIYATLI yakunidan AUTO_EVERY_MS o'tgandagina
// qayta yig'iladi. Shu sabab worker qayta ishga tushaverishi ham billing'ni urib tashlamaydi —
// yaqinda yig'ilgan firma navbatga tushmaydi. Qulf `BillingCheckSync` da, ya'ni qo'lda
// bosilgan yangilanish bilan hech qachon to'qnashmaydi.
const AUTO_CHECK_MS = 5 * 60_000;

async function billingAutoSyncLoop(): Promise<void> {
  console.log(`[worker] billing auto-sync: every ${Math.round(AUTO_EVERY_MS / 60_000)} min per firm`);
  // Ishga tushgach biroz kutamiz — migrate/DB tayyor bo'lsin.
  await new Promise((r) => setTimeout(r, 30_000));
  while (!stopping) {
    try {
      for (const firmCode of await firmsDueForSync()) {
        if (stopping) break;
        const res = await syncFirm(firmCode, 'AUTO');
        // null = qulf band (qo'lda yangilanish ketyapti) — keyingi tsiklda urinamiz.
        if (res) console.log(`[worker] billing auto-sync ${firmCode}: ${res.done}/${res.total}`);
      }
    } catch (e) {
      // syncFirm holatni allaqachon FAILED deb yozgan; bu yerda faqat log.
      console.error('[worker] billing auto-sync error', e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, AUTO_CHECK_MS));
  }
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    console.log(`[worker] ${sig} — finishing current job then exiting`);
    stopping = true;
    // Sudga o'tkazish partiyasi keyingi PUT'dan OLDIN to'xtasin (ish o'rtasida o'ldirilib CHECK qolmasin).
    requestSendShutdown();
  });
}

// Sudga yuborilgan ishlarning TAQDIRINI kuzatib turadi (qabul qilindi / qaytarildi / qaror).
//
// Nega kerak: ish sudga topshirilgandan keyin uning holati faqat cabinet.sud.uz'da o'zgaradi —
// bizga hech narsa kelmaydi. ingestCabinetStatuses kodi bor edi, lekin uni FAQAT qo'lda
// skriptlar chaqirardi (scripts/sync-all.ts va h.k.), cron ham yo'q edi. Natijada
// ClientCaseStatus jadvali BO'SH turardi va «Qaytganlar» sahifasi hech qachon to'lmasdi:
// yuz-minglab ish yuborilgandan keyin ham nima bo'lganini hech kim bilmasdi.
//
// Yengil: har firma uchun 12 ta ro'yxat so'rovi (CATS × LISTS), case-per-request emas.
// Firmalar orasida pauza bor — portalga bir zumda urilmasin (2026-09-06 blokidan saboq).
const COURT_STATUS_EVERY_MS = 30 * 60_000;
const COURT_STATUS_FIRM_GAP_MS = 15_000;

// ── ANIQ (PINFL) MOSLIK YIG'ISH ────────────────────────────────────────────────────────
//
// NEGA KERAK. Yuristlar ADOLAT'da to'g'ridan-to'g'ri ham da'vo qo'yishadi. Ro'yxat so'rovi
// (`ingestCabinetStatuses`) bunday ishlarni ko'radi, lekin javobgarning PINFL'ini
// BERMAYDI — faqat ismini. Ism bo'yicha moslik esa TAXMIN, unga tayanib bo'lmaydi
// (operator qarori, 2026-09-08). Aniq PINFL faqat `get-one-case-by-id` detalida bor.
//
// 2026-09-08 holati: portalda 3 173 ta ish, aniq moslik 0 ta — chunki bu modul faqat
// qo'lda skriptdan chaqirilardi va worker uni HECH QACHON ishga tushirmasdi. Natijada
// bizda «Tayyor» turgan 391 ta ish portalda allaqachon da'vo qilingan odamlarga tegishli
// edi va avtomatika ularga IKKINCHI da'vo ochishi mumkin edi.
//
// Sikl ATAYIN kichik partiyalar bilan ishlaydi: har o'tishda firma boshiga 40 ta ish,
// so'rovlar orasida 8 soniya (~5 daqiqa efir vaqti). Bir kunda ~1 100 ta ish hal bo'ladi,
// ya'ni orqada qolgan 3 173 ta ~3 kunda tugaydi va keyin faqat yangilari qoladi.
const COURT_DETAIL_EVERY_MS = 20 * 60_000;
const COURT_DETAIL_BATCH = 40;

// Cabinet detal so'rovlari BITTA ketma-ketlikda bo'lishi shart (parallellik *.sud.uz blokini
// keltirib chiqargan, 2026-09-06). Sudya sinxroni ishlayotganda 20 daqiqalik detal sikli o'tkazib
// yuboriladi; sudya sinxroni esa detal sikli joriy firmani tugatishini kutadi.
let judgeSyncActive = false;
let detailLoopActive = false;

async function courtDetailSyncLoop(): Promise<void> {
  console.log(`[worker] sud detali (aniq PINFL): har ${Math.round(COURT_DETAIL_EVERY_MS / 60_000)} daqiqada, firma boshiga ${COURT_DETAIL_BATCH} ta`);
  await new Promise((r) => setTimeout(r, 150_000)); // status sync birinchi o'tsin — ro'yxat to'lsin
  while (!stopping) {
    if (judgeSyncActive) { await new Promise((r) => setTimeout(r, 60_000)); continue; }
    detailLoopActive = true;
    let anyFetched = 0;
    for (const f of FIRMS) {
      if (judgeSyncActive) break;
      if (stopping) break;
      try {
        const s = await getStoredCabinetSession(f.stir);
        const r = await ingestCabinetDetails(s, f.branchCode, { limit: COURT_DETAIL_BATCH, onlyUnresolved: true });
        if (r.total > 0) {
          console.log(`[worker] sud detali ${f.branchCode}: ${r.fetched}/${r.total} olindi, ${r.withPinfl} tasida PINFL, ${r.failed} xato`);
        }
        anyFetched += r.fetched;
      } catch (e) {
        const msg = e instanceof SessionExpiredError ? 'sessiya yo\'q' : (e as Error).message?.slice(0, 120);
        if (!(e instanceof SessionExpiredError)) console.error(`[worker] sud detali ${f.branchCode}: ${msg}`);
      }
      await new Promise((r) => setTimeout(r, COURT_STATUS_FIRM_GAP_MS));
    }
    detailLoopActive = false;
    // Har iteratsiyadan keyin timestamp — UI (Boss/Sudyalar bo'limi) qachon yangilanganini ko'rsatadi.
    if (anyFetched > 0) await stampRefresh('court_detail_refreshed_at');
    await new Promise((r) => setTimeout(r, COURT_DETAIL_EVERY_MS));
  }
}

// ── SUDYA SINXRONI (oxirigacha) ─────────────────────────────────────────────────────────
// Hisobot «Sudyalar» paneli va MIB «Sudyalarni topish» `judge_sync_request` qo'yadi; bu sikl uni
// oladi va ro'yxat TUGAGUNCHA ishlaydi (src/lib/cabinet/judge-sync.ts). Worker restart bo'lsa —
// holat «running» qolgan bo'ladi, shu sabab boshlanishda so'rov qayta qo'yiladi (davom etadi).
// Cabinet javob bermay to'xtasa, 30 daqiqadan keyin o'zi qayta urinadi.
const JUDGE_POLL_MS = 15_000;
const JUDGE_RETRY_MS = 30 * 60_000;

async function judgeSyncLoop(): Promise<void> {
  const prev = await readJudgeState().catch(() => null);
  if (prev?.running) {
    await writeJudgeState({ ...prev, running: false, note: 'worker qayta ishga tushdi — davom ettiriladi' }).catch(() => {});
    await requestJudgeSync(prev.mibReportId ?? null).catch(() => {});
    console.log('[worker] sudya sinxroni: uzilgan edi — qayta navbatga qo\'yildi');
  } else if (!(await prisma.setting.findUnique({ where: { key: JUDGE_SYNC_REQUEST }, select: { value: true } }).catch(() => null))?.value) {
    // Navbat bo'sh — avtomatik rejim: darhol bitta yurish (keyin har JUDGE_SCHEDULE_MS da o'zi).
    await requestJudgeSync(null).catch(() => {});
  }
  while (!stopping) {
    await new Promise((r) => setTimeout(r, JUDGE_POLL_MS));
    if (stopping) break;
    const req = await prisma.setting.findUnique({ where: { key: JUDGE_SYNC_REQUEST }, select: { value: true } }).catch(() => null);
    if (!req?.value) continue;
    let parsed: { mibReportId?: number | null; retryAt?: string | null } = {};
    try { parsed = JSON.parse(req.value); } catch { /* bo'sh — default */ }
    if (parsed.retryAt && new Date(parsed.retryAt).getTime() > Date.now()) continue;
    while (detailLoopActive && !stopping) await new Promise((r) => setTimeout(r, 5_000));
    await prisma.setting.deleteMany({ where: { key: JUDGE_SYNC_REQUEST } });
    judgeSyncActive = true;
    try {
      const st = await runJudgeSync({
        firms: FIRMS, sessionFor: (stir) => getStoredCabinetSession(stir), mibReportId: parsed.mibReportId ?? null,
        shouldStop: async () => stopping
          || !!(await prisma.setting.findUnique({ where: { key: JUDGE_SYNC_STOP }, select: { value: true } }).catch(() => null))?.value,
        log: (m) => console.log(m),
      });
      const userStopped = !!(await prisma.setting.findUnique({ where: { key: JUDGE_SYNC_STOP }, select: { value: true } }).catch(() => null))?.value;
      await prisma.setting.deleteMany({ where: { key: JUDGE_SYNC_STOP } });
      if (st.found > 0) await stampRefresh('court_detail_refreshed_at');
      if (!userStopped) {
        // Worker o'chyapti (deploy) — keyingi jarayon darhol davom ettiradi.
        if (stopping) await requestJudgeSync(st.mibReportId);
        // Xato bilan yarim qolgan — 30 daqiqadan keyin o'zi davom etadi.
        else if (st.failed > 0) await requestJudgeSync(st.mibReportId, new Date(Date.now() + JUDGE_RETRY_MS), 'retry');
        // Oxirigacha yetdi — keyingi rejali tekshiruv (yangi sud ishlari, keyin tayinlangan sudyalar).
        else await requestJudgeSync(null, new Date(Date.now() + JUDGE_SCHEDULE_MS), 'schedule');
      }
    } catch (e) {
      console.error('[worker] sudya sinxroni:', (e as Error).message?.slice(0, 200));
      const st = await readJudgeState().catch(() => null);
      if (st) await writeJudgeState({ ...st, running: false, finishedAt: new Date().toISOString(), note: 'xato — 30 daqiqadan keyin davom etadi' }).catch(() => {});
      await requestJudgeSync(parsed.mibReportId ?? null, new Date(Date.now() + JUDGE_RETRY_MS), 'retry').catch(() => {});
    } finally {
      judgeSyncActive = false;
    }
  }
}

// Firma bo'yicha oxirgi MUVAFFAQIYATLI sud holat sinxroni vaqti. Avtomat «Qayta yuborish»
// (resetDeclinedForResend) faqat YANGI ma'lumot ustida ishlaydi: sinxron yiqilgan bo'lsa jadvalda
// eski DECLINED qatorlari qoladi-yu, yangi OCHIQ ishlar ko'rinmaydi — ikkinchi da'vo xavfi.
const lastCourtStatusOk = new Map<string, number>();
const STATUS_FRESH_MS = 45 * 60_000;

// «Oxirgi yangilanish» — muvaffaqiyatli o'tish oxirida Setting'ga ISO vaqtni yozadi. Header (chap
// tepada) shu ikki kalitni o'qib «Yangilangan: …» ni ko'rsatadi (src/ui/HeaderRefreshBadge.tsx).
async function stampRefresh(key: string): Promise<void> {
  try {
    const value = new Date().toISOString();
    await prisma.setting.upsert({ where: { key }, update: { value }, create: { key, value } });
  } catch (e) {
    console.error(`[worker] ${key} yozib bo'lmadi:`, (e as Error).message?.slice(0, 120));
  }
}

async function courtStatusSyncLoop(): Promise<void> {
  console.log(`[worker] sud status sync: har ${Math.round(COURT_STATUS_EVERY_MS / 60_000)} daqiqada`);
  await new Promise((r) => setTimeout(r, 90_000)); // migrate/DB tayyor bo'lsin
  while (!stopping) {
    let anyOk = false;
    for (const f of FIRMS) {
      if (stopping) break;
      try {
        const s = await getStoredCabinetSession(f.stir);
        const r = await ingestCabinetStatuses(s, f.branchCode);
        lastCourtStatusOk.set(f.branchCode, Date.now());
        anyOk = true;
        if (r.totalCases > 0) {
          console.log(`[worker] sud status ${f.branchCode}: ${r.totalCases} ta ish (mos ${r.matched})`);
        }
      } catch (e) {
        // Sessiya yo'q / portal bloklangan — bu firma shu tsiklda o'tkazib yuboriladi.
        // Xato butun siklni to'xtatmasligi kerak: bitta firmaning sessiyasi tugagani
        // qolganlarining kuzatuvini o'chirmasin.
        const msg = e instanceof SessionExpiredError ? 'sessiya yo\'q' : (e as Error).message?.slice(0, 120);
        if (!(e instanceof SessionExpiredError)) console.error(`[worker] sud status ${f.branchCode}: ${msg}`);
      }
      await new Promise((r) => setTimeout(r, COURT_STATUS_FIRM_GAP_MS));
    }
    if (anyOk) await stampRefresh('court_status_refreshed_at'); // kamida bitta firma yangilandi
    await new Promise((r) => setTimeout(r, COURT_STATUS_EVERY_MS));
  }
}

// Sudga topshirilgan ishning HAQIQIY natijasini (qabul / RAD ETILGAN) portaldan olib keladi.
//
// NEGA ALOHIDA SIKL: yuqoridagi `courtStatusSyncLoop` faqat KO'RSATISH uchun ishlaydi — u
// `ClientCaseStatus` jadvalini to'ldiradi va «Sudda» sahifasidagi raqamlarni beradi, lekin
// ishning O'Z bosqichiga (`ArizaCase.stage`) tegmaydi. Ya'ni sud ishni RAD ETSA ham bizda u
// abadiy «sudga topshirilgan» bo'lib qolaverardi va qayta yuborilmasdi.
//
// `syncCourtOutcomes` aynan shuni tuzatadi (DECLINED → COURT_RETURNED, eksport belgilari
// tozalanadi, kunlik limit qaytariladi), lekin uni FAQAT qo'lda skript chaqirardi
// (`scripts/court-outcome-sync.ts`) — cron ham, worker ham chaqirmasdi. 2026-09-08 holati:
// BRIGHT bo'yicha portalda 316 ta ish DECLINED edi, bazada esa 332 tasi ham «yuborilgan»
// bo'lib turardi. Ya'ni mexanizm bor edi, uni hech kim ishga tushirmasdi.
//
// ARZON: har firma uchun ATIGI BITTA so'rov (`all-cases` — butun ro'yxat), case-per-request
// emas. Shuning uchun uni tez-tez chaqirish portalga sezilarli yuk bermaydi.
const COURT_OUTCOME_EVERY_MS = Math.max(
  5 * 60_000,
  Number(process.env.COURT_OUTCOME_SYNC_MS) || 20 * 60_000,
);
const COURT_OUTCOME_FIRM_GAP_MS = 15_000;

async function courtOutcomeSyncLoop(): Promise<void> {
  console.log(`[worker] sud natijalari sinxroni: har ${Math.round(COURT_OUTCOME_EVERY_MS / 60_000)} daqiqada`);
  // Boshqa portal sikllaridan KEYIN boshlanadi. 150 s bo'lsa DETAL sikli bilan aynan bir
  // vaqtda ishga tushardi (u ham 150 s kutadi) — izoh «bir vaqtda urilmasin» desa ham,
  // amalda uchala oqim (status, detal, natija) ustma-ust tushardi. Portal bu tizimni bir
  // marta parallellik uchun allaqachon bloklagan, shuning uchun ular ataylab ajratildi:
  // status 90 s, detal 150 s, natija 300 s.
  await new Promise((r) => setTimeout(r, 300_000));
  while (!stopping) {
    for (const f of FIRMS) {
      if (stopping) break;
      try {
        const firm = await prisma.firm.findFirst({ where: { code: f.branchCode }, select: { id: true } });
        if (!firm) continue;
        // Yurist qo'lda yuborgan qoralama rad etilgan bo'lsa → «Qayta yuborish». Faqat baza
        // (portalga so'rov yo'q) — shuning uchun portal xatosidan OLDIN, alohida try'da.
        // Rejim: Setting `court_declined_reset` = '1' → o'zgartiradi; boshqa har qanday qiymat (yoki yo'q)
        // → faqat SINOV (nima qilishini logga yozadi). Yangi avtomatika avval jonli ma'lumotda
        // kuzatilib, keyin yoqiladi.
        try {
          const mode = (await prisma.setting.findUnique({ where: { key: 'court_declined_reset' }, select: { value: true } }))?.value;
          const dryRun = mode !== '1';
          const fresh = Date.now() - (lastCourtStatusOk.get(f.branchCode) ?? 0) < STATUS_FRESH_MS;
          const d = fresh ? await resetDeclinedForResend(firm.id, { dryRun }) : { reset: 0, queueFailed: 0 };
          if (d.reset > 0) {
            console.log(dryRun
              ? `[worker] rad etilgan qoralama ${f.branchCode}: SINOV — ${d.reset} ta ish «Qayta yuborish»ga o'tardi (court_declined_reset=1 bilan yoqiladi)`
              : `[worker] rad etilgan qoralama ${f.branchCode}: ${d.reset} ta ish «Qayta yuborish»ga o'tdi (navbat ${d.queueFailed})`);
          }
        } catch (e) {
          console.error(`[worker] rad etilganlarni qayta yuborish ${f.branchCode}:`, (e as Error).message?.slice(0, 120));
        }
        const r = await syncCourtOutcomes(firm.id);
        if (r.checked > 0) {
          console.log(
            `[worker] sud natijasi ${f.branchCode}: tekshirildi ${r.checked}, ` +
            `RAD ETILGAN ${r.declined}, qabul ${r.accepted}, berilmagan qoralama ${r.notFiled}, ` +
            `portalda topilmadi ${r.missing}, portal id'siz ${r.noPortalId}`,
          );
        }
      } catch (e) {
        // Sessiya yo'q / portal javob bermadi — shu firma bu tsiklda o'tkazib yuboriladi.
        // Bitta firmaning sessiyasi tugagani qolganlarining sinxronini o'chirmasin.
        const msg = e instanceof SessionExpiredError ? "sessiya yo'q" : (e as Error).message?.slice(0, 120);
        if (!(e instanceof SessionExpiredError)) console.error(`[worker] sud natijasi ${f.branchCode}: ${msg}`);
      }
      await new Promise((r) => setTimeout(r, COURT_OUTCOME_FIRM_GAP_MS));
    }
    await new Promise((r) => setTimeout(r, COURT_OUTCOME_EVERY_MS));
  }
}

// ── TALABNOMA (xat.hippo) HOLAT SINXRONI — HAR SOAT ────────────────────────────────────
//
// NEGA KERAK. Sud (ADOLAT) holati worker sikllarida avtomat yangilanadi, lekin talabnoma
// (hippo) holati BUGUNGACHA faqat QO'LDA — Talabnoma sahifasidagi «Hippodan sinxronlash»
// tugmasi bosilganda yangilanardi. Ya'ni yetkazilganlik dalili (check) va «iz» eskirib
// qolardi. Bu sikl `/konveyer/hippo/sync` route'ining aynan o'zini firma-firma, har soat
// bajaradi: reyestr+xatlarni ClientCaseStatus'ga oladi (qo'lda yuklanganlar ham), «iz»ni
// jonli reyestrga solishtiradi, yangi kvitansiyalarni biriktiradi va «yetkazildi»
// bo'lganlarni to'ldirilgan check bilan almashtiradi. Faqat O'QIYDI — talabnoma yubormaydi.
//
// Portalga bir zumda urilmasin: firmalar orasida pauza + boshqa sikllardan keyin boshlanadi.
const HIPPO_SYNC_EVERY_MS = Math.max(30 * 60_000, Number(process.env.HIPPO_SYNC_MS) || 60 * 60_000);
const HIPPO_FIRM_GAP_MS = 20_000;
// Bir siklda firma boshiga eng ko'p nechta yetkazilgan xat PDF'i yuklanadi (hippo rate-limit'iga ehtiyot).
const HIPPO_LETTERS_PER_TICK = 120;
const hippoDigits = (s?: string | null) => (s ?? '').replace(/\D+/g, '');

async function hippoStatusSyncLoop(): Promise<void> {
  console.log(`[worker] talabnoma (hippo) sinxroni: har ${Math.round(HIPPO_SYNC_EVERY_MS / 60_000)} daqiqada`);
  await new Promise((r) => setTimeout(r, 200_000)); // sud sikllari birinchi joylashsin
  while (!stopping) {
    let anyOk = false;
    for (const f of FIRMS) {
      if (stopping) break;
      try {
        const firm = await prisma.firm.findFirst({ where: { code: f.branchCode }, select: { id: true, code: true, stir: true } });
        if (!firm?.code) continue;
        let session;
        try { session = await getStoredHippoSession(hippoDigits(firm.stir)); }
        catch { continue; } // firma xat.hippo'ga ulanmagan — o'tkazib yuboriladi
        await ingestHippoStatuses(session, firm.code);
        // «iz»ni o'z-o'zini davolash + kvitansiyalarni biriktirish + yetkazilganini to'ldirish —
        // har biri alohida try (biri yiqilsa qolganlari ishlayversin), route'dagi kabi bounded.
        try { await reconcileTraceAgainstLive(firm.code, await liveRegistryIds(session)); }
        catch (e) { console.error(`[worker] talabnoma iz ${f.branchCode}:`, (e as Error).message?.slice(0, 120)); }
        try { await attachTalabnomaReceipts(session, { id: firm.id, code: firm.code }, { limit: 60 }); }
        catch (e) { console.error(`[worker] talabnoma kvitansiya ${f.branchCode}:`, (e as Error).message?.slice(0, 120)); }
        try { await refreshDeliveredReceipts(session, { id: firm.id, code: firm.code }, { limit: 150 }); }
        catch (e) { console.error(`[worker] talabnoma yetkazilgan ${f.branchCode}:`, (e as Error).message?.slice(0, 120)); }
        // «Tayyor emas»larning talabnomasini TORTISH (2026-09-19): check biriktirilgach talabnomaAt
        // bo'shliqlari hippo sanasi bilan to'ldiriladi va yetkazilgan xat PDF'i oldindan saqlanadi
        // (sud paketi xat.hippo'ga jonli chiqmasin). Ishlanmagan ishlar birinchi, bounded.
        try {
          const dated = await backfillTalabnomaDates(firm.id);
          const l = await attachTalabnomaLetters(firm.id, { limit: HIPPO_LETTERS_PER_TICK, concurrency: 2 });
          if (dated || l.attached || l.missing || l.failed) {
            console.log(`[worker] talabnoma ${f.branchCode}: +${dated} sana · +${l.attached} xat PDF${l.missing + l.failed ? ` · ${l.missing + l.failed} ochilmadi` : ''} · qoldi ${l.pending - l.attached}`);
          }
        } catch (e) { console.error(`[worker] talabnoma xat ${f.branchCode}:`, (e as Error).message?.slice(0, 120)); }
        anyOk = true;
      } catch (e) {
        const msg = e instanceof SessionExpiredError ? "sessiya yo'q" : (e as Error).message?.slice(0, 120);
        if (!(e instanceof SessionExpiredError)) console.error(`[worker] talabnoma sinxroni ${f.branchCode}: ${msg}`);
      }
      await new Promise((r) => setTimeout(r, HIPPO_FIRM_GAP_MS));
    }
    if (anyOk) await stampRefresh('talabnoma_refreshed_at'); // kamida bitta firma yangilandi
    await new Promise((r) => setTimeout(r, HIPPO_SYNC_EVERY_MS));
  }
}

// Navbat portal bloki tufayli to'xtagan bo'lsa — o'zi qayta boshlaydi (5→5→5→30→60→120 daq).
// Operator qo'yган PAUZA va sud kunlik limiti baribir amal qiladi.
async function courtAutoResumeLoop(): Promise<void> {
  console.log('[worker] sud navbati avto-davom: har daqiqada tekshiriladi');
  await new Promise((r) => setTimeout(r, 60_000));
  while (!stopping) {
    try {
      const did = await autoResumeTick();
      if (did) console.log(`[worker] ${did}`);
    } catch (e) {
      console.error('[worker] avto-davom xatosi', e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

// 24/7 AVTOMAT QORALAMA. «Go» yoqilgan bo'lsa (Setting court_draft_auto), tayyor ishlarga
// firma-ketma-firma qoralama partiyasi boshlaydi. Bir vaqtda bitta COURT_SUBMIT job
// (real yuborish ham, qoralama ham) — ular aralashmasin. Case'lar orasidagi 45s'ni pacer
// sud sozlamasidan oladi; bu sikl faqat YANGI partiya boshlaydi (mavjud ketayotgan bo'lsa
// tegmaydi).
async function courtDraftAutoLoop(): Promise<void> {
  console.log('[worker] 24/7 avto-qoralama: har daqiqada tekshiriladi');
  await new Promise((r) => setTimeout(r, 75_000)); // boshqa startup sikllaridan keyin
  while (!stopping) {
    try {
      const did = await draftAutoTick();
      if (did) console.log(`[worker] avto-qoralama — ${did}`);
    } catch (e) {
      console.error('[worker] avto-qoralama xatosi', e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

// Sud partiyasi — ALOHIDA sikl. Doc-navbatdan mustaqil: uzoq sud partiyasi ZIP, oferta va
// talabnoma tayyorlashni to'sib qo'ymaydi (ular bir-biriga xalaqit bermaydigan ishlar:
// sud partiyasi tarmoqda kutadi, doc-joblar chromium bilan render qiladi).
async function courtSubmitLoop(): Promise<void> {
  console.log('[worker] sud partiyasi sikli: alohida navbat');
  // Startdagi tiklashni KUTAMIZ: aks holda endigina olingan partiyani `resetInterruptedCourtJobs`
  // ostidan «uzilib qoldi» deb FAILED qilib yuboradi (yuqoridagi `recoveryDone` izohiga q.).
  await recoveryDone;
  while (!stopping) {
    try {
      const job = await prisma.job.findFirst({
        where: { status: 'PENDING', type: 'COURT_SUBMIT' },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      if (job) {
        const claimed = await prisma.job.updateMany({ where: { id: job.id, status: 'PENDING' }, data: { status: 'RUNNING' } });
        if (claimed.count > 0) {
          console.log(`[worker] sud partiyasi ${job.id} boshlandi`);
          busyCourtJobId = job.id;
          try {
            await runJobById(job.id).catch((e) => console.error(`[worker] sud partiyasi ${job.id} xatosi`, e));
          } finally {
            busyCourtJobId = null;
          }
          console.log(`[worker] sud partiyasi ${job.id} tugadi`);
          continue;
        }
      }
    } catch (e) {
      console.error('[worker] sud sikli xatosi', e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/**
 * TEZ YO'LAK sikli — faqat kichik (<= QUICK_MAX_TOTAL) hujjat ishlari.
 *
 * Asosiy sikl bilan yonma-yon ishlaydi. Ikkovi bir ishni ola olmaydi: `claimNext` da
 * PENDING→RUNNING o'tishi atomar (updateMany + count tekshiruvi), ya'ni poygada faqat
 * bittasi yutadi. Xotira jihatidan xavfsiz: bitta mijozlik ish chromium'da bitta sahifa.
 */
async function quickLoop(): Promise<void> {
  console.log(`[worker] tez yo'lak: <= ${QUICK_MAX_TOTAL} hujjatli ishlar alohida bajariladi`);
  // Startdagi tiklashni KUTAMIZ: `resumeInterruptedDocJobs` endigina olingan job'ni PENDING'ga
  // qaytarib, uni ikkinchi marta ishga tushirib yuborishi mumkin (`recoveryDone` izohiga q.).
  await recoveryDone;
  while (!stopping) {
    try {
      const id = await claimNext({ maxTotal: QUICK_MAX_TOTAL });
      if (id != null) {
        console.log(`[worker] (tez) job ${id} boshlandi`);
        await runJobById(id).catch((e) => console.error(`[worker] (tez) job ${id} xatosi`, e));
        console.log(`[worker] (tez) job ${id} tugadi`);
        continue;
      }
    } catch (e) {
      console.error('[worker] tez yo\'lak xatosi', e instanceof Error ? e.message : e);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

async function mibAutoSyncLoop(): Promise<void> {
  console.log('[worker] MIB 24/7 avto-qidiruv sikli: har 30 soniyada tekshiriladi');
  await new Promise((r) => setTimeout(r, 20_000));
  await resumeMibRunsOnBoot().catch((e) => console.error('[worker] MIB runs boot resume xatosi:', e));
  while (!stopping) {
    try {
      const activeReports = await prisma.mibReport.findMany({
        where: { autoRun: true },
        select: { id: true },
      });
      for (const r of activeReports) {
        if (!isMibRunActive(r.id)) {
          const pending = await prisma.mibClient.count({ where: { reportId: r.id, status: 'PENDING' } });
          if (pending > 0) {
            console.log(`[worker] MIB hisoboti #${r.id} avto-boshlanmoqda (${pending} ta navbatda)...`);
            await startMibRun(r.id).catch((e) => console.error(`[worker] MIB start xatosi r#${r.id}:`, e));
          }
        }
      }
    } catch (e) {
      console.error('[worker] MIB auto sync xatosi:', e);
    }
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

void quickLoop().catch((e) => console.error('[worker] tez yo\'lak fatal', e));
void billingAutoSyncLoop().catch((e) => console.error('[worker] billing auto-sync fatal', e));
void courtSubmitLoop().catch((e) => console.error('[worker] sud sikli fatal', e));
void courtAutoResumeLoop().catch((e) => console.error('[worker] avto-davom fatal', e));
void courtDraftAutoLoop().catch((e) => console.error('[worker] avto-qoralama fatal', e));
void courtStatusSyncLoop().catch((e) => console.error('[worker] sud status sync fatal', e));
void courtDetailSyncLoop().catch((e) => console.error('[worker] sud detali sync fatal', e));
void judgeSyncLoop().catch((e) => console.error('[worker] sudya sinxroni fatal', e));
void courtOutcomeSyncLoop().catch((e) => console.error('[worker] sud natijalari sinxroni fatal', e));
void hippoStatusSyncLoop().catch((e) => console.error('[worker] talabnoma (hippo) sinxroni fatal', e));
void mibAutoSyncLoop().catch((e) => console.error('[worker] MIB auto-sync fatal', e));

loop().catch((e) => {
  console.error('[worker] fatal', e);
  process.exit(1);
});
