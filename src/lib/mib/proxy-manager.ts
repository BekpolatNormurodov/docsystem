import fs from 'node:fs';
import path from 'node:path';

export interface ProxyState {
  url: string;
  successCount: number;
  failCount: number;
  rateLimitCount: number;
  benchedUntil: number;
  lastUsed: number;
}

export class SmartProxyManager {
  private proxies: ProxyState[] = [];
  private jsonPath: string;

  constructor(jsonPath?: string) {
    this.jsonPath = jsonPath || path.join(process.cwd(), 'data', 'webshare-proxies.json');
    this.loadProxies();
  }

  public loadProxies(): void {
    const rawList: string[] = [];

    // 1. Try loading from CSV if available
    const csvPath = '/Users/khurshid28/Downloads/webshare-endpoints (1).csv';
    const altCsvPath = path.join(process.cwd(), 'data', 'webshare-endpoints.csv');
    
    let sourcePath = fs.existsSync(csvPath) ? csvPath : (fs.existsSync(altCsvPath) ? altCsvPath : null);

    if (sourcePath) {
      try {
        const content = fs.readFileSync(sourcePath, 'utf-8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.toLowerCase().startsWith('endpoint')) continue;
          let proxyUrl = trimmed;
          if (!proxyUrl.startsWith('http://') && !proxyUrl.startsWith('https://')) {
            proxyUrl = `http://${proxyUrl}`;
          }
          rawList.push(proxyUrl);
        }
      } catch (e: any) {
        console.warn(`[ProxyManager] Error reading CSV: ${e.message}`);
      }
    }

    // 2. If JSON exists, load existing or merge
    if (fs.existsSync(this.jsonPath)) {
      try {
        const jsonContent = fs.readFileSync(this.jsonPath, 'utf-8');
        const parsed = JSON.parse(jsonContent);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const url = typeof item === 'string' ? item : item.url;
            if (url && !rawList.includes(url)) {
              rawList.push(url);
            }
          }
        }
      } catch (e: any) {
        console.warn(`[ProxyManager] Error reading JSON: ${e.message}`);
      }
    }

    // Deduplicate & initialize state
    const existingMap = new Map<string, ProxyState>(this.proxies.map(p => [p.url, p]));

    this.proxies = rawList.map(url => {
      if (existingMap.has(url)) return existingMap.get(url)!;
      return {
        url,
        successCount: 0,
        failCount: 0,
        rateLimitCount: 0,
        benchedUntil: 0,
        lastUsed: 0,
      };
    });

    // Save normalized JSON list
    this.saveProxiesJson();

    console.log(`[ProxyManager] Loaded ${this.proxies.length} Webshare proxy endpoints.`);
  }

  private saveProxiesJson(): void {
    try {
      const dir = path.dirname(this.jsonPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const simpleList = this.proxies.map(p => p.url);
      fs.writeFileSync(this.jsonPath, JSON.stringify(simpleList, null, 2), 'utf-8');
    } catch (e: any) {
      console.warn(`[ProxyManager] Failed to save JSON: ${e.message}`);
    }
  }

  /**
   * Get a random healthy proxy endpoint, prioritizing non-benched & least recently used.
   */
  public getProxy(): string | null {
    if (this.proxies.length === 0) return null;

    const now = Date.now();
    // Filter out benched proxies
    const available = this.proxies.filter(p => p.benchedUntil <= now);

    if (available.length === 0) {
      // If all are benched, unbench the one with the earliest benchedUntil
      this.proxies.sort((a, b) => a.benchedUntil - b.benchedUntil);
      const chosen = this.proxies[0]!;
      chosen.benchedUntil = 0;
      chosen.lastUsed = now;
      return chosen.url;
    }

    // Sort by failure count asc, lastUsed asc, and pick from top pool for randomness
    available.sort((a, b) => {
      if (a.failCount !== b.failCount) return a.failCount - b.failCount;
      return a.lastUsed - b.lastUsed;
    });

    // Pick randomly from top 20% available
    const topPoolSize = Math.max(1, Math.floor(available.length * 0.2));
    const randomIndex = Math.floor(Math.random() * topPoolSize);
    const selected = available[randomIndex]!;

    selected.lastUsed = now;
    return selected.url;
  }

  public reportSuccess(proxyUrl: string): void {
    const p = this.proxies.find(x => x.url === proxyUrl);
    if (p) {
      p.successCount++;
    }
  }

  public reportRateLimit(proxyUrl: string, benchMs: number = 15 * 60 * 1000): void {
    const p = this.proxies.find(x => x.url === proxyUrl);
    if (p) {
      p.rateLimitCount++;
      p.benchedUntil = Date.now() + benchMs;
      console.warn(`[ProxyManager] Proxy ${proxyUrl} RATE-LIMITED! Benched for ${Math.round(benchMs / 1000)}s.`);
    }
  }

  public reportFailure(proxyUrl: string): void {
    const p = this.proxies.find(x => x.url === proxyUrl);
    if (p) {
      p.failCount++;
      // If failure count > 5, bench for 5 minutes
      if (p.failCount >= 5) {
        p.benchedUntil = Date.now() + 5 * 60 * 1000;
      }
    }
  }

  public getStats() {
    const now = Date.now();
    const total = this.proxies.length;
    const benched = this.proxies.filter(p => p.benchedUntil > now).length;
    const healthy = total - benched;
    return { total, healthy, benched };
  }
}

// Default singleton instance
export const proxyManager = new SmartProxyManager();
