// MIB module settings, stored in the shared Setting key/value table (like the davlat-boji setting).
// «nomer ulaydigan joy» = the phone number the OTP is sent to (set in admin); the mobile forwards the
// SMS to /api/mib-webhook.
import { prisma } from '@/lib/db';

const K = {
  phone: 'mib.phone',
  phonePending: 'mib.phonePending',
  phoneConfirmedAt: 'mib.phoneConfirmedAt',
  baseUrl: 'mib.baseUrl',
  intervalSec: 'mib.intervalSec',
  deepDetail: 'mib.deepDetail',
  twoPhase: 'mib.twoPhase',
  smsTimeoutSec: 'mib.smsTimeoutSec',
  sims: 'mib.sims',
  devices: 'mib.devices',
} as const;

export interface MibDevice {
  id: string;
  label: string;
  addedAt: string;
}

export interface MibSim {
  id: string; phone: string; label: string; state: 'pending' | 'on' | 'off'; addedAt: string;
  /** Qaysi telefonga tegishli (`p1`, `p2`, …). Har telefonda ko'pi bilan 2 ta SIM (6 ta parallel SMS). */
  deviceId: string;
  /** Telefondagi SIM SLOT raqami (1 yoki 2) — forwarder SMS matnida «…на номер SIM 1/2» deb yuboradi. */
  slot?: number;
}
export const MAX_SIMS_PER_DEVICE = 2;
export const MAX_DEVICES = 6;
export const MAX_SIMS = MAX_DEVICES * MAX_SIMS_PER_DEVICE;

export interface MibConfig {
  /** Birinchi ISHLAYOTGAN raqam (eski kod uchun qulaylik: «raqam sozlanganmi»). `sims`dan hosil bo'ladi. */
  phone: string;
  /** Barcha telefonlar (har birida max 2 SIM = 6 SMS). */
  devices: MibDevice[];
  /** Barcha SIMlar (ishlayotgan + tasdiqlanmagan + o'chirilgan). */
  sims: MibSim[];
  baseUrl: string;
  intervalSec: number;
  /** Chuqur detal (SMS-OTP bilan har ish bo'yicha bank/sud/summa). O'chirilsa — faqat ijro ishi
   *  ro'yxati olinadi (SMS so'ralmaydi, tez va «birdan»). */
  deepDetail: boolean;
  /** 2 BOSQICH: avval hamma mijozning ishlar RO'YXATI SMS'siz yig'iladi (tez — Excel darhol chiqadi), so'ng
   *  bizniki ishlar DETALI SMS bilan alohida tortiladi. O'chiq bo'lsa (default) — har mijozda ikkalasi birga. */
  twoPhase: boolean;
  /** SMS OTP kutish chegarasi (soniya). Sozlamalarда o'zgartiriladi — deploy shart emas. */
  smsTimeoutSec: number;
}

// Interval — mijozlar orasidagi pauza. Ilgari 60s edi (juda ehtiyotkor) → 2716 mijoz uchun ~45 soat
// faqat kutishда ketardi. Endi 30s (operator qarori) — 2 barobar tez, lekin oraliq saqlanadi.
// Chegara 2s gacha tushirildi — operator Sozlamalarда xohlagancha o'zgartiradi.
export const MIN_INTERVAL_SEC = 2;
const DEFAULTS: MibConfig = { phone: '', devices: [], sims: [], baseUrl: 'https://mib.uz', intervalSec: 30, deepDetail: true, twoPhase: false, smsTimeoutSec: 120 };
export const MIN_SMS_TIMEOUT_SEC = 20;

const digitsOnly = (s: unknown) => String(s ?? '').replace(/\D/g, '');

function readDevices(map: Map<string, string>, sims: MibSim[]): MibDevice[] {
  const devices: MibDevice[] = [];
  const raw = map.get(K.devices);
  if (raw) {
    try {
      const arr = JSON.parse(raw) as Partial<MibDevice>[];
      if (Array.isArray(arr)) {
        for (let i = 0; i < arr.length; i++) {
          const x = arr[i];
          if (x && typeof x.id === 'string' && x.id.trim()) {
            devices.push({ id: x.id.trim(), label: String(x.label || `Telefon ${i + 1}`), addedAt: String(x.addedAt || '') });
          }
        }
      }
    } catch { /* ignore */ }
  }
  // SIMlarda mavjud bo'lgan, lekin devices ro'yxatida yo'q deviceId'larni avtomatik qo'shamiz (migratsiya).
  for (const s of sims) {
    if (!devices.some((d) => d.id === s.deviceId)) {
      const num = s.deviceId.replace(/^p/, '') || String(devices.length + 1);
      devices.push({ id: s.deviceId, label: `Telefon ${num}`, addedAt: s.addedAt || '' });
    }
  }
  return devices;
}

