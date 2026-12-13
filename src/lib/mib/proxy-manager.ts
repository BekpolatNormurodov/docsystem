import { proxyService } from '../proxy/proxy-service';

export class SmartProxyManager {
  public loadProxies(): void {
    proxyService.reloadAll();
  }

  public getProxy(): string | null {
    return proxyService.getProxy();
  }

  public acquireProxy(): string | null {
    return proxyService.acquireProxy();
  }

  public markInUse(proxyUrl: string | null | undefined): void {
    proxyService.markInUse(proxyUrl);
  }

  public releaseProxy(proxyUrl: string | null | undefined): void {
    proxyService.releaseProxy(proxyUrl);
  }

  public reportSuccess(proxyUrl: string, bytes?: number): void {
    proxyService.reportSuccess(proxyUrl, bytes);
  }

  public reportRateLimit(proxyUrl: string, benchMs?: number): void {
    proxyService.reportRateLimit(proxyUrl, benchMs);
  }

  public reportFailure(proxyUrl: string): void {
    proxyService.reportFailure(proxyUrl);
  }

  public getStats() {
    return proxyService.getStats();
  }
}

export const proxyManager = new SmartProxyManager();
