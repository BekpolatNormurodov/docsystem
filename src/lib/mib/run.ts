// The MIB automator: a durable runner for one report. Keeps ONE mib.uz session alive across clients
// («session sinmasin»), and persists every client/case to the DB immediately («statelar yo'qolmasin»).
// Resumable: on restart it re-inits the session and continues from the still-PENDING clients. Stops
// gracefully when the report's autoRun flag is cleared (the UI «STOP»).
//
// TEZLIK (pipeline, 2026-09-17): SMS so'rovlari KETMA-KET yuboriladi (bitta sessiyada bir vaqtда bir
// necha SMS-verifikatsiya ochiq tura oladi — jonli tasdiqlangan), lekin OTP-KUTISHlar USTMA-UST bo'ladi:
// SMS_WINDOW ta ish «uchishда» tutiladi. Bitta telefon kifoya — pooldagi kodlar har formaга sinab
// ko'riladi va TO'G'RIsi DETAL (ijrochi nomi) chiqqanidan aniqlanadi (noto'g'ri kod bo'sh detal beradi →
// saqlanmaydi). Bu ~2.5× tezlashtiradi.
import fs from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { MIB_ROOT, mibReportDir } from './store';
import { MibEngine, MibSmsNotRequested } from './engine';
import { CaptchaSolver } from './captcha';
import { resolveCreditor } from './companies';
import { getMibConfig, getActiveSims, learnSimSlot, parseSimSlot, type ActiveSim } from './config';
import { pushMibLog } from './log-buffer';
import { proxyManager } from './proxy-manager';
import { firmKeyWords, creditorIsOurs } from './creditor-match';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// SMS OTP kutish chegarasi endi Sozlamalarда (cfg.smsTimeoutSec, default 120s) — deploy'siz o'zgartiriladi.
// SMS kod kelmasa mijoz shuncha marta QAYTA urinilib ko'riladi (keyin ish detalsiz DONE bo'ladi).
const MAX_SMS_ATTEMPTS = 3;
// Navbat tugagach detalsiz qolgan bizniki ishlar uchun mijoz jami shuncha martagacha qayta tekshiriladi.
const MAX_DETAIL_ATTEMPTS = 6;
// Qayta qidiruvda shu muddat ichida tortilgan ijro detali qayta ishlatiladi (SMS so'ralmaydi).
const DETAIL_REUSE_MS = 7 * 24 * 3600_000;
// Bir vaqtда «uchishда» tutiladigan SMS soni (pipeline oynasi). mib.uz bitta sessiyada bir necha
// verifikatsiyani ochiq tutadi (jonli sinov) va formaга ~3 marta kod kiritishga ruxsat beradi.
const SMS_WINDOW = 3;
// BIR NECHTA SIM (2026-11-23): Sozlamalarда 2-3 (ko'pi bilan 6) raqam ulansa SMS so'rovlari ular orasida
// taqsimlanadi. Har SIM forwarder'i O'Z webhook manziliга (`?sim=<id>`) yuborsa kod qaysi raqamga kelgani
// aniq — shunda oyna HAR SIMga SMS_WINDOW (jami N×SMS_WINDOW «uchishда») bo'ladi va ish o'z SIMining
// kodlarinigina sinaydi. Biror SIM hali belgisiz (umumiy manzil) bo'lsa kodlar bitta poolда aralashadi —
// MAX_CODE_TRIES'dan oshmaslik uchun jami oyna SMS_WINDOW'da qoladi (raqamlar baribir navbatlashadi).
//
// SIM «sovutish»: bir SIMga so'ralgan SMS ketma-ket shuncha marta kelmasa (SIM o'chgan / balans / forwarder
// uxlagan) — u SIM_COOLDOWN_MS ga chetlatiladi, ishlar qolgan SIMlarga o'tadi. Yagona SIM chetlatilmaydi.
const SIM_MAX_MISSES = 6;
const SMS_GAP_MS = 150;
const SIM_TIMEOUT_MAX_MS = 2 * 60_000;
const SIM_REST_STEPS_SEC = [5, 20, 60, 120, 300];
const SIM_COOLDOWN_MS = 60_000;
// Pooldagi bitta kodni bitta ishга sinash cheklovi (3-urinish limitidan oshmaslik uchun).
const MAX_CODE_TRIES = 3;
// Konsolga HAM yozadi, HAM web log-buferiga (/api/mib/logs jonli ko'rsatadi).
const log = (m: string) => { console.log(`[mib] ${m}`); pushMibLog(m); };

// In-process guard: prevents a second GO from spawning a duplicate loop for the SAME report.
const ACTIVE = new Set<number>();
export const isMibRunActive = (reportId: number): boolean => ACTIVE.has(reportId);

// ULANISH SAQLAGICHI (circuit breaker): mib.uz yiqilsa/bloklasa har mijoz ketma-ket istisno bilan
// FAILED bo'lardi — butun navbat (minglab mijoz) bir necha daqiqada «xato»ga aylanib, run «tugadi»
// deb yopilardi. Endi shuncha mijoz KETMA-KET texnik xato bersa run PAUZA qilinadi: o'sha mijozlar
// PENDINGga qaytadi (yo'qolmaydi), sababi dashboard'да ko'rsatiladi; ulanish tiklangach GO davom ettiradi.
const MAX_CONSEC_ERRORS = 5;
// AQLLI QAYTA ULANISH (2026-11-23): pauza endi «to'xtab qolish» emas — avtomator o'zi kutadi, ulanishni
// tekshiradi va tiklangach DAVOM etadi. Kutish bosqichlari (daqiqa): 1 → 3 → 5 → 10, keyin har 10 daqiqada
// (STOP bosilguncha). Kutish paytida mib.uz'ga so'rov yuborilmaydi (blok bo'lsa uni uzaytirmaslik uchun).
const RECONNECT_STEPS_MIN = [1, 3, 5, 10];
// Oxirgi avtomatik pauza holati (jarayon xotirasida — restartда tozalanadi; log'да ham bor).
//   waiting=true  → avtomator tirik, `retryAt` da ulanishni qayta tekshiradi (attempt — nechanchi urinish)
//   waiting=false → butunlay to'xtagan (masalan OCR ishga tushmadi) — qo'lda GO kerak
export interface MibHalt { at: number; reason: string; waiting: boolean; retryAt?: number; attempt?: number }
const LAST_HALT = new Map<number, MibHalt>();
export const getMibHalt = (reportId: number): MibHalt | null => LAST_HALT.get(reportId) ?? null;

// Jonli SIM statistikasi (monitor oynasi uchun) — run davomida xotirada. Har SIM: nechta SMS so'raldi,
// nechtasida to'g'ri kod keldi / kelmadi, oxirgi vaqt, chetlatilganmi. `perSim` — kodlar SIM bo'yicha
// ajratilyaptimi (har SIMga alohida oyna) yoki umumiy poolda; `window` — bir vaqtda «uchishdagi» SMS soni.
export interface MibSimWaiting { pinfl: string; work: string; at: number; until: number; tries: number }
export interface MibSimStat { id: string; label: string; phone: string; tagged: boolean; requested: number; ok: number; miss: number; inflight: number; lastReqAt?: number; lastOkAt?: number; benchedUntil?: number; restLvl?: number; slot?: number | null; timeoutMs?: number; waiting?: MibSimWaiting[] }
export interface MibRunInfo { startedAt: number; since: number; perSim: boolean; window: number; readySessions?: number; sims: MibSimStat[] }
// SIM statistikasi HISOBOT bo'yicha jamlanib saqlanadi (Setting `mib.simstat.<id>`): STOP/GO, deploy yoki
// restartdan keyin nolga tushmaydi — monitor butun hisobot davomidagi raqamlarni ko'rsatadi.
type SavedSimStat = Pick<MibSimStat, 'requested' | 'ok' | 'miss' | 'lastReqAt' | 'lastOkAt'>;
interface SavedRunStat { since: number; sims: Record<string, SavedSimStat> }
const simStatKey = (reportId: number) => `mib.simstat.${reportId}`;
async function loadSimStat(reportId: number): Promise<SavedRunStat | null> {
  const row = await prisma.setting.findUnique({ where: { key: simStatKey(reportId) } }).catch(() => null);
  try { const v = row?.value ? JSON.parse(row.value) as SavedRunStat : null; return v && typeof v.since === 'number' ? v : null; } catch { return null; }
}
async function saveSimStat(reportId: number, v: SavedRunStat): Promise<void> {
  const value = JSON.stringify(v);
  await prisma.setting.upsert({ where: { key: simStatKey(reportId) }, create: { key: simStatKey(reportId), value }, update: { value } }).catch(() => {});
}
/**
 * Server (qayta) ishga tushganda: «ishlayapti» belgisi qolgan, lekin jonli avtomatori yo'q hisobotlarni O'ZI
 * davom ettiradi. Deploy/restart avtomatorni o'ldiradi; ilgari u faqat kimdir hisobot sahifasini ochganda
 * davom etardi (2026-11-23: deploydan keyin 39 daqiqa bekor turgan). /api/health dan chaqiriladi (Docker
 * healthcheck uni har 15 s da uradi) — jarayon umrida bir marta ishlaydi.
 */
/**
 * «Boshqa kreditor» deb belgilangan, lekin kreditor maskasi aslida BIZNING firmamizniki bo'lgan ishlarni
 * to'g'rilaydi (isTargetFirm + firma nomi/INN). mib.uz bir firmani har xil maskalaydi — tanish qoidasi
 * yangilanganda eski yozuvlar ham shu bilan tuzaladi (2026-11-23: «U**N FI***CE SO***NS» — 380 ta URBAN ishi
 * detali olingan holda hisobot/Excel'dan tashqarida qolgan). Xavfsiz va takrorlanuvchi: faqat bayroq va
 * firma nomi yangilanadi, hech narsa o'chirilmaydi. Qaytaradi: nechta ish tuzatildi.
 */
export async function reclassifyMissedOurs(): Promise<number> {
  const groups = await prisma.mibCase.groupBy({ by: ['creditor'], where: { isTargetFirm: false, creditor: { not: null } }, _count: { _all: true } });
  let fixed = 0;
  for (const g of groups) {
    const cred = g.creditor ?? '';
    const f = resolveCreditor(cred.trim());
    if (!f.isTarget) continue;
    const r = await prisma.mibCase.updateMany({ where: { isTargetFirm: false, creditor: cred }, data: { isTargetFirm: true, firmName: f.name, firmInn: f.inn } });
    // «Boshqa kreditor — detal olinmadi» izohi endi noto'g'ri: detali borlarida tozalanadi.
    await prisma.mibCase.updateMany({ where: { creditor: cred, isTargetFirm: true, error: { startsWith: 'Boshqa kreditor' } }, data: { error: null } });
    fixed += r.count;
    if (r.count) console.log(`[mib] tasnif tuzatildi: ${r.count} ta ish → ${f.name} («${cred.slice(0, 50)}»)`);
  }
  return fixed;
}

