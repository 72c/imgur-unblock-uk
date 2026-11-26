// Local forward proxy with HTTP Basic proxy authentication, for E15/E27/E33 (SPEC §8.3, own-proxy wizard).
//
// Supports CONNECT tunnels (HTTPS) and absolute-form plain-HTTP requests. A request without valid
// `Proxy-Authorization: Basic base64(user:pass)` gets 407 with `Proxy-Authenticate: Basic`, so the browser's
// webRequest.onAuthRequired (isProxy) path is exercised. Only imgur hosts are forwarded, which is all the
// extension's PAC routes through a proxy; it binds to 127.0.0.1, so it is never an open relay.
//
// From the UK every real exit is geoblocked, so a working proxy cannot be reached for real. `tunnelOverride` sends a
// CONNECT to a local server instead: startFakeImgurServer() is a TLS server (test-only self-signed certificate in
// tls/, which only a browser told to ignore certificate errors accepts) that answers the canary like imgur outside the
// UK does: /J5LVHEL.jpg → 200 image/jpeg, 12609 bytes.
//
// Standalone: `node test/e2e/proxy-server.mjs [--port=N] [--user=U] [--pass=P]`.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const IMGUR_HOST_RE = /^(?:[a-z0-9-]+\.)*imgur\.(?:com|io)$/i;
const ALLOWED_PORTS = new Set([80, 443]);
const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Size of i.imgur.com/J5LVHEL.jpg (SPEC §8.2), the canary image. */
export const CANARY_JPEG_BYTES = 12609;

function parseAuthority(authority) {
  const m = /^(\[[0-9A-Fa-f:.]+\]|[^:\s/]+):(\d{1,5})$/.exec(authority ?? '');
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1].replace(/^\[|\]$/g, ''), port };
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Starts the proxy.
 * @param {{ username?: string, password?: string, host?: string, port?: number, realm?: string,
 *           allowHost?: (hostname: string) => boolean,
 *           tunnelOverride?: (hostname: string, port: number) => ({ host: string, port: number } | null) }} [options]
 *   `tunnelOverride`: where an authenticated, allowed CONNECT really goes (null → the requested host).
 * @returns {Promise<{ server: http.Server, host: string, port: number, url: string, username: string,
 *           password: string, stats: object, close: () => Promise<void> }>}
 *   `stats` = { challenges, badCredentials, tunnels, overridden, requests, refused, upstreamErrors, log[] } (live).
 */
export function startProxyServer({
  username = 'user',
  password = 'pass',
  host = '127.0.0.1',
  port = 0,
  realm = 'ibx-e2e',
  allowHost = (h) => IMGUR_HOST_RE.test(h),
  tunnelOverride = null,
} = {}) {
  const expected = `${username}:${password}`;
  const stats = { challenges: 0, badCredentials: 0, tunnels: 0, overridden: 0, requests: 0, refused: 0, upstreamErrors: 0, log: [] };
  const sockets = new Set();
  const record = (entry) => {
    if (stats.log.length < 500) stats.log.push({ at: Date.now(), ...entry });
  };
  const track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  };

  /** 'ok' | 'missing' | 'bad' */
  const checkAuth = (headers) => {
    const raw = headers['proxy-authorization'];
    if (raw === undefined) return 'missing';
    const m = /^basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(raw));
    if (!m) return 'bad';
    return sameSecret(Buffer.from(m[1], 'base64').toString('utf8'), expected) ? 'ok' : 'bad';
  };
  const challenge = (auth, target) => {
    stats.challenges++;
    if (auth === 'bad') stats.badCredentials++;
    record({ kind: 'auth', target, result: auth === 'bad' ? '407 bad credentials' : '407 no credentials' });
  };

  const server = http.createServer((req, res) => {
    let target = null;
    try {
      target = new URL(req.url);
    } catch {
      target = null;
    }
    if (!target || !/^https?:$/.test(target.protocol)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
      res.end('ibx e2e forward proxy: send absolute-form requests or CONNECT\n');
      return;
    }
    const auth = checkAuth(req.headers);
    if (auth !== 'ok') {
      challenge(auth, target.href);
      res.writeHead(407, { 'Proxy-Authenticate': `Basic realm="${realm}"`, 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }
    if (target.protocol !== 'http:' || !allowHost(target.hostname)
        || !ALLOWED_PORTS.has(Number(target.port || 80))) {
      stats.refused++;
      record({ kind: 'http', target: target.href, result: '403 refused' });
      res.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
      res.end();
      return;
    }
    stats.requests++;
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const upstream = http.request({
      host: target.hostname,
      port: Number(target.port || 80),
      method: req.method,
      path: target.pathname + target.search,
      headers,
    }, (upRes) => {
      record({ kind: 'http', target: target.href, result: String(upRes.statusCode) });
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', (e) => {
      stats.upstreamErrors++;
      record({ kind: 'http', target: target.href, result: `upstream error ${e.code ?? e.message}` });
      if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0', Connection: 'close' });
      res.end();
    });
    req.pipe(upstream);
  });

  server.on('connection', track);

  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    const auth = checkAuth(req.headers);
    if (auth !== 'ok') {
      challenge(auth, req.url);
      client.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="${realm}"\r\n`
        + 'Content-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = parseAuthority(req.url);
    if (!target || !allowHost(target.host) || !ALLOWED_PORTS.has(target.port)) {
      stats.refused++;
      record({ kind: 'connect', target: req.url, result: '403 refused' });
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    let established = false;
    const dest = (typeof tunnelOverride === 'function' ? tunnelOverride(target.host, target.port) : null) ?? target;
    const overridden = dest !== target;
    const upstream = net.connect(dest.port, dest.host);
    track(upstream);
    upstream.once('connect', () => {
      established = true;
      stats.tunnels++;
      if (overridden) stats.overridden++;
      record({ kind: 'connect', target: req.url, result: overridden ? `200 tunnel to ${dest.host}:${dest.port}` : '200 tunnel' });
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', (e) => {
      stats.upstreamErrors++;
      record({ kind: 'connect', target: req.url, result: `upstream error ${e.code ?? e.message}` });
      if (established) client.destroy();
      else client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    client.on('close', () => upstream.destroy());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const actualPort = server.address().port;
      let closing = null;
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://localhost:${actualPort}`,
        username,
        password,
        stats,
        close: () => {
          closing ??= new Promise((done) => {
            server.close(() => done());
            for (const s of sockets) s.destroy();
            server.closeAllConnections?.();
          });
          return closing;
        },
      });
    });
  });
}

