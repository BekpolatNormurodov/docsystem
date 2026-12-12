import fs from 'node:fs';
import path from 'node:path';
import { ProxyEndpoint, ProxyProvider } from './types';

export class WebshareProxyProvider implements ProxyProvider {
  public name = 'webshare';
  private csvPath: string;
  private jsonPath: string;

  constructor(options?: { csvPath?: string; jsonPath?: string }) {
    this.csvPath = options?.csvPath || '/Users/khurshid28/Downloads/webshare-endpoints (1).csv';
    this.jsonPath = options?.jsonPath || path.join(process.cwd(), 'data', 'webshare-proxies.json');
  }

  public isEnabled(): boolean {
    return true;
  }

  public loadProxies(): ProxyEndpoint[] {
    const rawList: string[] = [];

    // 1. Try reading JSON first (fastest and available in Git / Docker container)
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
        console.warn(`[WebshareProxyProvider] Error reading JSON: ${e.message}`);
      }
    }

    // 2. Try reading CSV if available
    const altCsvPath = path.join(process.cwd(), 'data', 'webshare-endpoints.csv');
    const sourceCsv = fs.existsSync(this.csvPath) ? this.csvPath : (fs.existsSync(altCsvPath) ? altCsvPath : null);

    if (sourceCsv) {
      try {
        const content = fs.readFileSync(sourceCsv, 'utf-8');
        for (const line of content.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.toLowerCase().startsWith('endpoint')) continue;
          let proxyUrl = trimmed;
          if (!proxyUrl.startsWith('http://') && !proxyUrl.startsWith('https://')) {
            proxyUrl = `http://${proxyUrl}`;
          }
          if (!rawList.includes(proxyUrl)) {
            rawList.push(proxyUrl);
          }
        }
      } catch (e: any) {
        console.warn(`[WebshareProxyProvider] Error reading CSV: ${e.message}`);
      }
    }

    // Save JSON back for persistence
    if (rawList.length > 0) {
      try {
        const dir = path.dirname(this.jsonPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(this.jsonPath, JSON.stringify(rawList, null, 2), 'utf-8');
      } catch { /* ignore */ }
    }

    return rawList.map((url, index) => ({
      id: `webshare-${index + 1}`,
      url,
      provider: 'webshare',
      successCount: 0,
      failCount: 0,
      rateLimitCount: 0,
      benchedUntil: 0,
      lastUsed: 0,
      bytesTransferred: 0,
    }));
  }
}
