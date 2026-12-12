export interface ProxyEndpoint {
  id: string;
  url: string;
  provider: string; // 'webshare' | 'brightdata' | 'custom' | string
  successCount: number;
  failCount: number;
  rateLimitCount: number;
  benchedUntil: number;
  lastUsed: number;
  bytesTransferred?: number;
}

export interface ProxyProvider {
  name: string;
  loadProxies(): ProxyEndpoint[] | Promise<ProxyEndpoint[]>;
  isEnabled(): boolean;
}

export interface ProxyServiceStats {
  total: number;
  healthy: number;
  benched: number;
  byProvider: Record<string, { total: number; healthy: number; benched: number }>;
}
