// TASHQI INTERNETGA CHIQISH — bitta kalit: MAC_TUNNEL=true | false (.env.production).
//
// true  → serverdagi HAMMA tashqi `fetch` (mib.uz, *.sud.uz, *.egov.uz, hippo, …) cabinet-proxy
//         sidecar'iga, undan Mac'ga ochilgan teskari SSH tunnelga ketadi, ya'ni tashqi saytlar
//         Mac'ning internetini ko'radi. Mac tomoni: scripts/mac-tunnel.sh.
// false → hech narsa o'zgarmaydi: har so'rov serverning o'z internetidan chiqadi.
//
// Har modulga alohida proxy ulash o'rniga global dispatcher almashtiriladi — yangi qo'shilgan fetch
// ham o'zi tunnelga tushadi. Ichki manzillar (mysql, role-service, 127.0.0.1, LAN) hech qachon tunnelga
// ketmaydi. Tunnel uzilsa so'rov XATO beradi, server IP'siga jimgina qaytmaydi.
import { isIP } from 'node:net';
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici';

export function macTunnelEnabled(value = process.env.MAC_TUNNEL): boolean {
  return /^(true|1|yes|on)$/i.test((value ?? '').trim());
}

/** Docker tarmog'i / shu mashina / LAN manzilimi (tunnelga YUBORILMAYDI). */
export function isInternalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(h);
  if (family === 4) {
    const [a, b] = h.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (family === 6) return h === '::' || h === '::1' || /^(f[cd]|fe[89ab]|::ffff:)/.test(h);
  // Nuqtasiz nom — compose xizmati (mysql, role-service) yoki localhost.
  return !h.includes('.') || /\.(local|localhost|internal)$/.test(h);
}

/** Tashqi manzil → proxy, ichki manzil → to'g'ridan-to'g'ri. */
export class EgressDispatcher extends Dispatcher {
  private direct = new Agent();
  private proxy: ProxyAgent;

  constructor(proxyUrl: string) {
    super();
    this.proxy = new ProxyAgent(proxyUrl);
  }

  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
    const target = isInternalHost(new URL(String(opts.origin)).hostname) ? this.direct : this.proxy;
    return target.dispatch(opts as never, handler);
  }

  async close(): Promise<void> { await Promise.all([this.direct.close(), this.proxy.close()]); }
  async destroy(): Promise<void> { await Promise.all([this.direct.destroy(), this.proxy.destroy()]); }
}

/** Jarayon boshida bir marta chaqiriladi (web: instrumentation.ts, worker: worker/index.ts). */
export function installEgress(): void {
  if (!macTunnelEnabled()) return;
  const proxyUrl = process.env.CABINET_PROXY_URL;
  if (!proxyUrl) {
    console.warn('[egress] MAC_TUNNEL=true, lekin CABINET_PROXY_URL yoʻq — tunnel ulanmadi, toʻgʻridan-toʻgʻri chiqiladi');
    return;
  }
  setGlobalDispatcher(new EgressDispatcher(proxyUrl));
  console.log(`[egress] MAC_TUNNEL=true — barcha tashqi soʻrovlar Mac tunneli orqali (${proxyUrl})`);
}