/** Saqlangan `mib.sims` JSON'ini o'qiydi; yo'q bo'lsa ESKI yagona-raqam sozlamasidan (mib.phone /
 *  mib.phonePending) hosil qiladi — eski o'rnatma hech narsa qilmasdan ishlashda davom etadi. */
function readSims(map: Map<string, string>): MibSim[] {
  const raw = map.get(K.sims);
  if (raw) {
    try {
      const arr = JSON.parse(raw) as Partial<MibSim>[];
      if (Array.isArray(arr)) {
        return arr
          .filter((x) => x && typeof x.id === 'string' && digitsOnly(x.phone))
          .map((x, i) => ({
            id: x.id!, phone: digitsOnly(x.phone), label: String(x.label || `SIM ${i + 1}`),
            state: x.state === 'on' || x.state === 'off' ? x.state : 'pending', addedAt: String(x.addedAt || ''),
            deviceId: typeof x.deviceId === 'string' && x.deviceId.trim() ? x.deviceId.trim() : `p${Math.floor(i / MAX_SIMS_PER_DEVICE) + 1}`,
            ...(Number.isInteger(x.slot) && x.slot! >= 1 && x.slot! <= 2 ? { slot: x.slot } : {}),
          }));
      }
    } catch { /* buzuq JSON — eski kalitlarga tushamiz */ }
  }
  const legacy: MibSim[] = [];
  const live = digitsOnly(map.get(K.phone));
  const pend = digitsOnly(map.get(K.phonePending));
  if (live) legacy.push({ id: 's1', phone: live, label: 'SIM 1', state: 'on', addedAt: map.get(K.phoneConfirmedAt) || '', deviceId: 'p1', slot: 1 });
  if (pend && pend !== live) legacy.push({ id: live ? 's2' : 's1', phone: pend, label: live ? 'SIM 2' : 'SIM 1', state: 'pending', addedAt: '', deviceId: 'p1', slot: live ? 2 : 1 });
  return legacy;
}

export async function getMibConfig(): Promise<MibConfig> {
  const rows = await prisma.setting.findMany({ where: { key: { in: Object.values(K) } } });
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const intervalSec = Number(map.get(K.intervalSec));
  const sims = readSims(map);
  const devices = readDevices(map, sims);
  return {
    phone: sims.find((x) => x.state === 'on')?.phone || DEFAULTS.phone,
    devices,
    sims,
    baseUrl: map.get(K.baseUrl) || DEFAULTS.baseUrl,
    intervalSec: Number.isFinite(intervalSec) && intervalSec >= MIN_INTERVAL_SEC ? intervalSec : DEFAULTS.intervalSec,
    deepDetail: map.get(K.deepDetail) !== '0', // default yoqilgan; faqat '0' o'chiradi
    twoPhase: map.get(K.twoPhase) === '1',
    smsTimeoutSec: (() => { const v = Number(map.get(K.smsTimeoutSec)); return Number.isFinite(v) && v >= MIN_SMS_TIMEOUT_SEC ? v : DEFAULTS.smsTimeoutSec; })(),
  };
}

