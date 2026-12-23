// cabinet-api-skeleton/client.ts
// cabinet.sud.uz (cabinetapi.sud.uz) uchun xavfsiz va ishonchli REST mijozi.

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import { CABINET_BASE_URL } from './constants';
import { paceRequest, REQUEST_GAP_MS, UPLOAD_GAP_MS } from '../src/lib/cabinet/pacer';
import { hasOwnProxyIp, workerProxyDispatcher } from '../src/lib/cabinet/api';
import type { CabinetAuthSession } from './types';
import type { Dispatcher } from 'undici';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// Parallel worker (own leased IP, see cabinet-proxy-pool.ts): the GLOBAL shared-IP pacer
// (pacer.ts REQUEST_GAP_MS comment) does not apply to it, but it still must not hammer its
// OWN IP with zero gap — a short local-only delay, no DB claim, no cross-worker queueing.
const WORKER_LOCAL_GAP_MS = 1_200;
async function paceForCurrentCaller(gapMs: number): Promise<void> {
  if (hasOwnProxyIp()) { await sleep(WORKER_LOCAL_GAP_MS); return; }
  await paceRequest(gapMs);
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  customHeaders?: Record<string, string>;
}

/**
 * Xato TURI — navbat uchun hal qiluvchi. Avval hamma nosozlik oddiy Error matniga aylanardi
 * va chaqiruvchi "sessiya o'ldi"ni "tarmoq bloklandi"dan ajrata olmasdi; natijada navbat
 * 100 ta case bo'ylab bir xil xato bilan aylanaverardi. Endi har biri boshqacha ishlanadi:
 *   AUTH       — sessiya tugagan: navbat TO'XTAYDI, operator qayta imzolashi kerak
 *   BLOCKED    — tarmoq/TLS javob bermayapti (2026-09-06 holati): backoff + to'xtash
 *   RATE_LIMIT — portal tezlikni cheklади: backoff
 *   BAD_REQUEST— shu case'ning ma'lumoti nosoz: FAQAT shu case FAILED, navbat davom etadi
 */
export type CabinetErrorKind = 'AUTH' | 'BLOCKED' | 'RATE_LIMIT' | 'BAD_REQUEST' | 'SERVER' | 'UNKNOWN';

export class CabinetRequestError extends Error {
  readonly kind: CabinetErrorKind;
  readonly status: number | null;
  constructor(message: string, kind: CabinetErrorKind, status: number | null = null) {
    super(message);
    this.name = 'CabinetRequestError';
    this.kind = kind;
    this.status = status;
  }
  /** Shu xatoda butun navbatni to'xtatish kerakmi (aks holda faqat shu case yiqiladi)? */
  get stopsQueue(): boolean {
    return this.kind === 'AUTH' || this.kind === 'BLOCKED' || this.kind === 'RATE_LIMIT';
  }
}

/**
 * Portal javobidan ODAM O'QIYDIGAN xato matnini ajratadi.
 *
 * Portal nosozlikda nginx'ning HTML sahifasini qaytaradi va u butunligicha xato matniga
 * tushardi: navbat panelida operator «<html> <head><title>500 Internal Server Error...»
 * degan bir ekran xom kodni ko'rardi. Endi HTML aniqlanadi va qisqa, tushunarli matn
 * yoziladi — sabab baribir status kodida.
 */
function humanError(json: any, status: number, fallback: string): string {
  const raw = typeof json === 'string' ? json : (json?.message || json?.error || '');
  const text = String(raw || '');
  const looksHtml = /<html|<!doctype|<head|<title/i.test(text);
  if (!text || looksHtml) {
    if (status >= 500) return `portal ichki xatosi (${status}) — vaqtinchalik, qayta uriniladi`;
    if (status === 429) return 'portal so\'rovlar sonini cheklamoqda (429)';
    if (status === 401 || status === 403) return 'sessiya tugagan yoki ruxsat yo\'q';
    if (status === 404) return 'manzil topilmadi (404)';
    return fallback;
  }
  // Juda uzun matnni ham kesamiz — navbat paneli bitta qatorga mo'ljallangan.
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function kindForStatus(status: number): CabinetErrorKind {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 400 && status < 500) return 'BAD_REQUEST';
  if (status >= 500) return 'SERVER';
  return 'UNKNOWN';
}

