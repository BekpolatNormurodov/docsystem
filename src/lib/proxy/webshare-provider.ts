import fs from 'node:fs';
import path from 'node:path';
import { ProxyEndpoint, ProxyProvider } from './types';

export class WebshareProxyProvider implements ProxyProvider {
  public name = 'webshare';

  public isEnabled(): boolean {
    return true;
  }

  public loadProxies(): ProxyEndpoint[] {
    const rawList: string[] = [];

    // 1. Try reading JSON file first (fastest, pre-bundled in repository & Docker)
    const jsonPath = path.join(process.cwd(), 'data', 'webshare-proxies.json');
    if (fs.existsSync(jsonPath)) {
      try {
        const content = fs.readFileSync(jsonPath, 'utf-8');
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const url = typeof item === 'string' ? item : item?.url;
            if (url && !rawList.includes(url)) {
              rawList.push(url);
            }
          }
        }
      } catch (e: any) {
        console.warn(`[WebshareProxyProvider] Error reading JSON: ${e.message}`);
      }
    }

    // 2. If JSON was empty, try CSV files as fallback
    if (rawList.length === 0) {
      const csvCandidates = [
        path.join(process.cwd(), 'data', 'webshare-endpoints.csv'),
        '/Users/khurshid28/Downloads/webshare-endpoints (1).csv'
      ];
      for (const csvPath of csvCandidates) {
        if (fs.existsSync(csvPath)) {
          try {
            const content = fs.readFileSync(csvPath, 'utf-8');
            for (const line of content.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.toLowerCase().startsWith('endpoint')) continue;
              const proxyUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://')
                ? trimmed
                : `http://${trimmed}`;
              if (!rawList.includes(proxyUrl)) {
                rawList.push(proxyUrl);
              }
            }
            if (rawList.length > 0) break;
          } catch (e: any) {
            console.warn(`[WebshareProxyProvider] Error reading CSV (${csvPath}): ${e.message}`);
          }
        }
      }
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
