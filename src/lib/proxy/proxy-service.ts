import fs from 'node:fs';
import path from 'node:path';
import { ProxyEndpoint, ProxyProvider, ProxyServiceStats } from './types';
import { WebshareProxyProvider } from './webshare-provider';

const STATE_PATH = path.join(process.cwd(), 'storage', 'proxy-state.json');

export function formatProxyForLog(url: string | null | undefined): string {
  if (!url) return '';
  if (/\/\/([a-z0-9]+)(-uz-\d+|-\d+):[^@]+@/i.test(url)) {
    return url.replace(/\/\/([a-z0-9]+)(-uz-\d+|-\d+):[^@]+@/i, '//***$2:***@');
  }
  return url.replace(/\/\/[^:@\s]+:[^@]+@/i, '//***:***@');
}

export class ProxyService {
  private providers: Map<string, ProxyProvider> = new Map();
  private endpoints: ProxyEndpoint[] = [];
  private inUse: Map<string, number> = new Map();

  constructor() {
    // Register default Webshare provider
    this.registerProvider(new WebshareProxyProvider());
    this.reloadAll();
  }

  public registerProvider(provider: ProxyProvider): void {
    this.providers.set(provider.name, provider);
  }

  public reloadAll(): void {
    const newEndpoints: ProxyEndpoint[] = [];
    for (const provider of this.providers.values()) {
      if (provider.isEnabled()) {
        try {
          const loaded = provider.loadProxies();
          if (Array.isArray(loaded)) {
            newEndpoints.push(...loaded);
          }
        } catch (e: any) {
          console.warn(`[ProxyService] Provider ${provider.name} failed to load: ${e.message}`);
        }
      }
    }

    // Preserve statistics for endpoints that already exist (+ restore persisted cooldowns on boot)
    const persisted = this.loadState();
    const existingMap = new Map<string, ProxyEndpoint>(this.endpoints.map(ep => [ep.url, ep]));
    const now = Date.now();
    this.endpoints = newEndpoints.map(ep => {
      if (existingMap.has(ep.url)) return existingMap.get(ep.url)!;
      const saved = persisted[ep.url];
      if (saved) {
        if (saved.benchedUntil > now) ep.benchedUntil = saved.benchedUntil;
        ep.failCount = saved.failCount || 0;
        ep.rateLimitCount = saved.rateLimitCount || 0;
        ep.successCount = saved.successCount || 0;
      }
      return ep;
    });

    const benched = this.endpoints.filter(ep => ep.benchedUntil > now).length;
    console.log(`[ProxyService] Active total proxies: ${this.endpoints.length} across ${this.providers.size} provider(s)${benched ? ` (${benched} damda tiklandi)` : ''}.`);
  }

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private loadState(): Record<string, { benchedUntil: number; failCount: number; rateLimitCount: number; successCount: number }> {
    try {
      const raw = fs.readFileSync(STATE_PATH, 'utf8');
      return JSON.parse(raw) || {};
    } catch { return {}; }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const now = Date.now();
      const out: Record<string, { benchedUntil: number; failCount: number; rateLimitCount: number; successCount: number }> = {};
      for (const ep of this.endpoints) {
        if (ep.benchedUntil > now || ep.failCount > 0 || ep.rateLimitCount > 0) {
          out[ep.url] = { benchedUntil: ep.benchedUntil, failCount: ep.failCount, rateLimitCount: ep.rateLimitCount, successCount: ep.successCount };
        }
      }
      const tmp = `${STATE_PATH}.tmp.${process.pid}`;
      void fs.promises.mkdir(path.dirname(STATE_PATH), { recursive: true })
        .then(() => fs.promises.writeFile(tmp, JSON.stringify(out)))
        .then(() => fs.promises.rename(tmp, STATE_PATH))
        .catch(() => {});
    }, 2000);
  }

  /**
   * Returns a healthy sticky proxy IP.
   */
  public getProxy(providerName?: string): string | null {
    let pool = this.endpoints;
    if (providerName) {
      pool = pool.filter(ep => ep.provider === providerName);
    }

    if (pool.length === 0) return null;

    const now = Date.now();
    const available = pool.filter(ep => ep.benchedUntil <= now);

    if (available.length === 0) {
      pool.sort((a, b) => a.benchedUntil - b.benchedUntil);
      const chosen = pool[0]!;
      chosen.benchedUntil = 0;
      chosen.lastUsed = now;
      return chosen.url;
    }

    // Prefer IPs not currently mounted on any active MibEngine slot (Step-1 / Step-2 isolation)
    const free = available.filter(ep => (this.inUse.get(ep.url) ?? 0) === 0);
    const candidates = free.length > 0 ? free : available;

    // Sort by failure count asc, then lastUsed asc
    candidates.sort((a, b) => {
      if (a.failCount !== b.failCount) return a.failCount - b.failCount;
      return a.lastUsed - b.lastUsed;
    });

    // Pick randomly from top 20% available for even distribution
    const topPoolSize = Math.max(1, Math.floor(candidates.length * 0.2));
    const randomIndex = Math.floor(Math.random() * topPoolSize);
    const selected = candidates[randomIndex]!;

    selected.lastUsed = now;
    return selected.url;
  }

  public acquireProxy(providerName?: string): string | null {
    const url = this.getProxy(providerName);
    if (url) this.markInUse(url);
    return url;
  }

  public markInUse(proxyUrl: string | null | undefined): void {
    if (!proxyUrl) return;
    this.inUse.set(proxyUrl, (this.inUse.get(proxyUrl) ?? 0) + 1);
  }

  public releaseProxy(proxyUrl: string | null | undefined): void {
    if (!proxyUrl) return;
    const cur = this.inUse.get(proxyUrl) ?? 0;
    if (cur <= 1) this.inUse.delete(proxyUrl);
    else this.inUse.set(proxyUrl, cur - 1);
  }

  public reportSuccess(proxyUrl: string, bytes?: number): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.successCount++;
      if (ep.failCount > 0) {
        ep.failCount = Math.max(0, ep.failCount - 1);
        this.scheduleSave();
      }
      if (bytes) ep.bytesTransferred = (ep.bytesTransferred || 0) + bytes;
    }
  }

  public reportRateLimit(proxyUrl: string, benchMs?: number): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.rateLimitCount++;
      // Agar server Retry-After bersa aynan o'sha vaqt; bo'lmasa aqlli fallback: 2m → 5m → 15m
      const fallbackMins = ep.rateLimitCount === 1 ? 2 : ep.rateLimitCount === 2 ? 5 : 15;
      const dur = benchMs && benchMs > 0 ? Math.min(benchMs, 60 * 60 * 1000) : fallbackMins * 60 * 1000;
      ep.benchedUntil = Date.now() + dur;
      this.scheduleSave();
      const st = this.getStats();
      const label = dur < 120_000 ? `${Math.round(dur / 1000)}s` : `${Math.round(dur / 60000)}m`;
      console.warn(`[ProxyService] ${formatProxyForLog(proxyUrl)} RATE-LIMITED (#${ep.rateLimitCount}) → ${label} dam (sog'lom: ${st.healthy}/${st.total})`);
    }
  }

  public reportFailure(proxyUrl: string): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.failCount++;
      // Exponential backoff: 5m → 15m → 30m (max 30m)
      const mins = ep.failCount === 1 ? 5 : ep.failCount === 2 ? 15 : 30;
      ep.benchedUntil = Date.now() + mins * 60 * 1000;
      this.scheduleSave();
      const st = this.getStats();
      console.warn(`[ProxyService] ${formatProxyForLog(proxyUrl)} FAILED (#${ep.failCount}) → ${mins}m dam (sog'lom: ${st.healthy}/${st.total})`);
    }
  }

  public getStats(): ProxyServiceStats {
    const now = Date.now();
    const total = this.endpoints.length;
    const benched = this.endpoints.filter(ep => ep.benchedUntil > now).length;
    const healthy = total - benched;

    const byProvider: Record<string, { total: number; healthy: number; benched: number }> = {};
    for (const ep of this.endpoints) {
      if (!byProvider[ep.provider]) {
        byProvider[ep.provider] = { total: 0, healthy: 0, benched: 0 };
      }
      const pStats = byProvider[ep.provider]!;
      pStats.total++;
      if (ep.benchedUntil > now) pStats.benched++;
      else pStats.healthy++;
    }

    return { total, healthy, benched, byProvider };
  }
}

export const proxyService = new ProxyService();
