// Minimal HTTP CONNECT forward proxy. The SAME file runs at both ends of the Mac tunnel:
//
//   web/worker ──▶ cabinet-proxy (server, :3128) ──▶ 127.0.0.1:3130 ═ssh -R═▶ proxy.js (Mac) ──▶ internet
//
// 1) SERVER SIDE — the `cabinet-proxy` compose service, network_mode:host, so its egress takes the
//    HOST's network path (the docsystem_default bridge reaches *.sud.uz only intermittently).
//    MAC_TUNNEL decides where each CONNECT goes:
//      true   → every public host is chained through the upstream CONNECT proxy (the Mac tunnel).
//      false  → dialed directly from this host, *.sud.uz only.
//      unset  → legacy: *.sud.uz only, via UPSTREAM_PROXY when that is set.
//    There is no silent fallback: tunnel down → 502, so traffic never leaks out of the server's own IP.
//
// 2) MAC SIDE — started by scripts/mac-tunnel.sh with ALLOW_ANY=1, BIND=127.0.0.1.
//
// Safety: only loopback/private clients are served (this port must never become a public open proxy),
// only ports 80/443, and never a private destination (the server must not reach the Mac's LAN/VPN).
const net = require('node:net');
const dns = require('node:dns');
const http = require('node:http');

const flag = (v) => /^(true|1|yes|on)$/i.test((v || '').trim());

const PORT = Number(process.env.PORT || 3128);
const BIND = process.env.BIND || '0.0.0.0';
const TUNNEL_SET = Boolean((process.env.MAC_TUNNEL || '').trim());
const TUNNEL = flag(process.env.MAC_TUNNEL);
const UPSTREAM_ADDR = (process.env.UPSTREAM_PROXY || '').trim();
// Upstream CONNECT proxy ("host:port"); '' → dial directly.
const UPSTREAM = TUNNEL ? (UPSTREAM_ADDR || '127.0.0.1:3130') : TUNNEL_SET ? '' : UPSTREAM_ADDR;
const ALLOW_ANY = TUNNEL || flag(process.env.ALLOW_ANY);
const ALLOW = /(^|\.)sud\.uz$/i;
const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS || 15_000);

const PRIVATE = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
]) PRIVATE.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10]]) PRIVATE.addSubnet(ip, bits, 'ipv6');

function isPrivate(address) {
  const ip = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '');
  const family = net.isIP(ip);
  return family !== 0 && PRIVATE.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

// DNS lookup that refuses names resolving to a private address (checked on the address actually dialed).
function publicLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter((a) => !isPrivate(a.address));
    if (!ok.length) return cb(new Error(`private address refused: ${host}`));
    return opts.all ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
  });
}

function refuse(socket, status, reason) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}

// Once the tunnel is up: pipe both ways. A clean close lets the peer flush what is still buffered.
function join(a, b) {
  a.pipe(b);
  b.pipe(a);
  a.on('close', (hadError) => (hadError ? b.destroy() : b.end()));
  b.on('close', () => a.destroy());
}

function open(target, options, client, onReady) {
  let ready = false;
  const up = net.connect(options);
  const fail = (why) => {
    if (!ready) {
      console.error(`[cabinet-proxy] ${target}${UPSTREAM ? ` via ${UPSTREAM}` : ''}: ${why}`);
      refuse(client, 502, UPSTREAM ? 'Mac tunnel unavailable' : 'Upstream unreachable');
    }
    ready = true;
    up.destroy();
  };
  const timer = setTimeout(() => fail('connect timeout'), CONNECT_TIMEOUT_MS);
  up.on('error', (e) => fail(e.code || e.message));
  up.on('close', () => { clearTimeout(timer); if (!ready) fail('closed before ready'); });
  client.on('error', () => up.destroy());
  client.on('close', () => up.destroy());
  up.on('connect', () => onReady(up, () => { ready = true; clearTimeout(timer); }, fail));
}

// Dial the destination from this machine's own network path.
function connectDirect(host, port, client, head) {
  open(`${host}:${port}`, { host, port, lookup: publicLookup }, client, (up, done) => {
    done();
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    join(up, client);
  });
}

// Chain the CONNECT through UPSTREAM, which dials the destination from ITS network path.
function connectViaUpstream(host, port, client, head) {
  const [uHost, uPort] = UPSTREAM.split(':');
  open(`${host}:${port}`, { host: uHost || '127.0.0.1', port: Number(uPort) || 3130 }, client, (up, done, fail) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) { if (buf.length > 16_384) fail('bad upstream response'); return; }
      up.removeListener('data', onData);
      up.pause();
      const status = buf.slice(0, buf.indexOf('\r\n')).toString('utf8');
      if (!/^HTTP\/1\.[01] 200/.test(status)) { fail(status.slice(0, 120)); return; }
      done();
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = buf.slice(idx + 4); // bytes after the header already belong to the tunnel
      if (rest.length) client.write(rest);
      if (head.length) up.write(head);
      join(up, client);
    };
    up.on('data', onData);
    up.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  });
}

const server = http.createServer((req, res) => {
  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('Only CONNECT is supported by this proxy.\n');
});

server.on('connection', (socket) => { if (!isPrivate(socket.remoteAddress)) socket.destroy(); });

server.on('connect', (req, client, head) => {
  client.on('error', () => client.destroy());
  const [host, portStr] = (req.url || '').split(':');
  const port = Number(portStr) || 443;
  if (!host || !(ALLOW_ANY || ALLOW.test(host)) || (port !== 443 && port !== 80) || isPrivate(host)) {
    refuse(client, 403, 'Forbidden');
    return;
  }
  if (UPSTREAM) connectViaUpstream(host, port, client, head);
  else connectDirect(host, port, client, head);
});

server.listen(PORT, BIND, () => {
  console.log(`[cabinet-proxy] CONNECT proxy on ${BIND}:${PORT} (allow: ${ALLOW_ANY ? 'any public host' : '*.sud.uz'}) → ${UPSTREAM ? `upstream ${UPSTREAM}` : 'direct'}`);
});