let bootResumed = false;
export async function resumeMibRunsOnBoot(): Promise<void> {
  if (bootResumed) return;
  bootResumed = true;
  try {
    await reclassifyMissedOurs().catch((e) => console.log(`[mib] tasnifni tuzatib boʻlmadi: ${(e as Error).message}`));
    const reports = await prisma.mibReport.findMany({ where: { autoRun: true }, select: { id: true } });
    for (const r of reports) {
      if (ACTIVE.has(r.id)) continue;
      await reconcileZombieClients(r.id).catch(() => {});
      const res = await startMibRun(r.id).catch(() => null);
      if (res) { console.log(`[mib r${r.id}] server ishga tushdi — ${res.pending} ta mijoz bilan oʻzi davom etmoqda`); pushMibLog(`▶ Server qayta ishga tushdi — tekshiruv oʻzi davom etmoqda (${res.pending} ta navbatda)`, r.id); }
    }
  } catch { bootResumed = false; /* baza hali tayyor emas — keyingi healthcheck'da qayta uriniladi */ }
}

/** Run ishlamayotganda ham monitor oxirgi saqlangan statistikani ko'rsatsin. */
export async function getSavedSimStat(reportId: number): Promise<SavedRunStat | null> { return loadSimStat(reportId); }
const RUN_INFO = new Map<number, MibRunInfo>();
export const getMibRunInfo = (reportId: number): MibRunInfo | null => RUN_INFO.get(reportId) ?? null;

// Worker ↔ Web umumiy runtime holati (diskdagi atomic snapshot: storage/mib-reports/<id>/runtime.json).
const runtimePath = (reportId: number) => path.join(mibReportDir(reportId), 'runtime.json');
let runtimeWriteAt = new Map<number, number>();
function writeRuntimeSnapshot(reportId: number, force = false): void {
  const now = Date.now();
  if (!force && now - (runtimeWriteAt.get(reportId) ?? 0) < 1000) return;
  runtimeWriteAt.set(reportId, now);
  const p = runtimePath(reportId);
  const tmp = `${p}.tmp.${process.pid}`;
  const ps = proxyManager.getStats();
  const payload = JSON.stringify({
    updatedAt: now,
    run: RUN_INFO.get(reportId) ?? null,
    halt: LAST_HALT.get(reportId) ?? null,
    proxy: { total: ps.total, healthy: ps.healthy, benched: ps.benched },
  });
  void fs.promises.mkdir(path.dirname(p), { recursive: true })
    .then(() => fs.promises.writeFile(tmp, payload))
    .then(() => fs.promises.rename(tmp, p))
    .catch(() => {});
}

export async function readRuntimeSnapshot(reportId: number): Promise<{ run: MibRunInfo | null; halt: MibHalt | null; proxy: { total: number; healthy: number; benched: number } | null; updatedAt: number | null }> {
  try {
    const raw = await fs.promises.readFile(runtimePath(reportId), 'utf8');
    const data = JSON.parse(raw) as { updatedAt?: number; run?: MibRunInfo | null; halt?: MibHalt | null; proxy?: { total: number; healthy: number; benched: number } | null };
    const updatedAt = typeof data.updatedAt === 'number' ? data.updatedAt : null;
    const stale = !updatedAt || Date.now() - updatedAt > 90_000;
    return {
      run: stale ? null : (data.run ?? null),
      halt: data.halt ?? null,
      proxy: stale ? null : (data.proxy ?? null),
      updatedAt,
    };
  } catch {
    return { run: RUN_INFO.get(reportId) ?? null, halt: LAST_HALT.get(reportId) ?? null, proxy: null, updatedAt: null };
  }
}

/**
 * BIZNIKI ishi detalsiz qolgan (SMS kelmagan yoki tasnifi keyin tuzatilgan) tekshirilgan mijozlarni qayta
 * navbatga qo'yadi — «detal baribir olinsin». Har mijoz jami MAX_DETAIL_ATTEMPTS martagacha. Run oxirida
 * avtomatik, va GO bosilganda (tugagan hisobotda ham) chaqiriladi. Qaytaradi: nechta mijoz.
 */
export async function requeueMissingDetail(reportId: number): Promise<number> {
  const r = await prisma.mibClient.updateMany({
    where: { reportId, status: 'DONE', attempts: { lt: MAX_DETAIL_ATTEMPTS }, cases: { some: { isTargetFirm: true, detailFetchedAt: null, archivedAt: null } } },
    data: { status: 'PENDING', error: 'Detal toʻliq emas — qayta tortiladi' },
  });
  return r.count;
}

/**
 * «Xato» (FAILED) bo'lib qolgan mijozlarni qayta navbatga (PENDING) qaytaradi — «Xatolarni davom
 * ettirish». Urinishlar soni nolga tushadi (SMS qayta urinish limiti yangidan). Qaytaradi: nechta.
 */
export async function requeueFailedClients(reportId: number): Promise<number> {
  // Ro'yxati allaqachon olingan (cases bor) mijozlar 2-bosqichga (checkedAt saqlanadi),
  // ro'yxati yo'q mijozlar 1-bosqichga (checkedAt: null) qaytariladi.
  const [r1, r2] = await Promise.all([
    prisma.mibClient.updateMany({
      where: { reportId, status: 'FAILED', cases: { none: { archivedAt: null } } },
      data: { status: 'PENDING', error: null, attempts: 0, checkedAt: null },
    }),
    prisma.mibClient.updateMany({
      where: { reportId, status: 'FAILED', cases: { some: { archivedAt: null } } },
      data: { status: 'PENDING', error: null, attempts: 0 },
    }),
  ]);
  return r1.count + r2.count;
}

// Qo'lda qo'shilgan (bitta PINFL) mijozlar shu «holat» bilan belgilanadi — Excel qayta qurishda
// (build) o'chirilmaydi, shuning uchun tekshiruvlar yig'ilib boradi.
export const MANUAL_HOLAT = 'Qoʻlda';

/**
 * Reportning avtomatorini ishga tushiradi (agar hali ishlamayotgan bo'lsa). Faqat PENDING mijozlarni
 * ishlaydi. Qaytaradi: {jobId, pending} — yangi loop boshlansa; null — allaqachon ishlayapti/PENDING yo'q.
 */
export async function startMibRun(reportId: number): Promise<{ jobId: number; pending: number } | null> {
  if (ACTIVE.has(reportId)) return null;
  await prisma.mibClient.updateMany({ where: { reportId, status: 'RUNNING' }, data: { status: 'PENDING' } });
  const pending = await prisma.mibClient.count({ where: { reportId, status: 'PENDING' } });
  if (pending === 0) return null;
  const job = await prisma.job.create({ data: { type: 'MIB_RUN', status: 'PENDING', total: pending, params: { reportId } } });
  await prisma.mibReport.update({ where: { id: reportId }, data: { autoRun: true, runJobId: job.id } });
  void runMibReportJob(job.id).catch(async () => {
    await prisma.mibReport.update({ where: { id: reportId }, data: { autoRun: false, runJobId: null } }).catch(() => {});
  });
  return { jobId: job.id, pending };
}

/**
 * «Zombi» RUNNING mijozlarni tuzatadi: jarayon restart bo'lsa (deploy) yoki run uzilsa, mijoz RUNNING
 * holatida qotib qolishi mumkin. Jonli run YO'Q bo'lsa — eski (yarim) ishlarni O'CHIRIB PENDINGga
 * qaytaradi (GO bosilganда toza qaytadan tekshiriladi). Dashboard/detal GET'ida chaqiriladi.
 */
export async function reconcileZombieClients(reportId: number): Promise<number> {
  if (ACTIVE.has(reportId)) return 0;
  const stuck = await prisma.mibClient.findMany({ where: { reportId, status: 'RUNNING' }, select: { id: true } });
  for (const c of stuck) {
    // Zombi RUNNING'даgi FAOL ishlarni arxivlash (yarim to'lgan bo'lishi mumkin — qayta olamiz), lekin
    // eski to'la nusxa DB'да saqlanadi.
    await prisma.mibCase.updateMany({ where: { clientId: c.id, archivedAt: null }, data: { archivedAt: new Date() } });
    await prisma.mibClient.update({ where: { id: c.id }, data: { status: 'PENDING', error: null, checkedAt: null } });
  }
  // autoRun'ga TEGMAYMIZ: jarayon (deploy/restart) o'lgan bo'lsa ham foydalanuvchi run'ni to'xtatmagan —
  // resume-on-view (GET /api/mib/[id]) uni o'zi davom ettirsin. Ilgari bu yerda autoRun=false qilinardi
  // va har web deploy'dan keyin run «pauza» bo'lib qolardi (2026-09-30).
  return stuck.length;
}

async function stillRunning(reportId: number): Promise<boolean> {
  const r = await prisma.mibReport.findUnique({ where: { id: reportId }, select: { autoRun: true } });
  return !!r?.autoRun;
}

// Pipeline'da «uchishdagi» bitta bizniki ish — o'z PINFL'iga tegishli izolyatsiyalangan MibEngine (sticky IP + JSESSIONID) bilan birga saqlanadi.
interface Inflight { clientId: number; pinfl: string; workNumber: string; caseId: number; verifyFormAction: string; markerId: number; simId: string; requestedAt: number; tried: Set<string>; tries: number; engine: MibEngine }

