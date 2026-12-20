// Dedicated sticky-IP Webshare proxy pool exclusively for billing.sud.uz invoice creation.
// Completely isolated from MIB's proxy pool (data/webshare-proxies.json) and cabinet-proxy.
import fs from 'node:fs';
import path from 'node:path';
import type { Dispatcher } from 'undici';

export interface InvoiceProxyLease {
  url: string;
  dispatcher: Dispatcher;
  release: () => void;
  markSuccess: () => void;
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

const g = globalThis as unknown as { __invoiceProxyPool?: PoolState };

function getPool(): PoolState {
  if (!g.__invoiceProxyPool) {
    g.__invoiceProxyPool = { slots: [], rr: 0, loaded: false };
  }
  const pool = g.__invoiceProxyPool;
  if (!pool.loaded) {
    pool.loaded = true;
    const filePath = process.env.INVOICE_PROXIES_FILE
      || path.join(process.cwd(), 'data', 'invoice-proxies.json');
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
        console.log(`[InvoiceProxy] Loaded ${pool.slots.length} dedicated invoice proxies.`);
      }
    } catch (err) {
      console.warn(`[InvoiceProxy] Failed to load ${filePath}:`, err instanceof Error ? err.message : err);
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
        requestTls: { rejectUnauthorized: true },
        proxyTls: { rejectUnauthorized: true },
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

/** True when dedicated invoice proxies (data/invoice-proxies.json) are loaded. */
export function hasInvoiceProxies(): boolean {
  return getPool().slots.length > 0;
}

/**
 * Acquire a sticky proxy IP exclusively for one invoice creation lifecycle
 * (analyze → challenge/solve → create → pdf). Picks the least-loaded healthy IP
 * in round-robin order so up to 400 concurrent workers each get a distinct IP.
 */
export function acquireInvoiceProxy(exclusive = false): InvoiceProxyLease | null {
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

  // Fallback if all proxies are momentarily benched: pick the one expiring soonest.
  if (!best && exclusive) return null;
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
    markFailed: (benchMs = 45_000) => {
      chosen.failStreak += 1;
      const backoff = Math.min(5 * 60_000, benchMs * Math.min(4, chosen.failStreak));
      chosen.benchedUntil = Date.now() + backoff;
    },
  };
}

export function getInvoiceProxyStats(): { total: number; healthy: number; benched: number; inUse: number } {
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