export class CabinetApiClient {
  private baseUrl: string;
  private session: CabinetAuthSession;
  private requestDispatcher?: Dispatcher;
  private proxyRequestChain: Promise<void> = Promise.resolve();
  private lastProxyRequestAt = 0;

  constructor(session: CabinetAuthSession, baseUrl = CABINET_BASE_URL, requestDispatcher?: Dispatcher) {
    this.session = session;
    this.baseUrl = baseUrl;
    this.requestDispatcher = requestDispatcher;
    // Faqat proxy bilan ajratilgan Qoralama/Suit workerlar global navbatni bo'lishadi.
    // Real Sudga yuborish oqimi dispatcher bermaydi va eski pacer'da qoladi.
  }

  setDispatcher(dispatcher: Dispatcher | undefined): void {
    this.requestDispatcher = dispatcher;
  }

  private pace(gapMs: number): Promise<void> {
    // Aniq dispatcher BERILMAGAN bo'lsa (odatiy holat) — paceForCurrentCaller o'zi aniqlaydi:
    // AsyncLocalStorage orqali o'z IP'si bor worker (cabinet-proxy-pool.ts) bo'lsa mahalliy
    // qisqa kutish, aks holda GLOBAL shared-IP pacer (pacer.ts). Aniq dispatcher BERILGAN
    // bo'lsa (eski, invoice-proxy uslubidagi chaqiruvchi) — shu instansning o'z navbati.
    if (!this.requestDispatcher) return paceForCurrentCaller(gapMs);
    const next = this.proxyRequestChain.then(async () => {
      const wait = this.lastProxyRequestAt + gapMs - Date.now();
      if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait));
      this.lastProxyRequestAt = Date.now();
    });
    this.proxyRequestChain = next.catch(() => {});
    return next;
  }

  /**
   * Barcha so'rovlar uchun yagona fetch metodi
   */
  async request<T>(path: string, options: RequestOptions = {}): Promise<{ ok: boolean; status: number; data: T }> {
    const timeout = options.timeoutMs ?? 30_000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      'Accept': 'application/json',
      'X-AUTH-TOKEN': this.session.token,
      'ngrok-skip-browser-warning': 'true',
      ...(options.customHeaders || {}),
    };

    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    try {
      // GLOBAL tezlik chegarasi — bitta case ichidagi ~7 so'rov ham shu yerdan tarqaladi
      // (avval ular ketma-ket bir zumda otilardi: aynan bloklangan naqsh).
      await this.pace(REQUEST_GAP_MS);
      timer = setTimeout(() => controller.abort(), timeout);

      // Egress: aniq dispatcher berilgan bo'lsa (eski invoice-proxy uslubi) — shuni, aks holda
      // worker o'z leased proxy'sidan (cabinet-proxy-pool.ts, AsyncLocalStorage), aks holda
      // CABINET_PROXY_URL sidecar orqali (lokal dev'da hech qaysisi bo'lmasa to'g'ridan-to'g'ri).
      const disp = this.requestDispatcher ?? workerProxyDispatcher();
      const res = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
        ...(disp ? { dispatcher: disp } : {}),
      } as RequestInit);

      const text = await res.text();
      let json: any;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = text;
      }

      if (!res.ok) {
        const errMsg = humanError(json, res.status, `HTTP ${res.status}`);
        throw new CabinetRequestError(
          `${path.replace('/api/cabinet/', '')} — ${errMsg}`,
          kindForStatus(res.status),
          res.status,
        );
      }

      return {
        ok: res.ok,
        status: res.status,
        data: (json?.data ?? json?.content ?? json) as T,
      };
    } catch (e: any) {
      if (e instanceof CabinetRequestError) throw e; // turi allaqachon aniqlangan
      if (e.name === 'AbortError') {
        // Timeout = TLS/tarmoq javob bermayapti (bloklangan holatning asosiy belgisi).
        throw new CabinetRequestError(
          `cabinetapi.sud.uz ${timeout}ms ichida javob bermadi (${path}) — tarmoq yoki portal blokda.`,
          'BLOCKED',
        );
      }
      // Tarmoq darajasidagi nosozlik. Texnik matn («Client network socket disconnected
      // before secure TLS connection was established», ECONNRESET va h.k.) logda qoladi,
      // operatorga esa qisqa sabab ko'rsatiladi — u baribir bir xil narsani bildiradi:
      // portalga ulanib bo'lmadi.
      const cause = e.cause;
      const code = String(cause?.code || '');
      const causeStr = cause?.message || code || String(cause || '');
      console.error(`❌ [CabinetApiClient] ${url}: ${e.message}${causeStr ? ` (${causeStr})` : ''}`);
      if (cause?.stack) console.error('   Cause Stack:', cause.stack);
      const human = /socket disconnected|ECONNRESET|other side closed|EPIPE/i.test(causeStr)
        ? 'portal ulanishni uzdi — vaqtinchalik, qayta uriniladi'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'portal manzili topilmadi (DNS)'
        : code === 'ECONNREFUSED' ? 'portal ulanishni rad etdi'
        : 'portalga ulanib bo\'lmadi';
      throw new CabinetRequestError(human, 'BLOCKED');
    } finally {
      clearTimeout(timer);
    }
  }

  // GET
  get<T>(path: string, options?: RequestOptions) {
    return this.request<T>(path, { ...options, method: 'GET' });
  }

  // POST
  post<T>(path: string, body: unknown, options?: RequestOptions) {
    return this.request<T>(path, {
      ...options,
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // PUT
  put<T>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>(path, {
      ...options,
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  // DELETE
  delete<T>(path: string, options?: RequestOptions) {
    return this.request<T>(path, { ...options, method: 'DELETE' });
  }

  /**
   * Fayllarni multipart/form-data orqali maxsus `file_type` GUID sarlavhasi bilan yuklash
   */
  async uploadFile(fileBuffer: Buffer, fileName: string, fileTypeGuid: string): Promise<{ id: string; name: string }> {
    const fd = new FormData();
    const blob = new Blob([new Uint8Array(fileBuffer)], { type: 'application/pdf' });
    fd.set('file', blob, fileName);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      // Fayl yuklash — qisqaroq interval (bitta ishda 15-17 ta bo'ladi).
      await this.pace(UPLOAD_GAP_MS);
      timer = setTimeout(() => controller.abort(), 60_000);
      const disp = this.requestDispatcher ?? workerProxyDispatcher();
      const res = await fetch(`${this.baseUrl}/api/cabinet/case/file/upload`, {
        method: 'POST',
        headers: {
          'X-AUTH-TOKEN': this.session.token,
          'file_type': fileTypeGuid, // Majburiy fayl turi GUID'i
          'file_name': encodeURIComponent(fileName),
          'file_size': String(fileBuffer.length),
          'mime_type': 'application/pdf',
        },
        body: fd as any,
        signal: controller.signal,
        ...(disp ? { dispatcher: disp } : {}),
      } as RequestInit);

      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch { json = text; }

      if (!res.ok) {
        throw new CabinetRequestError(
          `Fayl yuklashda: ${humanError(json, res.status, `HTTP ${res.status}`)}`,
          kindForStatus(res.status),
          res.status,
        );
      }

      const fileId = json?.id || json?.data?.id || json?.file_id;
      if (!fileId) {
        throw new CabinetRequestError(`Fayl yuklandi, lekin portal fayl ID qaytarmadi: ${text}`, 'SERVER');
      }

      return { id: fileId, name: fileName };
    } finally {
      clearTimeout(timer);
    }
  }
}
