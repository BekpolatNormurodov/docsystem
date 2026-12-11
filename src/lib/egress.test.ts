import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { EgressDispatcher, isInternalHost, macTunnelEnabled } from './egress';

describe('macTunnelEnabled', () => {
  it.each(['true', 'TRUE', '1', 'on', ' yes '])('%s → yoqilgan', (v) => expect(macTunnelEnabled(v)).toBe(true));
  it.each(['false', '0', '', 'off'])('«%s» → oʻchirilgan', (v) => expect(macTunnelEnabled(v)).toBe(false));
});

describe('isInternalHost', () => {
  it.each(['mysql', 'role-service', 'localhost', 'host.docker.internal', '127.0.0.1', '10.1.2.3', '172.17.0.1', '192.168.30.25', '[::1]'])(
    '%s — ichki', (h) => expect(isInternalHost(h)).toBe(true));
  it.each(['mib.uz', 'billing.sud.uz', 'xat.hippo.uz', '8.8.8.8', '172.32.0.1'])(
    '%s — tashqi', (h) => expect(isInternalHost(h)).toBe(false));
});

describe('EgressDispatcher', () => {
  let target: Server, proxy: Server;
  const connects: string[] = [];
  const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  let targetPort = 0, proxyPort = 0;

  beforeAll(async () => {
    target = createServer((_q, r) => r.end('salom'));
    targetPort = await listen(target);
    proxy = createServer();
    // Soxta tunnel: qaysi manzil so'ralganini yozadi va hammasini lokal target'ga ulaydi.
    proxy.on('connect', (req, socket) => {
      connects.push(req.url!);
      const up = connect(targetPort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.pipe(socket); socket.pipe(up);
      });
    });
    proxyPort = await listen(proxy);
  });
  afterAll(() => { target.closeAllConnections(); target.close(); proxy.closeAllConnections(); proxy.close(); });

  it('tashqi manzil proxy orqali, ichki manzil toʻgʻridan-toʻgʻri', async () => {
    const dispatcher = new EgressDispatcher(`http://127.0.0.1:${proxyPort}`);
    expect(await (await undiciFetch('http://mib.uz/', { dispatcher })).text()).toBe('salom');
    expect(connects).toEqual(['mib.uz:80']);
    expect(await (await undiciFetch(`http://127.0.0.1:${targetPort}/`, { dispatcher })).text()).toBe('salom');
    expect(connects).toHaveLength(1);
    await dispatcher.destroy();
  });
});