export async function setMibConfig(patch: Partial<MibConfig>): Promise<void> {
  const entries: [string, string][] = [];
  if (patch.devices !== undefined) {
    entries.push([K.devices, JSON.stringify(patch.devices)]);
  }
  if (patch.sims !== undefined) {
    entries.push([K.sims, JSON.stringify(patch.sims)]);
    entries.push([K.phone, patch.sims.find((x) => x.state === 'on')?.phone ?? '']);
    entries.push([K.phonePending, '']);
  }
  if (patch.baseUrl !== undefined) entries.push([K.baseUrl, patch.baseUrl]);
  if (patch.intervalSec !== undefined) entries.push([K.intervalSec, String(patch.intervalSec)]);
  if (patch.deepDetail !== undefined) entries.push([K.deepDetail, patch.deepDetail ? '1' : '0']);
  if (patch.twoPhase !== undefined) entries.push([K.twoPhase, patch.twoPhase ? '1' : '0']);
  if (patch.smsTimeoutSec !== undefined) entries.push([K.smsTimeoutSec, String(patch.smsTimeoutSec)]);
  for (const [key, value] of entries) {
    await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
}

function nextDeviceId(devices: MibDevice[]): string {
  for (let i = 1; ; i++) if (!devices.some((x) => x.id === `p${i}`)) return `p${i}`;
}

export async function addDevice(label?: string): Promise<{ ok: true; device: MibDevice } | { ok: false; error: string }> {
  const { devices } = await getMibConfig();
  if (devices.length >= MAX_DEVICES) return { ok: false, error: `Koʻpi bilan ${MAX_DEVICES} ta telefon ulash mumkin` };
  const id = nextDeviceId(devices);
  const device: MibDevice = { id, label: (label || '').trim().slice(0, 30) || `Telefon ${id.slice(1)}`, addedAt: new Date().toISOString() };
  await setMibConfig({ devices: [...devices, device] });
  return { ok: true, device };
}

export async function removeDevice(deviceId: string): Promise<boolean> {
  const { devices, sims } = await getMibConfig();
  if (!devices.some((d) => d.id === deviceId)) return false;
  await setMibConfig({
    devices: devices.filter((d) => d.id !== deviceId),
    sims: sims.filter((s) => s.deviceId !== deviceId),
  });
  return true;
}

/** Yangi SIM uchun qisqa, takrorlanmas id (webhook manzilida ishlatiladi): s1, s2, … */
function nextSimId(sims: MibSim[]): string {
  for (let i = 1; ; i++) if (!sims.some((x) => x.id === `s${i}`)) return `s${i}`;
}

/** SIM qo'shadi — aniq telefonga (max 2 ta SIM / telefon). */
export async function addSim(phoneRaw: string, label?: string, deviceIdRaw?: string, slotRaw?: number): Promise<{ ok: true; sim: MibSim } | { ok: false; error: string }> {
  const phone = digitsOnly(phoneRaw);
  if (phone.length !== 12 || !phone.startsWith('998')) return { ok: false, error: 'Telefon raqami +998 va 9 ta raqamdan iborat boʻlishi kerak' };
  const cfg = await getMibConfig();
  let { devices, sims } = cfg;
  if (sims.some((x) => x.phone === phone)) return { ok: false, error: 'Bu raqam allaqachon qoʻshilgan' };
  let deviceId = (deviceIdRaw || '').trim();
  if (!deviceId) {
    // Bo'sh joyi bor telefonni topamiz yoki yangi telefon ochamiz
    const free = devices.find((d) => sims.filter((s) => s.deviceId === d.id).length < MAX_SIMS_PER_DEVICE);
    if (free) deviceId = free.id;
    else {
      const created = await addDevice();
      if (!created.ok) return created;
      deviceId = created.device.id;
      devices = [...devices, created.device];
    }
  }
  const devSims = sims.filter((s) => s.deviceId === deviceId);
  if (devSims.length >= MAX_SIMS_PER_DEVICE) return { ok: false, error: `Bitta telefonga koʻpi bilan ${MAX_SIMS_PER_DEVICE} ta SIM ulash mumkin` };
  const usedSlots = new Set(devSims.map((s) => s.slot).filter((x): x is number => x === 1 || x === 2));
  const slot = slotRaw === 1 || slotRaw === 2 ? slotRaw : (!usedSlots.has(1) ? 1 : 2);
  const id = nextSimId(sims);
  const sim: MibSim = {
    id, phone,
    label: (label || '').trim().slice(0, 30) || `SIM ${slot}`,
    state: 'pending',
    addedAt: new Date().toISOString(),
    deviceId,
    slot,
  };
  await setMibConfig({ devices, sims: [...sims, sim] });
  return { ok: true, sim };
}

export async function updateSim(id: string, patch: { state?: 'on' | 'off'; label?: string; slot?: number }): Promise<boolean> {
  const { sims } = await getMibConfig();
  const sim = sims.find((x) => x.id === id);
  if (!sim) return false;
  if (patch.state) sim.state = patch.state;
  if (typeof patch.label === 'string' && patch.label.trim()) sim.label = patch.label.trim().slice(0, 30);
  if (patch.slot === 1 || patch.slot === 2) {
    for (const x of sims) if (x.id !== id && x.deviceId === sim.deviceId && x.slot === patch.slot) delete x.slot;
    sim.slot = patch.slot;
  }
  await setMibConfig({ sims });
  return true;
}

export async function removeSim(id: string): Promise<boolean> {
  const { sims } = await getMibConfig();
  if (!sims.some((x) => x.id === id)) return false;
  await setMibConfig({ sims: sims.filter((x) => x.id !== id) });
  return true;
}

/**
 * SMS keldi — bu o'sha SIM (va uning forwarder'i) ishlayotganining isboti: 'pending' SIM 'on' bo'ladi.
 *   simId berilgan (webhook `?sim=`) → aynan o'sha SIM;
 *   simId yo'q (belgisiz, eski manzil) → faqat BITTA kutayotgan SIM bo'lsa o'sha (qaysi biri ekani aniq).
 * Qaytaradi: tasdiqlangan raqam yoki null.
 */
export async function confirmSimBySms(simId: string | null): Promise<string | null> {
  const { sims } = await getMibConfig();
  const pending = sims.filter((x) => x.state === 'pending');
  const sim = simId ? pending.find((x) => x.id === simId) : pending.length === 1 ? pending[0] : undefined;
  if (!sim) return null;
  sim.state = 'on';
  await setMibConfig({ sims });
  return sim.phone;
}

/** Forwarder matnidan SIM slot raqami: «на номер SIM 2», «SIM2», «sim slot 1», «SIM-1». Topilmasa null. */
export function parseSimSlot(raw: string | null | undefined): number | null {
  const m = String(raw ?? '').match(/\bSIM\s*(?:slot\s*)?[-#:]?\s*([1-9])\b/i);
  return m ? Number(m[1]) : null;
}

/** (deviceId, slot) → SIM id. Har telefon o'z `?device=p1` / `?device=p2` manziliga yuboradi. */
export async function simIdForSlot(slot: number | null, deviceId?: string | null): Promise<string | null> {
  const { sims } = await getMibConfig();
  if (deviceId) {
    const devSims = sims.filter((x) => x.deviceId === deviceId);
    if (slot) {
      const exact = devSims.find((x) => x.slot === slot);
      if (exact) return exact.id;
    }
    if (devSims.length === 1) return devSims[0]!.id;
    return null;
  }
  if (!slot) return null;
  // Legacy `?device=` siz webhook — birinchi telefon (`p1`) ustuvor
  return sims.find((x) => x.deviceId === 'p1' && x.slot === slot)?.id
    ?? sims.find((x) => x.slot === slot)?.id
    ?? null;
}

/**
 * Slotni o'rganish: faqat O'SHA telefon (`sim.deviceId`) ichidagi boshqa SIMdan slotni oladi.
 */
export async function learnSimSlot(simId: string, slot: number): Promise<boolean> {
  const { sims } = await getMibConfig();
  const sim = sims.find((x) => x.id === simId);
  if (!sim || sim.slot === slot) return false;
  for (const x of sims) if (x.id !== simId && x.deviceId === sim.deviceId && x.slot === slot) delete x.slot;
  sim.slot = slot;
  await setMibConfig({ sims });
  return true;
}

/** Webhook `?sim=` qiymati — faqat qisqa harf-raqam (bazaga begona matn yozilmasin). */
export const cleanSimId = (v: string | null | undefined): string | null => {
  const s = String(v ?? '').trim().toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(s) ? s : null;
};

export interface ActiveSim { id: string; phone: string; label: string; tagged: boolean }
/**
 * Avtomator ishlatadigan SIMlar (state 'on'). `tagged` — shu SIMning O'Z webhook manzilidan
 * (`?sim=<id>`) kamida bitta SMS kelgan: ya'ni uning kodlari boshqalarnikidan ajratiladi.
 */
export async function getActiveSims(): Promise<ActiveSim[]> {
  const { sims } = await getMibConfig();
  const on = sims.filter((x) => x.state === 'on');
  if (on.length === 0) return [];
  const seen = await prisma.mibSms.groupBy({ by: ['sim'], where: { sim: { in: on.map((x) => x.id) } }, _count: { _all: true } }).catch(() => []);
  const tagged = new Set(seen.map((r) => r.sim));
  return on.map((x) => ({ id: x.id, phone: x.phone, label: x.label, tagged: tagged.has(x.id) }));
}