/**
 * A JPEG-framed body of exactly `bytes` bytes (SOI, JFIF APP0, one comment segment of filler, EOI). Not a decodable
 * picture: the canary only reads the status, the content type and the length (§7.1 classifyCanary).
 */
export function fakeJpeg(bytes = CANARY_JPEG_BYTES) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const fixed = 2 + app0.length + 4 + 2; // SOI + APP0 + COM marker and length + EOI
  const fill = bytes - fixed;
  if (fill < 0 || fill + 2 > 0xffff) throw new RangeError(`fakeJpeg: ${bytes} bytes cannot be framed`);
  const com = Buffer.alloc(4 + fill, 0x20);
  com.writeUInt16BE(0xfffe, 0);
  com.writeUInt16BE(fill + 2, 2);
  com.write('ibx e2e fake imgur canary (not a real image)', 4, 'latin1');
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, com, Buffer.from([0xff, 0xd9])]);
}

/**
 * TLS server standing in for i.imgur.com outside the UK, reached only through startProxyServer's tunnelOverride.
 * GET /J5LVHEL.jpg (any query) → 200 image/jpeg, 12609 bytes; anything else → 404. Binds to 127.0.0.1.
 * @returns {Promise<{ port: number, stats: { requests: number, canary: number, log: string[] }, close: () => Promise<void> }>}
 */
export function startFakeImgurServer({ host = '127.0.0.1', port = 0 } = {}) {
  const body = fakeJpeg();
  const stats = { requests: 0, canary: 0, tlsErrors: [], log: [] };
  const sockets = new Set();
  const server = https.createServer({
    key: fs.readFileSync(path.join(HERE, 'tls', 'fake-imgur-key.pem')),
    cert: fs.readFileSync(path.join(HERE, 'tls', 'fake-imgur-cert.pem')),
  }, (req, res) => {
    stats.requests++;
    let pathname = '';
    try {
      pathname = new URL(req.url, 'https://i.imgur.com').pathname;
    } catch {
      pathname = '';
    }
    if (stats.log.length < 200) stats.log.push(`${req.method} ${req.headers.host ?? '?'}${req.url}`);
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/J5LVHEL.jpg') {
      stats.canary++;
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('not found (ibx e2e fake imgur)');
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('tlsClientError', (e) => {
    if (stats.tlsErrors.length < 20) stats.tlsErrors.push(String(e?.code ?? e?.message ?? e)); // e.g. the browser refused the certificate
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      let closing = null;
      resolve({
        port: server.address().port,
        stats,
        close: () => {
          closing ??= new Promise((done) => {
            server.close(() => done());
            for (const s of sockets) s.destroy();
            server.closeAllConnections?.();
          });
          return closing;
        },
      });
    });
  });
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = path.resolve(fileURLToPath(import.meta.url));
  const invoked = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

if (isMain()) {
  const opt = (name, fallback) => {
    const a = process.argv.slice(2).find((x) => x.startsWith(`--${name}=`));
    return a ? a.slice(name.length + 3) : fallback;
  };
  const portNum = Number(opt('port', '0'));
  const proxy = await startProxyServer({
    username: opt('user', 'user'),
    password: opt('pass', 'pass'),
    port: Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535 ? portNum : 0,
  });
  process.stdout.write(`Proxy on ${proxy.url} (Basic auth ${proxy.username}:${proxy.password}; imgur hosts only). Ctrl-C to stop.\n`);
  let seen = 0;
  const timer = setInterval(() => {
    for (; seen < proxy.stats.log.length; seen++) {
      const e = proxy.stats.log[seen];
      process.stdout.write(`${new Date(e.at).toISOString()} ${e.kind} ${e.target} → ${e.result}\n`);
    }
  }, 250);
  const stop = () => {
    clearInterval(timer);
    proxy.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
