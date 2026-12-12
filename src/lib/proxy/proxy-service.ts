import { ProxyEndpoint, ProxyProvider, ProxyServiceStats } from './types';
import { WebshareProxyProvider } from './webshare-provider';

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

    // Preserve statistics for endpoints that already exist
    const existingMap = new Map<string, ProxyEndpoint>(this.endpoints.map(ep => [ep.url, ep]));
    this.endpoints = newEndpoints.map(ep => {
      if (existingMap.has(ep.url)) return existingMap.get(ep.url)!;
      return ep;
    });

    console.log(`[ProxyService] Active total proxies: ${this.endpoints.length} across ${this.providers.size} provider(s).`);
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

    // Sort by failure count asc, then lastUsed asc
    available.sort((a, b) => {
      if (a.failCount !== b.failCount) return a.failCount - b.failCount;
      return a.lastUsed - b.lastUsed;
    });

    // Pick randomly from top 20% available for even distribution
    const topPoolSize = Math.max(1, Math.floor(available.length * 0.2));
    const randomIndex = Math.floor(Math.random() * topPoolSize);
    const selected = available[randomIndex]!;

    selected.lastUsed = now;
    return selected.url;
  }

  public reportSuccess(proxyUrl: string, bytes?: number): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.successCount++;
      if (bytes) ep.bytesTransferred = (ep.bytesTransferred || 0) + bytes;
    }
  }

  public reportRateLimit(proxyUrl: string, benchMs: number = 15 * 60 * 1000): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.rateLimitCount++;
      ep.benchedUntil = Date.now() + benchMs;
      console.warn(`[ProxyService] Proxy (${ep.provider}) ${formatProxyForLog(proxyUrl)} RATE-LIMITED! Benched for ${Math.round(benchMs / 1000)}s.`);
    }
  }

  public reportFailure(proxyUrl: string): void {
    const ep = this.endpoints.find(x => x.url === proxyUrl);
    if (ep) {
      ep.failCount++;
      // Yangi proksini tanlashda u yana qaytib olinmasligi uchun 10 daqiqa dam beriladi
      ep.benchedUntil = Date.now() + 10 * 60 * 1000;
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
