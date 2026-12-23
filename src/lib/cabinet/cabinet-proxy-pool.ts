// Dedicated sticky-IP Webshare proxy pool for cabinet.sud.uz court submission (parallel mode).
// Mirrors src/lib/invoice-proxy.ts's pattern (billing.sud.uz invoice creation) — same reasoning:
// a shared CABINET_TOKEN is reused across many workers, so each worker gets its OWN exclusive IP
// for its whole lifecycle (acquire → submit one case → release), not a random IP per request.
// Completely isolated from MIB's proxy pool (data/webshare-proxies.json) and the single-proxy
// CABINET_PROXY_URL sidecar used by the sequential (non-parallel) submit path.
import fs from 'node:fs';
import path from 'node:path';
import type { Dispatcher } from 'undici';

export interface CabinetProxyLease {
  url: string;
  dispatcher: Dispatcher;
  release: () => void;
  markSuccess: () => void;
  /** 429 yoki shunga o'xshash xato — bu IP damga qo'yiladi, worker keyingi chaqiriqda boshqa IP oladi. */
  markFailed: (benchMs?: number) => void;
}

interface ProxySlot {
  url: string;
  inUse: number;
  benchedUntil: number;
  failStreak: number;
  agent: Dispatcher | null;
  exclusiveAgent?: Dispatcher;
}

interface PoolState {
  slots: ProxySlot[];
  rr: number;
  loaded: boolean;
}

const g = globalThis as unknown as { __cabinetProxyPool?: PoolState };

function getPool(): PoolState {
  if (!g.__cabinetProxyPool) {
    g.__cabinetProxyPool = { slots: [], rr: 0, loaded: false };
  }
  const pool = g.__cabinetProxyPool;
  if (!pool.loaded) {
    pool.loaded = true;
    const filePath = process.env.CABINET_PROXIES_FILE
      || path.join(process.cwd(), 'data', 'cabinet-proxies.json');
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(raw)) {
          const seen = new Set<string>();
          for (const item of raw) {
            if (typeof item !== 'string') continue;
            const trimmed = item.trim();
            if (!trimmed) continue;
            const url = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
            if (seen.has(url)) continue;
            seen.add(url);
            pool.slots.push({ url, inUse: 0, benchedUntil: 0, failStreak: 0, agent: null });
          }
        }
      }
      if (pool.slots.length > 0) {
        console.log(`[CabinetProxy] Loaded ${pool.slots.length} dedicated court-submit proxies.`);
      }
    } catch (err) {
      console.warn(`[CabinetProxy] Failed to load ${filePath}:`, err instanceof Error ? err.message : err);
    }
  }
  return pool;
}

function getOrCreateAgent(slot: ProxySlot, exclusive: boolean): Dispatcher {
  if (exclusive) {
    if (!slot.exclusiveAgent) {
      const { ProxyAgent } = require('undici') as typeof import('undici');
      slot.exclusiveAgent = new ProxyAgent({
        uri: slot.url, connections: 1, pipelining: 1, connectTimeout: 15_000,
      });
    }
    return slot.exclusiveAgent;
  }
  if (!slot.agent) {
    const { ProxyAgent } = require('undici') as typeof import('undici');
    slot.agent = new ProxyAgent({
      uri: slot.url,
      connections: 4,
      pipelining: 1,
      keepAliveTimeout: 30_000,
      connectTimeout: 15_000,
    });
  }
  return slot.agent;
}

/** True when the dedicated cabinet proxy list (data/cabinet-proxies.json) is loaded. */
export function hasCabinetProxies(): boolean {
  return getPool().slots.length > 0;
}

export function getCabinetProxyStats(): { total: number; healthy: number; benched: number; inUse: number } {
  const pool = getPool();
  const now = Date.now();
  let healthy = 0;
  let benched = 0;
  let inUse = 0;
  for (const s of pool.slots) {
    if (s.benchedUntil > now) benched += 1;
    else healthy += 1;
    inUse += s.inUse;
  }
  return { total: pool.slots.length, healthy, benched, inUse };
}

/**
 * Acquire a sticky proxy IP exclusively for one court-submit worker's current case
 * (login-check → draft/suit build → upload → send-to-court). Least-loaded healthy IP in
 * round-robin order, so up to `pool.length` concurrent workers each get a distinct IP.
 * On 429 / block, call `markFailed()` — that IP is benched and the NEXT `acquireCabinetProxy()`
 * call for that worker returns a different, healthy one (caller must retry with the new lease).
 *
 * `exclusive=true` (mirrors invoice-proxy.ts's own `acquireInvoiceProxy(true)`): only a slot
 * with `inUse === 0` is returned (strict one-worker-per-IP, `null` if none free) — sud.uz rate
 * limits by egress IP, so two workers sharing one IP would look like one client doubling its
 * request rate, defeating the whole point of a per-worker IP. `false` allows sharing (least
 * loaded wins) when the caller is fine with it.
 */
export function acquireCabinetProxy(exclusive = true): CabinetProxyLease | null {
  const pool = getPool();
  const n = pool.slots.length;
  if (n === 0) return null;

  const now = Date.now();
  let best: ProxySlot | null = null;
  let bestLoad = Infinity;
  let bestIdx = 0;

  for (let i = 0; i < n; i++) {
    const idx = (pool.rr + i) % n;
    const slot = pool.slots[idx]!;
    if (slot.benchedUntil > now) continue;
    if (exclusive && slot.inUse > 0) continue;
    if (slot.inUse < bestLoad) {
      best = slot;
      bestLoad = slot.inUse;
      bestIdx = idx;
      if (bestLoad === 0) break;
    }
  }

  if (!best && exclusive) return null;
  // Hammasi damda bo'lsa — eng tez tugaydigan IP (navbat to'xtamasin).
  if (!best) {
    let earliest = Infinity;
    for (let i = 0; i < n; i++) {
      const idx = (pool.rr + i) % n;
      const slot = pool.slots[idx]!;
      if (slot.benchedUntil < earliest) {
        earliest = slot.benchedUntil;
        best = slot;
        bestIdx = idx;
      }
    }
  }

  const chosen = best!;
  pool.rr = (bestIdx + 1) % n;
  chosen.inUse += 1;

  let released = false;
  return {
    url: chosen.url,
    dispatcher: getOrCreateAgent(chosen, exclusive),
    release: () => {
      if (released) return;
      released = true;
      chosen.inUse = Math.max(0, chosen.inUse - 1);
    },
    markSuccess: () => {
      chosen.failStreak = 0;
      chosen.benchedUntil = 0;
    },
    markFailed: (benchMs = 60_000) => {
      chosen.failStreak += 1;
      const backoff = Math.min(10 * 60_000, benchMs * Math.min(5, chosen.failStreak));
      chosen.benchedUntil = Date.now() + backoff;
    },
  };
}