export async function runMibReportJob(jobId: number): Promise<void> {
  const job = await prisma.job.findUnique({ where: { id: jobId }, select: { params: true } });
  const reportId = Number((job?.params as any)?.reportId);
  if (!reportId) return;
  // Shu run'ning har log qatori hisobotga bog'lanadi (monitor faqat shu hisobotni ko'rsatadi). Ichki
  // funksiyalar va engine shu `log`ni ishlatadi (modul darajasidagini yashiradi).
  const log = (m: string) => { console.log(`[mib r${reportId}] ${m}`); pushMibLog(m, reportId); };
  if (ACTIVE.has(reportId)) { log('allaqachon ishlayapti — takror ishga tushirilmadi'); return; }
  ACTIVE.add(reportId);
  LAST_HALT.delete(reportId);

  await prisma.job.update({ where: { id: jobId }, data: { status: 'RUNNING' } }).catch(() => {});
  await prisma.mibClient.updateMany({ where: { reportId, status: 'RUNNING' }, data: { status: 'PENDING' } });

  const cfg = await getMibConfig();
  const smsTimeoutMs = (cfg.smsTimeoutSec || 120) * 1000; // Sozlamalardan — deploy'siz o'zgartiriladi
  const firms = await prisma.firm.findMany({ select: { shortName: true } });
  const firmWordsList = firms.map((f) => firmKeyWords(f.shortName)).filter((w) => w.length);
  const captcha = new CaptchaSolver();
  let engine = new MibEngine(cfg.baseUrl, { captcha, log });

  try {
    // OCR (tesseract) ishga tushmoqda
    await captcha.init();
    // OCR tayyor
  } catch (e) {
    const reason = `Captcha (OCR) ishga tushmadi: ${(e as Error).message}`;
    log(`✗ ${reason}`);
    LAST_HALT.set(reportId, { at: Date.now(), reason, waiting: false });
    await failReport(reportId, jobId, reason);
    ACTIVE.delete(reportId); return;
  }

  let debtPage = '';
  const bootSession = async () => {
    const { homeHtml } = await engine.initSession();
    debtPage = await engine.getDebtSearchPage(homeHtml);
    // Blok/texnik-ishlar sahifasi ham 200 qaytaradi — qidiruv formasi borligini tekshiramiz.
    if (!/id="tab_pinfl"|Wicket\.Ajax/i.test(debtPage)) throw new Error('mib.uz PINFL qidiruv formasini qaytarmadi (blok yoki texnik ishlar)');
  };

  // Ulanish yo'q: 1 → 3 → 5 → 10 daqiqa (keyin har 10) kutib, yangi sessiya ochib ko'radi. Ochilsa true
  // (run davom etadi). STOP bosilsa false. Kutish 5 soniyalik bo'laklarda — STOP darhol seziladi.
  async function waitForConnection(why: string): Promise<boolean> {
    const since = Date.now();
    for (let attempt = 0; ; attempt++) {
      const mins = RECONNECT_STEPS_MIN[Math.min(attempt, RECONNECT_STEPS_MIN.length - 1)]!;
      const retryAt = Date.now() + mins * 60_000;
      LAST_HALT.set(reportId, { at: since, reason: why, waiting: true, retryAt, attempt: attempt + 1 });
      log(`⏸ Ulanish yoʻq — ${mins} daq kutiladi (${attempt + 1}-urinish) · ${why.slice(0, 140)}`);
      while (Date.now() < retryAt) {
        if (!(await stillRunning(reportId))) return false;
        await sleep(Math.min(5000, Math.max(0, retryAt - Date.now())));
      }
      if (!(await stillRunning(reportId))) return false;
      try {
        engine = new MibEngine(cfg.baseUrl, { captcha, log });
        await bootSession();
        LAST_HALT.delete(reportId);
        log(`▶ Ulanish tiklandi (${Math.round((Date.now() - since) / 60_000)} daq) — davom`);
        return true;
      } catch (e) {
        why = `mib.uz hali javob bermayapti: ${(e as Error).message || String(e)}`;
      }
    }
  }

  try {
    // mib.uz sessiya ochilmoqda (boshlang'ich ulanish tekshiruvi)
    await bootSession();
    engine.close(); // ulanish tasdiqlandi — sticky IP'ni ishchi slotlarga bo'shatamiz
    log('▶ Boshlandi — mib.uz sessiyasi tayyor');
  } catch (e) {
    // Boshida ham ulanish bo'lmasa run yopilmaydi — kutib qayta urinadi (STOP bosilsa chiqadi).
    const ok = await waitForConnection(`mib.uz sessiyasi ochilmadi: ${(e as Error).message}`);
    engine.close();
    if (!ok) {
      LAST_HALT.delete(reportId);
      await prisma.mibReport.update({ where: { id: reportId }, data: { autoRun: false, runJobId: null } }).catch(() => {});
      await prisma.job.update({ where: { id: jobId }, data: { status: 'DONE', message: 'Toʻxtatildi' } }).catch(() => {});
      await (captcha as { terminate?: () => Promise<void> }).terminate?.().catch(() => {}); ACTIVE.delete(reportId); return;
    }
  }

  let processed = 0;
  // Ketma-ket texnik xato (istisno) bergan mijozlar — saqlagich uchun. Har muvaffaqiyatli qidiruv tozalaydi.
  let consecErrIds: number[] = [];
  const bump = async () => { processed += 1; await prisma.job.update({ where: { id: jobId }, data: { progress: processed } }).catch(() => {}); };

  // Pipeline holati (Step-2 da har bir PINFL o'zining alohida MibEngine = 1 sticky IP + 1 JSESSIONID sessiyasiga ega)
  const inflight: Inflight[] = [];
  const clientEngines = new Map<number, MibEngine>(); // clientId → shu PINFLning barcha SMS'lari tugaguncha qulflangan sessiya
  const remaining = new Map<number, number>();  // clientId → tugallanmagan bizники ish soni
  const smsBad = new Map<number, boolean>();     // clientId → biror SMS kelmadi
  const cliAttempt = new Map<number, number>();  // clientId → shu urinish raqami
  const cliMeta = new Map<number, { cases: number; ours: number; other: number }>();
  const maxSmsId = async () => (await prisma.mibSms.aggregate({ _max: { id: true } }))._max.id ?? 0;

  // ── SIMlar ────────────────────────────────────────────────────────────────
  let sims: ActiveSim[] = await getActiveSims().catch(() => []);
  if (cfg.twoPhase && cfg.deepDetail && sims.length > 0) {
    const moved = await requeueMissingDetail(reportId).catch(() => 0);
    if (moved > 0) log(`↻ ${moved} ta detalsiz mijoz 2-bosqich navbatiga birlashtirildi`);
  }
  const simStat = new Map<string, MibSimStat>();
  const saved = await loadSimStat(reportId);
  const since = saved?.since ?? Date.now();
  const runStartedAt = Date.now();
  const stat = (x: { id: string; label: string; phone: string }) => {
    let st = simStat.get(x.id);
    if (!st) {
      const prev = saved?.sims[x.id];
      st = { id: x.id, label: x.label, phone: x.phone, tagged: false, requested: prev?.requested ?? 0, ok: prev?.ok ?? 0, miss: prev?.miss ?? 0, inflight: 0, lastReqAt: prev?.lastReqAt, lastOkAt: prev?.lastOkAt };
      simStat.set(x.id, st);
    }
    return st;
  };
  let savedAt = 0;
  const persistStat = async (force = false) => {
    if (!force && Date.now() - savedAt < 15_000) return;
    savedAt = Date.now();
    const sims: Record<string, SavedSimStat> = { ...(saved?.sims ?? {}) };
    for (const st of simStat.values()) sims[st.id] = { requested: st.requested, ok: st.ok, miss: st.miss, lastReqAt: st.lastReqAt, lastOkAt: st.lastOkAt };
    await saveSimStat(reportId, { since, sims });
  };
  const simMiss = new Map<string, number>();   // simId → ketma-ket kelmagan SMS soni
  const simBench = new Map<string, number>();  // simId → shu vaqtgacha chetlatilgan (ms)
  const simLat = new Map<string, number[]>();   // simId → oxirgi kod kelish vaqtlari (ms)
  const simExtra = new Map<string, number>();   // simId → kech kod kuzatilgani uchun qo'shimcha kutish (ms)
  const lateSeen = new Set<number>();           // «egasiz» kech kod sifatida sanalgan SMS id'lari
  const simLastMiss = new Map<string, { reqAt: number; at: number }>(); // simId → oxirgi «kelmadi» bo'lgan ish (so'ralgan / yopilgan vaqt)
  let lastSmsReqAt = 0;
  let lastSampleAt = 0;
  const simRestLvl = new Map<string, number>(); // simId → nechanchi dam bosqichi (0 — normal)
  const simRestFrom = new Map<string, number>(); // simId → dam qaysi so'rovdan keyin boshlangan (requestedAt)
  // SIM bo'yicha kutish muddati: sozlama (default 120 s) yoki shu SIMning kod kelish tezligiga qarab
  // (p90 × 2) — qaysi katta bo'lsa; kech kodlar kuzatilsa qo'shimcha. SIM_TIMEOUT_MAX_MS dan oshmaydi.
  const simTimeout = (simId: string): number => {
    const extra = simExtra.get(simId) ?? 0;
    if (extra > 0) return Math.min(SIM_TIMEOUT_MAX_MS, smsTimeoutMs + extra);
    const lat = [...(simLat.get(simId) ?? [])].sort((a, b) => a - b);
    if (lat.length >= 3) {
      const med = lat[Math.floor(lat.length / 2)]!;
      return Math.min(smsTimeoutMs, Math.max(45_000, med * 5));
    }
    return smsTimeoutMs;
  };
  let simRr = 0;
  const simSig = (l: ActiveSim[]) => l.map((x) => `${x.id}:${x.phone}:${x.tagged ? 1 : 0}`).join(',');
  const simName = (x: { label: string; phone: string }) => `${x.label} …${x.phone.slice(-4)}`;
  const usableSims = () => { const now = Date.now(); const u = sims.filter((x) => (simBench.get(x.id) ?? 0) <= now); return u.length ? u : sims; };
  // Har SIM o'z webhook (?sim=s1..s4) yoki slotiga ega — ko'p SIM bo'lsa DOIM parallel oyna (N × SMS_WINDOW).
  const perSimMode = () => sims.length > 1;
  // Oyna: ishlatiladigan har SIMga SMS_WINDOW; dam olayotgan SIMning kutayotgan ishlari ALOHIDA hisob —
  // ular boshqa SIMning joyini band qilmasin (aks holda bitta SIM jimib qolsa umumiy tezlik ikki barobar tushardi).
  const windowCap = () => {
    if (!perSimMode()) return SMS_WINDOW;
    const u = new Set(usableSims().map((x) => x.id));
    return SMS_WINDOW * u.size + inflight.filter((it) => !u.has(it.simId)).length;
  };
  // Har SIMga yuborilayotgan (hali inflight'ga tushmagan) so'rovlar rezervi — parallel Step-2 oqimlari
  // bitta SIMga 3/3 dan ortiq (masalan 5/3) yubormasligi uchun qat'iy hisob.
  const simPending = new Map<string, number>();
  const simLoad = (id: string) =>
    inflight.reduce((n, it) => n + (it.simId === id ? 1 : 0), 0) + (simPending.get(id) ?? 0);
  const hasFreeSimSlot = (): boolean => usableSims().some((s) => simLoad(s.id) < SMS_WINDOW);
  // Monitoring captchasi oldindan yechilib, SIM sloti bo'shashini 0ms kutishda poylab turgan tayyor sessiyalar
  let readyPreSolved = 0;
  const slotWaiters: Array<() => void> = [];
  const notifySlotAvailable = (maxWake = 1): void => {
    let n = 0;
    while (n < maxWake && slotWaiters.length > 0) {
      const wake = slotWaiters.shift()!;
      wake();
      n++;
    }
  };
  const waitForSimSlot = (timeoutMs = 1000): Promise<void> =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = slotWaiters.indexOf(finish);
        if (idx >= 0) slotWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      slotWaiters.push(finish);
    });
  // Keyingi SMS qaysi SIMga so'raladi: eng kam yuklangani (qat'iy < SMS_WINDOW). null → hammasi 3/3 band.
  function pickSim(): ActiveSim | null {
    const u = usableSims();
    if (u.length === 0) return null;
    let best: ActiveSim | null = null, bestLoad = Infinity;
    for (let i = 0; i < u.length; i++) {
      const cand = u[(simRr + i) % u.length]!;
      const load = simLoad(cand.id);
      if (load >= SMS_WINDOW) continue;
      if (load < bestLoad) { best = cand; bestLoad = load; }
    }
    if (best) simRr = (u.indexOf(best) + 1) % u.length;
    return best;
  }
  // Monitor uchun jonli surat (har holat o'zgarganda yangilanadi — arzon, faqat xotira).
  const publish = () => {
    const now = Date.now();
    for (const x of sims) {
      const st = stat(x); st.label = x.label; st.phone = x.phone; st.tagged = x.tagged;
      st.inflight = inflight.reduce((n, it) => n + (it.simId === x.id ? 1 : 0), 0);
      st.benchedUntil = (simBench.get(x.id) ?? 0) > now ? simBench.get(x.id) : undefined;
      st.timeoutMs = simTimeout(x.id);
      st.restLvl = simRestLvl.get(x.id) ?? 0;
      st.waiting = inflight.filter((it) => it.simId === x.id).map((it) => ({ pinfl: it.pinfl, work: it.workNumber, at: it.requestedAt, until: it.requestedAt + simTimeout(x.id), tries: it.tries }));
    }
    const active = new Set(sims.map((x) => x.id));
    RUN_INFO.set(reportId, { startedAt: runStartedAt, since, perSim: perSimMode(), window: windowCap(), readySessions: readyPreSolved, sims: [...simStat.values()].filter((x) => active.has(x.id)) });
    writeRuntimeSnapshot(reportId);
    void persistStat();
  };
  publish();
  if (sims.length > 1) log(`SIM: ${sims.map(simName).join(', ')} · ${perSimMode() ? `parallel ${windowCap()} SMS` : `umumiy pool ${windowCap()} SMS (slotlar oʻrganilmoqda)`}`);

  async function finalizeClient(clientId: number, pinfl: string): Promise<void> {
    const ce = clientEngines.get(clientId);
    if (ce) {
      ce.sessionLocked = false;
      ce.close();
      clientEngines.delete(clientId);
    }
    const bad = smsBad.get(clientId);
    const attemptNo = cliAttempt.get(clientId) ?? 1;
    const m = cliMeta.get(clientId) ?? { cases: 0, ours: 0, other: 0 };
    if (bad && attemptNo < MAX_SMS_ATTEMPTS) {
      // Biror SMS kelmadi — mijozni QAYTA NAVBATGA (PENDING).
      // MUHIM: 1-bosqichda olingan MibCase qatorlarini O'CHIRMAYMIZ (aks holda jami ishlar soni sakraydi
      // va 2-bosqich qidiruvi bu mijozni ko'rmay qoladi); syncClientCases workNumber bo'yicha joyida yangilaydi.
      await prisma.mibClient.update({ where: { id: clientId }, data: { status: 'PENDING', error: `SMS kelmadi — qayta urinadi (${attemptNo}/${MAX_SMS_ATTEMPTS})` } });
      log(`${pinfl} ↻ SMS kelmadi — qayta navbatga (${attemptNo}/${MAX_SMS_ATTEMPTS})`);
    } else {
      await prisma.mibClient.update({ where: { id: clientId }, data: { status: 'DONE', checkedAt: new Date(), error: bad ? 'Baʼzi SMS kelmadi — detal toʻliq emas' : null } });
      log(`${pinfl} ✓ ${m.cases} ijro · bizniki ${m.ours}${bad ? ' · baʼzi SMS kelmadi' : ''}`);
    }
    remaining.delete(clientId); smsBad.delete(clientId); cliAttempt.delete(clientId); cliMeta.delete(clientId);
    await bump();
  }

  // Bitta kodni o'sha ishning O'Z PINFL MibEngine sessiyasiga (aynan o'sha JSESSIONID + sticky IP) kiritib ko'radi.
  async function attemptCode(item: Inflight, row: { id: number; code: string; sim: string | null; raw: string | null }): Promise<boolean> {
    item.tried.add(row.code); item.tries += 1;
    log(`[sms] ${item.pinfl} · ${item.workNumber} ← kod ${row.code} (${row.sim ?? 'pool'}) tekshirilmoqda...`);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const work = (async () => {
        const step19Url = await item.engine.submitSmsCode(item.verifyFormAction, row.code);
        const d = await item.engine.fetchExecutionDetails(step19Url);
        return { step19Url, d };
      })();
      const timeout = new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('SMS kod tekshirish timeout (20s)')), 20_000);
      });
      const { d } = await Promise.race([work, timeout]);
      const valid = !!(d && d.executor && d.executor.name && d.executor.name !== 'Nomaʼlum');
      if (!valid) {
        log(`${item.pinfl} · ${item.workNumber} ⚠️ Step19 detal boʻsh (kod=${row.code}, sim=${row.sim ?? 'null'}, exec=${d?.executor?.name ?? 'null'}, len=${item.engine.lastDetailHtml?.length ?? 0})`);
        return false;
      }
      await prisma.mibSms.update({ where: { id: row.id }, data: { consumed: true } }).catch(() => {});
      if (Date.now() - lastSampleAt > 10 * 60_000 && item.engine.lastDetailHtml) {
        lastSampleAt = Date.now();
        const dir = path.join(MIB_ROOT, '_debug');
        void fs.promises.mkdir(dir, { recursive: true }).then(() => fs.promises.writeFile(path.join(dir, 'step19.html'), item.engine.lastDetailHtml)).catch(() => {});
      }
      // Belgisiz SMS to'g'ri chiqdi — u qaysi slotdan kelgan bo'lsa, o'sha slot SHU SIMniki. O'rganamiz:
      // webhook keyingi SMS'larni o'zi SIMga bog'laydi va har SIMga alohida oyna ochiladi (tezlik ×N).
      if (!row.sim && sims.length > 1) {
        const slot = parseSimSlot(row.raw);
        if (slot && (await learnSimSlot(item.simId, slot).catch(() => false))) {
          const sm = sims.find((x) => x.id === item.simId);
          log(`${sm ? simName(sm) : item.simId} → telefonda ${slot}-slot ✓`);
        }
      }
      // Klassifikatsiya (firma/isTargetFirm) allaqachon Step10 MASKASIДАN (creation'да) aniqlangan.
      // Banner buzган Step19 uni DOWNGRADE qilmaydi (ours ish Davlat bo'lib qolmasin). Step19 faqat
      // UPGRADE qiladi — Step10 bo'sh/noaniq bo'lса, detalда real target kreditor topilса.
      const f19 = resolveCreditor(d.creditor);
      const upgrade = f19.isTarget ? { firmName: f19.name, firmInn: f19.inn, isTargetFirm: true, creditor: d.creditor } : {};
      await prisma.mibCase.updateMany({
        where: { id: item.caseId },
        data: {
          personFullName: d.personFullName,
          executorName: d.executor.name, executorPhone: d.executor.phone, executorDept: d.executor.department,
          courtOrgan: d.court.organ, courtDocType: d.court.docType, courtDocNumber: d.court.docNumber, courtDocDate: d.court.docDate, courtEffectiveDate: d.court.effectiveDate, caseSubject: d.court.subject,
          mibReceivedDate: d.mibDates.receivedDate, mibInitiatedDate: d.mibDates.initiatedDate,
          totalAmount: d.financials.totalAmount, mainDebt: d.financials.mainDebt, executionFee: d.financials.executionFee, fine: d.financials.fine, remainingDebt: d.financials.remainingDebt,
          bankName: d.bankReceipt.bankName, bankMfo: d.bankReceipt.mfo, bankAccount: d.bankReceipt.accountNumber,
          decisions: d.decisions as any, detailFetchedAt: new Date(), error: null,
          ...upgrade,
        },
      });
      return true;
    } catch (e: any) {
      log(`${item.pinfl} · ${item.workNumber} ⚠️ SMS kod tekshirish xatosi: ${(e?.message || String(e)).slice(0, 120)}`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Mutex bilan himoyalangan tezkor SMS qabul qilgich (bloklamaydi: kelgan kodlarni va muddati o'tganlarni DARHOL yakunlaydi).
  let draining = false;
  let drainingPromise: Promise<void> | null = null;
  async function drainOnce(): Promise<void> {
    if (inflight.length === 0) return;
    if (draining && drainingPromise) return drainingPromise;
    draining = true;
    drainingPromise = (async () => {
      try {
        await Promise.resolve(); // ensures drainingPromise is assigned before finally can ever run
        while (inflight.length > 0) {
          checkStalls(Date.now());
          const minMarker = Math.min(...inflight.map((it) => it.markerId));
          const rows = await prisma.mibSms.findMany({
            where: { consumed: false, id: { gt: minMarker }, NOT: { code: '' } },
            select: { id: true, code: true, sim: true, raw: true, createdAt: true },
            orderBy: { id: 'asc' }, take: 60,
          });
          let progressed = false;
          const processSmsRow = async (row: (typeof rows)[number]): Promise<boolean> => {
            const cands = inflight.filter((it) => it.markerId < row.id && !it.tried.has(row.code) && it.tries < MAX_CODE_TRIES && (!row.sim || row.sim === it.simId));
            if (cands.length === 0) {
              const lm = row.sim ? simLastMiss.get(row.sim) : undefined;
              const isLate = !!lm && row.createdAt.getTime() >= lm.reqAt && Date.now() - lm.at < 5 * 60_000;
              if (row.sim && isLate && !lateSeen.has(row.id) && Date.now() - row.createdAt.getTime() < 60_000) {
                lateSeen.add(row.id);
                const cur = simExtra.get(row.sim) ?? 0;
                if (cur < SIM_TIMEOUT_MAX_MS) {
                  simExtra.set(row.sim, Math.min(SIM_TIMEOUT_MAX_MS, cur + 60_000));
                  const sm = sims.find((x) => x.id === row.sim);
                  if (sm) log(`⏸ ${simName(sm)} — SMS kech kelyapti, kutish ${Math.round(simTimeout(sm.id) / 60_000)} daq`);
                }
              }
              return false;
            }
            const order = [...cands.filter((c) => c.tries < MAX_CODE_TRIES - 1), ...cands.filter((c) => c.tries >= MAX_CODE_TRIES - 1)];
            for (const it of order) {
              if (!inflight.includes(it)) continue;
              if (await attemptCode(it, row)) {
                const idx = inflight.indexOf(it);
                if (idx >= 0) inflight.splice(idx, 1);
                notifySlotAvailable(1);
                const lat = simLat.get(it.simId) ?? []; lat.push(Date.now() - it.requestedAt); if (lat.length > 30) lat.shift(); simLat.set(it.simId, lat);
                await finishCase(it, true);
                return true;
              }
            }
            return false;
          };
          // Har bir SIMning kelgan SMS kodlarini PARALLEL tekshiramiz — bitta SIMning 2s HTTP javobi
          // boshqa SIMlardagi tayyor kodlarni va 19 ta pre-solved sessiyani kutdirib qo'ymaydi!
          const bySim = new Map<string, typeof rows>();
          const untaggedRows: typeof rows = [];
          for (const row of rows) {
            if (row.sim) {
              const arr = bySim.get(row.sim) ?? [];
              arr.push(row);
              bySim.set(row.sim, arr);
            } else {
              untaggedRows.push(row);
            }
          }
          if (bySim.size > 0) {
            await Promise.all(
              [...bySim.values()].map(async (simRows) => {
                for (const row of simRows) {
                  if (await processSmsRow(row)) progressed = true;
                }
              }),
            );
          }
          for (const row of untaggedRows) {
            if (await processSmsRow(row)) progressed = true;
          }
          const now = Date.now();
          for (;;) {
            const dead = inflight.find((it) => it.tries >= MAX_CODE_TRIES || now > it.requestedAt + simTimeout(it.simId));
            if (!dead) break;
            inflight.splice(inflight.indexOf(dead), 1);
            notifySlotAvailable(1);
            await finishCase(dead, false);
            progressed = true;
          }
          checkStalls(Date.now());
          publish();
          if (!progressed) break;
        }
      } catch (e: any) {
        log(`⚠️ drainOnce xatosi: ${(e?.message || String(e)).slice(0, 160)}`);
      } finally {
        draining = false;
        drainingPromise = null;
      }
    })();
    return drainingPromise;
  }

  // Kamida 1 ta SMS o'rni bo'shaguncha kutadi (fon smsWatcherLoop bilan to'qnashmaydi).
  async function waitOneSlot(): Promise<void> {
    const before = inflight.length;
    if (before === 0) return;
    while (inflight.length >= before && inflight.length > 0) {
      await drainOnce();
      if (inflight.length >= before && inflight.length > 0) await sleep(500);
    }
  }

  // Jimib qolgan SIMni aniqlaydi: FAQAT barcha 3/3 sloti to'lib qolib, birorta ham kod kelmayotgan bo'lsa
  // dam beradi. Bitta SMS yo'qolib 1/3 yoki 2/3 turib qolsa — SIMni to'xtatmaydi, qolgan slotlar to'lib ketaveradi!
  function checkStalls(now: number): void {
    if (sims.length < 2) return;
    for (const x of sims) {
      if ((simBench.get(x.id) ?? 0) > now) continue;
      const waiting = inflight.filter((it) => it.simId === x.id);
      if (waiting.length < SMS_WINDOW) continue; // faqat 3/3 to'lib qotib qolgandagina dam beramiz
      const oldest = Math.min(...waiting.map((it) => it.requestedAt));
      if ((simRestFrom.get(x.id) ?? 0) >= oldest) continue;
      const lat = [...(simLat.get(x.id) ?? [])].sort((a, b) => a - b);
      const med = lat.length ? lat[Math.floor(lat.length / 2)]! : 15_000;
      const stallAfter = Math.min(110_000, Math.max(60_000, med * 4));
      const lastOk = stat(x).lastOkAt ?? 0;
      if (now - oldest < stallAfter || lastOk > oldest) continue;
      const lvl = Math.min(SIM_REST_STEPS_SEC.length, (simRestLvl.get(x.id) ?? 0) + 1);
      const secs = SIM_REST_STEPS_SEC[lvl - 1]!;
      simRestLvl.set(x.id, lvl); simRestFrom.set(x.id, oldest);
      simBench.set(x.id, now + secs * 1000);
      const durLabel = secs < 60 ? `${secs} s` : `${secs / 60} daq`;
      log(`⏸ ${simName(x)} — 3/3 band va ${Math.round((now - oldest) / 1000)} s dan beri SMS kelmayapti · ${durLabel} dam`);
    }
  }

  // KOD → ISH moslash (noto'g'ri kiritishlarsiz, 2026-11-23). mib.uz bitta ishga 3 marta noto'g'ri kod
  // kiritilsa uni bloklaydi («Текширув коди нотўғри» ×3). Ilgari har ish kelgan hamma kodni ketma-ket sinardi:
  // bir SIMda 3 ta ish kutayotganda boshqalarning kodi bilan urinishlar tugab, ish bloklanardi. Endi:
  //   • kod faqat O'Z SIMidagi (belgisiz bo'lsa — istalgan) va kod kelishidan OLDIN so'ralgan ishlarga beriladi;
  //   • so'rov tartibida — eng eski kutayotgan ishga birinchi (SMS'lar odatda shu tartibda keladi);
  //   • har ishda oxirgi urinish O'Z kodi uchun saqlanadi: 2 ta noto'g'ri urinishi bo'lgan ishga kod faqat
  async function finishCase(item: Inflight, ok: boolean): Promise<void> {
    { const sm = sims.find((x) => x.id === item.simId); if (sm) { const st = stat(sm); if (ok) { st.ok += 1; st.lastOkAt = Date.now(); } else st.miss += 1; } }
    const simTag = sims.length > 1 ? ` · ${simName(sims.find((x) => x.id === item.simId) ?? { label: item.simId, phone: '' })}` : '';
    if (ok) {
      simMiss.set(item.simId, 0);
      log(`${item.pinfl} · ${item.workNumber} ✓ kod${simTag}`);
      if ((simRestLvl.get(item.simId) ?? 0) > 0) {
        simRestLvl.set(item.simId, 0); simBench.delete(item.simId);
        notifySlotAvailable(SMS_WINDOW);
        const sm = sims.find((x) => x.id === item.simId);
        if (sm) log(`▶ ${simName(sm)} — SMS yana kelyapti, toʻliq ishga qaytdi`);
      }
    }
    else {
      simLastMiss.set(item.simId, { reqAt: item.requestedAt, at: Date.now() });
      log(`${item.pinfl} · ${item.workNumber} ✗ SMS kelmadi${simTag}`);
      smsBad.set(item.clientId, true);
      await prisma.mibCase.updateMany({ where: { id: item.caseId }, data: { error: 'SMS kod kelmadi' } }).catch(() => {});
      // SIM ketma-ket javobsiz — boshqa SIM bor bo'lsa buni vaqtincha chetlatamiz (ishlar ularga o'tadi).
      const miss = (simMiss.get(item.simId) ?? 0) + 1;
      simMiss.set(item.simId, miss);
      const sim = sims.find((x) => x.id === item.simId);
      if (sim && miss >= SIM_MAX_MISSES && usableSims().some((x) => x.id !== sim.id) && (simBench.get(sim.id) ?? 0) <= Date.now()) {
        simBench.set(sim.id, Date.now() + SIM_COOLDOWN_MS); simMiss.set(sim.id, 0);
        log(`⏸ ${simName(sim)} — ${miss} ta SMS kelmadi, ${SIM_COOLDOWN_MS / 60_000} daq chetda`);
      }
    }
    publish();
    const rem = (remaining.get(item.clientId) ?? 1) - 1;
    remaining.set(item.clientId, rem);
    if (rem <= 0) await finalizeClient(item.clientId, item.pinfl);
  }

  // Saqlagich: MAX_CONSEC_ERRORS (5) ta ketma-ket tarmoq xatosi bo'lsa — mijozlarni PENDINGga qaytaradi.
  async function tripBreaker(clientId: number, msg: string): Promise<boolean> {
    consecErrIds.push(clientId);
    if (consecErrIds.length < MAX_CONSEC_ERRORS) return false;
    while (inflight.length) await waitOneSlot();
    const n = consecErrIds.length;
    await prisma.mibClient.updateMany({ where: { id: { in: consecErrIds }, attempts: { lt: 4 } }, data: { status: 'PENDING' } });
    consecErrIds = [];
    log(`↻ ${n} ta ketma-ket tarmoq xatosi (${msg.slice(0, 80)}) · yangi sticky IP proksilar bilan davom etilmoqda...`);
    return true;
  }

  // Mijozning mib.uz'dan qaytgan ijro ishlarini bazaga TEZ va YO'QOTISHSIZ (batch createMany + joyida update) saqlash.
  // Har ishga 2 tadan ketma-ket query yuborish va detalsiz ishlarni o'chirib-qayta-yozish o'rniga:
  //   • yangi ishlar bitta `createMany` bilan yoziladi;
  //   • mavjud ishlar (`workNumber` bo'yicha) ID va ma'lumotini yo'qotmay joyida yangilanadi.
  async function syncClientCases(
    clientId: number,
    rawCases: { workNumber: string; creditor?: string | null; monitoringUrl?: string | null }[],
    listOnly: boolean,
  ): Promise<{ total: number; ours: number; other: number; reused: number; ourItems: { workNumber: string; monitoringUrl: string; caseId: number }[] }> {
    const uniqCases: typeof rawCases = [];
    const seenWn = new Set<string>();
    for (const c of rawCases) {
      if (!c.workNumber || seenWn.has(c.workNumber)) continue;
      seenWn.add(c.workNumber);
      uniqCases.push(c);
    }

    const existing = await prisma.mibCase.findMany({
      where: { clientId, archivedAt: null },
      orderBy: [{ detailFetchedAt: 'desc' }, { id: 'asc' }],
    });
    const byWn = new Map<string, (typeof existing)[number]>();
    const staleIds: number[] = [];
    for (const row of existing) {
      if (seenWn.has(row.workNumber) && !byWn.has(row.workNumber)) {
        byWn.set(row.workNumber, row);
      } else if (!row.detailFetchedAt) {
        staleIds.push(row.id);
      }
    }
    if (staleIds.length > 0) {
      await prisma.mibCase.deleteMany({ where: { id: { in: staleIds } } });
    }

    const reuseCutoff = Date.now() - DETAIL_REUSE_MS;
    let ours = 0, other = 0, reused = 0;
    const ourItems: { workNumber: string; monitoringUrl: string; caseId: number }[] = [];
    const batchCreate: {
      clientId: number;
      workNumber: string;
      monitoringUrl: string | null;
      creditor: string | null;
      firmName: string | null;
      firmInn: string | null;
      isTargetFirm: boolean;
      error: string | null;
    }[] = [];
    const updates: Promise<unknown>[] = [];

    for (const c of uniqCases) {
      const credStr = (c.creditor ?? '').trim();
      const f0 = resolveCreditor(credStr);
      const isOurs = credStr === '' ? true : (f0.isTarget || creditorIsOurs(credStr, firmWordsList));
      const prev = byWn.get(c.workNumber);

      if (prev && prev.detailFetchedAt && prev.detailFetchedAt.getTime() >= reuseCutoff) {
        if (c.monitoringUrl && c.monitoringUrl !== prev.monitoringUrl) {
          updates.push(prisma.mibCase.update({ where: { id: prev.id }, data: { monitoringUrl: c.monitoringUrl } }));
        }
        if (isOurs || prev.isTargetFirm) ours += 1; else other += 1;
        reused += 1;
        continue;
      }

      const defaultErr = !isOurs
        ? 'Boshqa kreditor — detal olinmadi'
        : listOnly
          ? 'Detal navbatda (2-bosqich)'
          : (cfg.deepDetail && !sims.length ? 'SMS telefon raqami sozlanmagan' : prev?.error ?? null);

      if (prev) {
        if (!isOurs) {
          other += 1;
          if (prev.error !== defaultErr || (c.monitoringUrl && c.monitoringUrl !== prev.monitoringUrl)) {
            updates.push(prisma.mibCase.update({ where: { id: prev.id }, data: { monitoringUrl: c.monitoringUrl ?? prev.monitoringUrl, error: defaultErr } }));
          }
          continue;
        }
        ours += 1;
        if (!listOnly && cfg.deepDetail && sims.length && c.monitoringUrl) {
          if (c.monitoringUrl !== prev.monitoringUrl) {
            updates.push(prisma.mibCase.update({ where: { id: prev.id }, data: { monitoringUrl: c.monitoringUrl } }));
          }
          ourItems.push({ workNumber: c.workNumber, monitoringUrl: c.monitoringUrl, caseId: prev.id });
        } else if (prev.error !== defaultErr || (c.monitoringUrl && c.monitoringUrl !== prev.monitoringUrl)) {
          updates.push(prisma.mibCase.update({ where: { id: prev.id }, data: { monitoringUrl: c.monitoringUrl ?? prev.monitoringUrl, error: defaultErr } }));
        }
        continue;
      }

      if (!isOurs) {
        other += 1;
        batchCreate.push({
          clientId, workNumber: c.workNumber, monitoringUrl: c.monitoringUrl ?? null,
          creditor: c.creditor ?? null, firmName: f0.name, firmInn: f0.inn, isTargetFirm: f0.isTarget, error: defaultErr,
        });
        continue;
      }

      ours += 1;
      if (!listOnly && cfg.deepDetail && sims.length && c.monitoringUrl) {
        const created = await prisma.mibCase.create({
          data: {
            clientId, workNumber: c.workNumber, monitoringUrl: c.monitoringUrl,
            creditor: c.creditor ?? null, firmName: f0.name, firmInn: f0.inn, isTargetFirm: f0.isTarget,
          },
        });
        ourItems.push({ workNumber: c.workNumber, monitoringUrl: c.monitoringUrl, caseId: created.id });
      } else {
        batchCreate.push({
          clientId, workNumber: c.workNumber, monitoringUrl: c.monitoringUrl ?? null,
          creditor: c.creditor ?? null, firmName: f0.name, firmInn: f0.inn, isTargetFirm: f0.isTarget, error: defaultErr,
        });
      }
    }

    if (batchCreate.length > 0) await prisma.mibCase.createMany({ data: batchCreate });
    if (updates.length > 0) await Promise.all(updates);
    return { total: uniqCases.length, ours, other, reused, ourItems };
  }

  // 1-bosqich uchun qayta ishlatiladigan (warm) sessiyalar puli: har PINFLda noldan TLS + initSession + close
  // qilish o'rniga har slot o'z sticky proxy + JSESSIONID + /sc ECDH kalitini 35 so'rov / 15 daqiqagacha saqlaydi.
  const STEP1_SLOTS = 10;
  const step1Pool: { engine: MibEngine | null }[] = Array.from({ length: STEP1_SLOTS }, () => ({ engine: null }));

  async function prepareSlotDebtPage(slotIdx: number): Promise<{ engine: MibEngine; debtPageHtml: string }> {
    const slotKey = `step1:${slotIdx}`;
    const slot = step1Pool[slotIdx]!;
    let restoredFromDb = false;
    if (!slot.engine) {
      slot.engine = new MibEngine(cfg.baseUrl, { captcha, log });
      const saved = await prisma.mibSessionState.findUnique({ where: { slotKey } }).catch(() => null);
      if (saved && slot.engine.restoreSessionState(saved)) {
        restoredFromDb = true;
      }
    }
    const eng = slot.engine;
    const persistSlot = () => {
      const st = eng.exportSessionState();
      if (!st) return;
      void prisma.mibSessionState.upsert({
        where: { slotKey },
        create: { slotKey, ...st },
        update: st,
      }).catch(() => {});
    };
    const isValidDebtPage = (html: string) => /id="tab_pinfl"|Wicket\.Ajax/i.test(html);
    if (!eng.needsSessionRefresh()) {
      const homeHtml = await eng.request('/home').then((r) => r.text());
      const debtPageHtml = await eng.getDebtSearchPage(homeHtml);
      if (isValidDebtPage(debtPageHtml)) {
        if (!restoredFromDb) persistSlot();
        return { engine: eng, debtPageHtml };
      }
      // Sessiya eskirgan bo'lishi mumkin — avval o'sha sog'lom proksining o'zida toza sessiya ochib ko'ramiz
      const sameProxySess = await eng.initSession();
      const retryDebtHtml = await eng.getDebtSearchPage(sameProxySess.homeHtml);
      if (isValidDebtPage(retryDebtHtml)) {
        persistSlot();
        return { engine: eng, debtPageHtml: retryDebtHtml };
      }
    } else if (eng.jsessionid) {
      eng.rotateProxy();
    }
    const { homeHtml } = await eng.initSession();
    const debtPageHtml = await eng.getDebtSearchPage(homeHtml);
    if (!isValidDebtPage(debtPageHtml)) {
      eng.rotateProxy();
      const fresh = await eng.initSession();
      const freshDebt = await eng.getDebtSearchPage(fresh.homeHtml);
      persistSlot();
      return { engine: eng, debtPageHtml: freshDebt };
    }
    persistSlot();
    return { engine: eng, debtPageHtml };
  }

  // Multi-Worker Parallel PINFL Pipeline: har slot o'zining warm MibEngine va sticky proxy sessiyasini qayta ishlatadi
  async function executePinflSearchParallel(
    client: { id: number; pinfl: string; attempts?: number | null; checkedAt?: Date | null },
    slotIdx: number,
  ): Promise<boolean> {
    await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'RUNNING' } }).catch(() => {});
    try {
      const { engine: localEngine, debtPageHtml } = await prepareSlotDebtPage(slotIdx);
      const search = await localEngine.searchDebtsByPinfl(client.pinfl, debtPageHtml);

      if (!search.success) {
        const currentAttempts = (client.attempts ?? 0) + 1;
        const reason = search.message || 'qidiruv muvaffaqiyatsiz';
        if (/WAF|proxy|timeout|socket|network|401|429|403|502|503|rate|ECONNRESET|ETIMEDOUT|blok/i.test(reason)) {
          localEngine.rotateProxy();
        }
        const exhausted = currentAttempts >= 4;
        if (exhausted) {
          log(`${client.pinfl} ✗ FAILED (${currentAttempts}/4 urinish) · ${reason}`);
          await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'FAILED', attempts: currentAttempts, checkedAt: new Date(), error: reason.slice(0, 180) } });
        } else {
          log(`↻ ${client.pinfl} · PENDING (${currentAttempts}/4) · ${reason}`);
          await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'PENDING', attempts: currentAttempts, checkedAt: client.checkedAt ?? null, error: reason.slice(0, 180) } });
        }
        return true;
      }

      consecErrIds = [];
      if (!search.cases || search.cases.length === 0) {
        log(`${client.pinfl} — MIBda qarzi yoʻq`);
        await prisma.mibCase.updateMany({ where: { clientId: client.id, detailFetchedAt: null, archivedAt: null }, data: { archivedAt: new Date() } }).catch(() => {});
        await prisma.mibClient.update({
          where: { id: client.id },
          data: { status: 'CLEAN', attempts: 0, fio2: search.fio || null, totalDebt: search.totalDebt || null, currentDebt: search.currentDebt || null, checkedAt: new Date(), error: null },
        });
        await bump();
        return true;
      }

      const synced = await syncClientCases(client.id, search.cases, true);
      // MONOTONIK STATE: faqat haqiqatan detali olinmagan bizniki ish bo'lsagina 2-bosqichga qo'yamiz
      // (qayta tekshirishda 1-sahifadagi barcha bizniki ishlar allaqachon olingan bo'lsa, darhol DONE).
      const needDetailCnt = synced.ours > 0
        ? await prisma.mibCase.count({ where: { clientId: client.id, isTargetFirm: true, detailFetchedAt: null, archivedAt: null } })
        : 0;
      const needStep2 = needDetailCnt > 0 && cfg.twoPhase && cfg.deepDetail && sims.length > 0;
      await prisma.mibClient.update({
        where: { id: client.id },
        data: {
          fio2: search.fio || null,
          totalDebt: search.totalDebt || null,
          currentDebt: search.currentDebt || null,
          status: needStep2 ? 'PENDING' : 'DONE',
          attempts: 0,
          checkedAt: new Date(),
          error: needStep2 ? 'Roʻyxat olindi — detal navbatda' : null,
        },
      });
      log(`${client.pinfl} ≡ ${synced.total} ijro · bizniki ${synced.ours} (${needStep2 ? '2-bosqich navbatga' : 'yakunlandi'})`);
      if (!needStep2) await bump();
      return true;
    } catch (e: any) {
      const msg = e?.message || String(e);
      log(`${client.pinfl} ✗ ${msg.slice(0, 160)}`);
      step1Pool[slotIdx]?.engine?.rotateProxy();
      const currentAttempts = (client.attempts ?? 0) + 1;
      const isTransient = /WAF|proxy|timeout|socket|network|fetch failed|UND_ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|aborted|401|429|403|502|503/i.test(msg);
      const keepPending = isTransient && currentAttempts < 4;
      await prisma.mibClient.update({
        where: { id: client.id },
        data: {
          status: keepPending ? 'PENDING' : 'FAILED',
          attempts: currentAttempts,
          error: msg.slice(0, 180),
          ...(keepPending ? {} : { checkedAt: new Date() }),
        },
      });
      return true;
    }
  }

  // Bitta PENDING mijozни qidirib, bizники ishlarига SMS so'raydi (pipeline'ga qo'shadi).
  // false → PENDING mijoz qolmadi.
  //   mode — PARALLEL 2 bosqich uchun (2026-11-24): 'list' → faqat ro'yxati hali olinmagan mijoz (SMS'siz);
  //   'detail' → detal kerak bo'lgan mijoz (SMS bilan): avval qayta navbatdagi, so'ng ro'yxati olingan-u
  //   bizniki ishi detalsiz turgan mijoz. mode berilmasa — oddiy rejim (navbatdagi keyingi mijoz).
  let step2ClaimLock: Promise<void> = Promise.resolve();
  async function claimStep2Client(mode?: 'list' | 'detail') {
    const prev = step2ClaimLock;
    let release!: () => void;
    step2ClaimLock = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      const order = [{ attempts: 'asc' as const }, { checkedAt: 'asc' as const }, { id: 'asc' as const }];
      const client = mode === 'list'
        ? (await prisma.mibClient.findFirst({ where: { reportId, status: 'PENDING', checkedAt: null, attempts: 0 }, orderBy: [{ id: 'asc' }] }))
          ?? (await prisma.mibClient.findFirst({ where: { reportId, status: 'PENDING', checkedAt: null }, orderBy: order }))
        : mode === 'detail'
          ? await prisma.mibClient.findFirst({
              where: {
                reportId,
                status: { in: ['PENDING', 'DONE'] },
                checkedAt: { not: null },
                attempts: { lt: MAX_DETAIL_ATTEMPTS },
                cases: { some: { isTargetFirm: true, detailFetchedAt: null, archivedAt: null } },
              },
              orderBy: order,
            })
          : (await prisma.mibClient.findFirst({ where: { reportId, status: 'PENDING', attempts: 0 }, orderBy: [{ id: 'asc' }] }))
            ?? (await prisma.mibClient.findFirst({ where: { reportId, status: 'PENDING' }, orderBy: order }));
      if (!client) return null;
      const claimed = await prisma.mibClient.updateMany({
        where: { id: client.id, status: mode === 'detail' ? { in: ['PENDING', 'DONE'] } : 'PENDING' },
        data: { status: 'RUNNING', attempts: { increment: 1 } },
      });
      return claimed.count > 0 ? client : null;
    } finally {
      release();
    }
  }

  async function searchAndQueue(mode?: 'list' | 'detail'): Promise<boolean> {
    await drainOnce();

    const client = await claimStep2Client(mode);
    if (!client) return false;

    const fresh = await getMibConfig().catch(() => null);
    if (fresh) { cfg.deepDetail = fresh.deepDetail; cfg.twoPhase = fresh.twoPhase; }
    const freshSims = await getActiveSims().catch(() => null);
    if (freshSims && simSig(freshSims) !== simSig(sims)) {
      sims = freshSims;
      log(`SIM: ${sims.length ? sims.map(simName).join(', ') : 'ishlayotgan SIM yoʻq'} · ${perSimMode() ? 'parallel' : 'umumiy pool'} ${windowCap()} SMS`);
      publish();
    }
    const attemptNo = (client.attempts ?? 0) + 1;
    const listOnly = mode === 'detail' ? false : (cfg.deepDetail && sims.length > 0 && (mode === 'list' || (mode === undefined && cfg.twoPhase && (client.attempts ?? 0) === 0)));

    // HAR BIR STEP-2 PINFL O'ZINING SHAXSIY IZOLYATSIYALANGAN SESSIYASIDA (1 sticky IP + 1 JSESSIONID) ISHLAYDI:
    // boshqa PINFLning qidiruvi yoki xatosi bu PINFLning kutayotgan SMS verify_form sessiyasiga mutlaqo tegmaydi!
    const pinflEngine = new MibEngine(cfg.baseUrl, { captcha, log });
    try {
      let { homeHtml } = await pinflEngine.initSession();
      let pinflDebtPage = await pinflEngine.getDebtSearchPage(homeHtml);
      if (!/id="tab_pinfl"|Wicket\.Ajax/i.test(pinflDebtPage)) {
        pinflEngine.rotateProxy();
        ({ homeHtml } = await pinflEngine.initSession());
        pinflDebtPage = await pinflEngine.getDebtSearchPage(homeHtml);
      }
      if (!/id="tab_pinfl"|Wicket\.Ajax/i.test(pinflDebtPage)) {
        throw new Error('mib.uz PINFL qidiruv formasini qaytarmadi (blok yoki texnik ishlar)');
      }
      const search = await pinflEngine.searchDebtsByPinfl(client.pinfl, pinflDebtPage);

      if (!search.success) {
        pinflEngine.close();
        const currentAttempts = (client.attempts ?? 0) + 1;
        const reason = search.message || 'qidiruv muvaffaqiyatsiz';
        const exhausted = currentAttempts >= 4;
        const hasStep1List = !!client.checkedAt;
        if (exhausted) {
          if (hasStep1List) {
            log(`${client.pinfl} · 2-bosqich urinish tugadi (${currentAttempts}/4) — 1-bosqich roʻyxati saqlandi · ${reason}`);
            await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'DONE', attempts: currentAttempts, error: `Detal olinmadi (${currentAttempts}/4): ${reason}`.slice(0, 180) } });
          } else {
            log(`${client.pinfl} ✗ FAILED (${currentAttempts}/4 urinish) · ${reason}`);
            await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'FAILED', attempts: currentAttempts, checkedAt: new Date(), error: reason.slice(0, 180) } });
          }
        } else {
          log(`↻ ${client.pinfl} · PENDING (${currentAttempts}/4) · ${reason}`);
          await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'PENDING', attempts: currentAttempts, checkedAt: client.checkedAt ?? null, error: reason.slice(0, 180) } });
        }
        const isProxyOrWaf = /WAF|proxy|timeout|socket|network|401|429|403|502|503|rate|ECONNRESET|ETIMEDOUT/i.test(reason);
        if (isProxyOrWaf && (await tripBreaker(client.id, reason))) return true;
        return true;
      }

      consecErrIds = [];
      if (!search.cases || search.cases.length === 0) {
        pinflEngine.close();
        log(`${client.pinfl} — MIBda qarzi yoʻq`);
        await prisma.mibCase.updateMany({ where: { clientId: client.id, detailFetchedAt: null, archivedAt: null }, data: { archivedAt: new Date() } }).catch(() => {});
        await prisma.mibClient.update({ where: { id: client.id }, data: { status: 'CLEAN', attempts: 0, fio2: search.fio || null, totalDebt: search.totalDebt || null, currentDebt: search.currentDebt || null, checkedAt: new Date(), error: null } });
        await bump();
        return true;
      }

      await prisma.mibClient.update({ where: { id: client.id }, data: { fio2: search.fio || null, totalDebt: search.totalDebt || null, currentDebt: search.currentDebt || null } });
      const synced = await syncClientCases(client.id, search.cases, listOnly);
      const { ours, other, reused, ourItems } = synced;
      if (listOnly) {
        pinflEngine.close();
        const needStep2 = ours > 0 && cfg.twoPhase && cfg.deepDetail && sims.length > 0;
        await prisma.mibClient.update({
          where: { id: client.id },
          data: {
            status: needStep2 ? 'PENDING' : 'DONE',
            attempts: 0,
            checkedAt: new Date(),
            error: needStep2 ? 'Roʻyxat olindi — detal navbatda' : null,
          },
        });
        log(`${client.pinfl} ≡ ${synced.total} ijro · bizniki ${ours} (${needStep2 ? '2-bosqich navbatga' : 'yakunlandi'})`);
        if (!needStep2) await bump();
        return true;
      }

      if (reused) log(`${client.pinfl} · ${reused} ta ish detali qayta ishlatildi (SMS'siz), yangi: ${ourItems.length}`);
      cliMeta.set(client.id, { cases: search.cases.length, ours, other });
      cliAttempt.set(client.id, attemptNo);
      if (ourItems.length === 0) {
        pinflEngine.close();
        await finalizeClient(client.id, client.pinfl);
        return true;
      }

      // Shu PINFL ostidagi barcha ishlar va SMS kodlar bitguncha bu MibEngine (IP + JSESSIONID) qulflanadi!
      pinflEngine.sessionLocked = true;
      clientEngines.set(client.id, pinflEngine);
      remaining.set(client.id, ourItems.length);

      for (const it of ourItems) {
        let sim: ActiveSim | null = null;
        let simReserved = false;
        let markerId = 0;
        const releaseReserved = (notify = true) => {
          if (sim && simReserved) {
            simPending.set(sim.id, Math.max(0, (simPending.get(sim.id) ?? 1) - 1));
            simReserved = false;
            if (notify) notifySlotAvailable(1);
          }
        };
        const acquireSlot = async () => {
          sim = null;
          readyPreSolved += 1;
          publish();
          try {
            while (!sim) {
              if (!(await stillRunning(reportId))) throw new Error('Toʻxtatildi');
              if (pinflEngine.needsSessionRefresh(13 * 60_000, 999)) {
                throw new Error('Wicket sessiya muddati (15 daq) yaqinlashdi — yangi sessiyada qayta uriniladi');
              }
              sim = pickSim();
              if (!sim) {
                await waitForSimSlot(1000);
              }
            }
            simPending.set(sim.id, (simPending.get(sim.id) ?? 0) + 1);
            simReserved = true;
          } finally {
            readyPreSolved = Math.max(0, readyPreSolved - 1);
          }
          const gap = lastSmsReqAt + SMS_GAP_MS - Date.now();
          if (gap > 0) await sleep(gap);
          markerId = await maxSmsId();
          return { phone: sim.phone, onFailed: () => releaseReserved(true) };
        };

        let sms: Awaited<ReturnType<typeof pinflEngine.prepareAndRequestSms>> | null = null;
        let notReq = '';
        try {
          for (let tryNo = 1; tryNo <= 2 && !sms; tryNo++) {
            try {
              sms = await pinflEngine.prepareAndRequestSms(it.monitoringUrl, client.pinfl, it.workNumber, '', acquireSlot);
            } catch (e) {
              releaseReserved();
              if (!(e instanceof MibSmsNotRequested)) throw e;
              notReq = e.message;
              if (e.kind !== 'captcha') break;
              await sleep(400);
            }
          }
          if (sms && sim) {
            const chosenSim: ActiveSim = sim;
            lastSmsReqAt = Date.now();
            inflight.push({
              clientId: client.id, pinfl: client.pinfl, workNumber: it.workNumber, caseId: it.caseId,
              verifyFormAction: sms.verifyFormAction, markerId, simId: chosenSim.id, requestedAt: Date.now(),
              tried: new Set(), tries: 0, engine: pinflEngine,
            });
            releaseReserved(false);
            { const st = stat(chosenSim); st.requested += 1; st.lastReqAt = Date.now(); }
            publish();
            log(`${client.pinfl} · ${it.workNumber} → SMS${sims.length > 1 ? ` · ${simName(chosenSim)}` : ''}`);
          } else {
            releaseReserved();
          }
        } finally {
          releaseReserved();
        }
        if (!sms) {
          log(`${client.pinfl} · ${it.workNumber} ✗ ${notReq}`);
          smsBad.set(client.id, true);
          await prisma.mibCase.updateMany({ where: { id: it.caseId }, data: { error: notReq.slice(0, 180) } }).catch(() => {});
          const rem = (remaining.get(client.id) ?? 1) - 1;
          remaining.set(client.id, rem);
          if (rem <= 0) await finalizeClient(client.id, client.pinfl);
          continue;
        }
      }
      return true;
    } catch (e) {
      const msg = (e as Error).message || String(e);
      log(`${client.pinfl} ✗ ${msg.slice(0, 160)}`);
      // Agar bu mijozning biron SMS'i uchishda bo'lmasa, sessiyasini darhol yopamiz;
      // aks holda uchishdagi ishlari o'z sessiyasida tugab finalizeClient'da yopiladi.
      if (!inflight.some((x) => x.clientId === client.id)) {
        pinflEngine.sessionLocked = false;
        pinflEngine.close();
        clientEngines.delete(client.id);
        remaining.delete(client.id); smsBad.delete(client.id); cliAttempt.delete(client.id); cliMeta.delete(client.id);
        const currentAttempts = (client.attempts ?? 0) + 1;
        const isTransient = /WAF|proxy|timeout|socket|network|fetch failed|UND_ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|aborted|401|429|403|502|503|sessiya muddati/i.test(msg);
        const keepPending = isTransient && currentAttempts < 4;
        const hasStep1List = !!client.checkedAt;
        await prisma.mibClient.update({
          where: { id: client.id },
          data: {
            status: keepPending ? 'PENDING' : hasStep1List ? 'DONE' : 'FAILED',
            error: (keepPending ? msg : hasStep1List ? `Detal olinmadi (${currentAttempts}/4): ${msg}` : msg).slice(0, 180),
            ...(keepPending || hasStep1List ? {} : { checkedAt: new Date() }),
          },
        });
      } else {
        // Ba'zi ishlari inflight'ga tushgan, qolganlarida istisno chiqdi — remaining'ni moslaymiz
        const activeCnt = inflight.filter((x) => x.clientId === client.id).length;
        smsBad.set(client.id, true);
        remaining.set(client.id, activeCnt);
      }
      await tripBreaker(client.id, msg);
      return true;
    }
  }

  // ── HAQIQIY 3 OQIMLI PARALLEL KONVEYER ────────────────────────────────────
  //   1) smsWatcherLoop: har 1.5 soniyada bazaga kelgan SMS OTP kodlarni DARHOL o'z PINFL sessiyasida tasdiqlaydi;
  //   2) step1Loop: 8 ta alohida sticky IP slotida 1-bosqich (checkedAt: null) ro'yxatlarini to'xtovsiz oladi;
  //   3) step2Loop: 1-bosqichni ushlab qolmasdan parallel ravishda 6 talik SMS oynasini (2 SIM × 3) to'ldirib boradi.
  try {
    let step1Finished = false;
    let workersDone = false;

    const smsWatcherLoop = async () => {
      log(`[sms] smsWatcherLoop ishga tushdi`);
      while (!workersDone || inflight.length > 0) {
        if (inflight.length > 0) await drainOnce().catch((e) => log(`⚠️ smsWatcherLoop xatosi: ${(e as Error).message}`));
        if (workersDone && inflight.length === 0) break;
        await sleep(500);
      }
    };

    let claimLock: Promise<void> = Promise.resolve();
    const claimNextStep1 = async () => {
      let picked: { id: number; pinfl: string; attempts: number; checkedAt: Date | null } | null = null;
      const prev = claimLock;
      let release!: () => void;
      claimLock = new Promise<void>((r) => { release = r; });
      await prev;
      try {
        const cand = await prisma.mibClient.findFirst({
          where: { reportId, status: 'PENDING', checkedAt: null },
          orderBy: [{ attempts: 'asc' }, { id: 'asc' }],
          select: { id: true, pinfl: true, attempts: true, checkedAt: true },
        });
        if (cand) {
          await prisma.mibClient.update({ where: { id: cand.id }, data: { status: 'RUNNING' } });
          picked = cand;
        }
      } finally {
        release();
      }
      return picked;
    };

    const step1Loop = async () => {
      log(`⚡️ 1-bosqich: ${STEP1_SLOTS} ta mustaqil oqim (kutishsiz) ishga tushirildi...`);
      await Promise.all(
        Array.from({ length: STEP1_SLOTS }, async (_, slotIdx) => {
          if (slotIdx > 0) await sleep(slotIdx * 250);
          while (await stillRunning(reportId)) {
            const client = await claimNextStep1();
            if (!client) break;
            await executePinflSearchParallel(client, slotIdx);
          }
        }),
      );
      step1Finished = true;
    };

    const STEP2_BASE_SLOTS = 30;
    const STEP2_MAX_SLOTS = 50;
    let activeStep2Cap = STEP2_BASE_SLOTS;
    let lastBoostAt = 0;
    const step2Loop = async () => {
      log(`⚡️ 2-bosqich: ${STEP2_BASE_SLOTS}..${STEP2_MAX_SLOTS} smart avto-oqim (${sims.length} SIM × ${SMS_WINDOW} = ${windowCap()} SMS oyna) ishga tushirildi...`);
      await Promise.all(
        Array.from({ length: STEP2_MAX_SLOTS }, async (_, workerIdx) => {
          if (workerIdx > 0) await sleep(Math.min(workerIdx, STEP2_BASE_SLOTS) * 60);
          while (await stillRunning(reportId)) {
            const liveCfg = await getMibConfig().catch(() => null);
            if (liveCfg) { cfg.deepDetail = liveCfg.deepDetail; cfg.twoPhase = liveCfg.twoPhase; }
            const freshSims = await getActiveSims().catch(() => null);
            if (freshSims && freshSims.length > 0 && simSig(freshSims) !== simSig(sims)) {
              sims = freshSims;
              notifySlotAvailable(SMS_WINDOW * sims.length);
              log(`SIM: ${sims.map(simName).join(', ')} · parallel ${windowCap()} SMS`);
              publish();
            }
            if (!(cfg.deepDetail && sims.length > 0)) {
              if (step1Finished) break;
              await sleep(3000);
              continue;
            }
            await drainOnce();
            // Tayyor (captcha yechilgan) sessiyalar buferi: 120% × (SIM × 3), min 15, max 25 ta.
            // Smart Boost: tayyor sessiya < 10 ga tushsa har 3s da +10 tadan worker (max 50) avtomatik ulanadi;
            // bufer to'lgach 15s da asta-sekin 30 ga qaytadi.
            const readyTarget = Math.min(25, Math.max(15, Math.ceil(sims.length * SMS_WINDOW * 1.2)));
            const nowTs = Date.now();
            if (readyPreSolved < 10 && activeStep2Cap < STEP2_MAX_SLOTS && nowTs - lastBoostAt >= 3000) {
              activeStep2Cap = Math.min(STEP2_MAX_SLOTS, activeStep2Cap + 10);
              lastBoostAt = nowTs;
              log(`⚡️ Smart Boost: tayyor sessiya ${readyPreSolved} (<10) → Step-2 workerlar ${activeStep2Cap} taga oshirildi`);
            } else if (readyPreSolved >= readyTarget && activeStep2Cap > STEP2_BASE_SLOTS && nowTs - lastBoostAt >= 15_000) {
              activeStep2Cap = Math.max(STEP2_BASE_SLOTS, activeStep2Cap - 10);
              lastBoostAt = nowTs;
            }
            if (workerIdx >= activeStep2Cap || (readyPreSolved >= readyTarget && !hasFreeSimSlot())) {
              await sleep(300);
              continue;
            }
            const mode = cfg.twoPhase ? 'detail' : undefined;
            const queued = await searchAndQueue(mode);
            if (queued) continue;

            // Hozircha 2-bosqich navbatda mijoz yo'q:
            if (!step1Finished) {
              await sleep(2000);
              continue;
            }
            if (inflight.length > 0) {
              await waitOneSlot();
              continue;
            }
            if (workerIdx === 0) {
              const again = await requeueMissingDetail(reportId);
              if (again > 0) {
                log(`↻ ${again} ta mijozda bizniki ish detalsiz qolgan — qayta tortiladi`);
                continue;
              }
            }
            const leftDetail = await prisma.mibClient.count({
              where: {
                reportId,
                status: 'PENDING',
                ...(cfg.twoPhase ? { checkedAt: { not: null } } : {}),
                attempts: { lt: MAX_DETAIL_ATTEMPTS },
              },
            });
            if (leftDetail > 0) { await sleep(1000); continue; }
            break;
          }
        }),
      );
    };

    if (cfg.twoPhase || !cfg.deepDetail || sims.length === 0) {
      await Promise.all([
        (async () => {
          await Promise.all([step1Loop(), step2Loop()]);
          workersDone = true;
        })(),
        smsWatcherLoop(),
      ]);
    } else {
      step1Finished = true;
      await Promise.all([
        (async () => {
          await step2Loop();
          workersDone = true;
        })(),
        smsWatcherLoop(),
      ]);
    }

    // STOP bosilgan bo'lsa yarim yo'ldagi RUNNING mijozlarni PENDING holatiga qaytaramiz
    await prisma.mibClient.updateMany({ where: { reportId, status: 'RUNNING' }, data: { status: 'PENDING' } });
    const remainingCnt = await prisma.mibClient.count({ where: { reportId, status: 'PENDING' } });
    await prisma.mibReport.update({ where: { id: reportId }, data: { autoRun: false, runJobId: null } });
    await prisma.job.update({ where: { id: jobId }, data: { status: 'DONE', message: remainingCnt ? 'Toʻxtatildi' : 'Yakunlandi' } }).catch(() => {});
    LAST_HALT.delete(reportId);
    log(`■ Tugadi · ${processed} ta tekshirildi · ${remainingCnt} qoldi`);
  } finally {
    engine.close();
    for (const s of step1Pool) s.engine?.close();
    for (const ce of clientEngines.values()) { ce.sessionLocked = false; ce.close(); }
    clientEngines.clear();
    await persistStat(true).catch(() => {});
    await (captcha as { terminate?: () => Promise<void> }).terminate?.().catch(() => {});
    RUN_INFO.delete(reportId);
    writeRuntimeSnapshot(reportId, true);
    ACTIVE.delete(reportId);
  }
}

async function failReport(reportId: number, jobId: number, message: string): Promise<void> {
  await prisma.mibReport.update({ where: { id: reportId }, data: { autoRun: false, runJobId: null } }).catch(() => {});
  await prisma.job.update({ where: { id: jobId }, data: { status: 'FAILED', message } }).catch(() => {});
}
