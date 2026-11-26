// Static server for the E2E site pages (SPEC §8.1).
//
// Listens on 127.0.0.1 with a random port, but pages must be loaded as http://localhost:PORT/… (never the IP):
// imgur answers 403 when the Referer is an IP literal. Serves only test/e2e/site/*.html, with per-path headers:
//   /csp.html      → a Discord-like Content-Security-Policy
//   /docwrite.html → the same policy (inherited by its document.write() frames)
//   /fallback.html → the same policy (an image whose onerror handler shows a fallback)
//   /csp-ro.html   → a Content-Security-Policy-Report-Only policy that leaves out every relay host
//   /coep.html     → Cross-Origin-Embedder-Policy: require-corp
// and accepts CSP violation reports (POST /csp-report → 204; the body is discarded, `cspReports` counts them).
//
// Standalone: `node test/e2e/server.mjs [--port=N]` serves the site until Ctrl-C (for manual checks).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SITE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'site');

const DISCORD_LIKE_CSP = "default-src 'self' 'unsafe-inline'; img-src 'self' https://i.imgur.com blob: data:; "
  + 'media-src https://i.imgur.com blob:; frame-src https://i.imgur.com https://imgur.com';

/** Extra response headers per path (the csp.html and coep.html values are SPEC §8.1's). */
export const PAGE_HEADERS = Object.freeze({
  '/csp.html': Object.freeze({ 'Content-Security-Policy': DISCORD_LIKE_CSP }),
  '/docwrite.html': Object.freeze({ 'Content-Security-Policy': DISCORD_LIKE_CSP }),
  '/fallback.html': Object.freeze({ 'Content-Security-Policy': DISCORD_LIKE_CSP }),
  '/csp-ro.html': Object.freeze({
    'Content-Security-Policy-Report-Only': "img-src 'self' https://i.imgur.com data:; media-src 'self' https://i.imgur.com; "
      + 'report-uri /csp-report',
  }),
  '/coep.html': Object.freeze({ 'Cross-Origin-Embedder-Policy': 'require-corp' }),
});

const PAGE_NAME_RE = /^\/[A-Za-z0-9][A-Za-z0-9._-]*\.html$/;

/**
 * Starts the site server.
 * @param {{ root?: string, port?: number, onRequest?: (info: { method: string, path: string, search: string,
 *          headers: object }) => void }} [options]  `onRequest` observes every request (tests and probes).
 * @returns {Promise<{ server: http.Server, port: number, origin: string, url: (name: string) => string,
 *          cspReports: number, close: () => Promise<void> }>}  `origin` is http://localhost:PORT.
 */
export function startServer({ root = SITE_DIR, port = 0, onRequest } = {}) {
  let cspReports = 0;
  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      pathname = url.pathname;
    }
    if (typeof onRequest === 'function') {
      try {
        onRequest({ method: req.method, path: pathname, search: url.search, headers: req.headers });
      } catch {
        // observers must not break serving
      }
    }
    if (req.method === 'POST' && pathname === '/csp-report') {
      req.resume(); // the report body is not needed
      req.on('end', () => {
        cspReports++;
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (pathname === '/') pathname = '/index.html';
    if (!PAGE_NAME_RE.test(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('not found');
      return;
    }
    fs.readFile(path.join(root, pathname.slice(1)), (err, body) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        ...(PAGE_HEADERS[pathname] ?? {}),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      const actualPort = server.address().port;
      const origin = `http://localhost:${actualPort}`;
      let closing = null;
      resolve({
        server,
        port: actualPort,
        origin,
        url: (name) => `${origin}/${String(name).replace(/^\/+/, '')}`,
        get cspReports() {
          return cspReports;
        },
        close: () => {
          closing ??= new Promise((done) => {
            server.close(() => done());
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
  const portArg = process.argv.slice(2).find((a) => a.startsWith('--port='));
  const port = portArg ? Number(portArg.slice('--port='.length)) : 0;
  const site = await startServer({ port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0 });
  const pages = fs.readdirSync(SITE_DIR).filter((f) => f.endsWith('.html')).sort();
  process.stdout.write(`Serving ${SITE_DIR} at ${site.origin}/ (Ctrl-C to stop)\n`);
  for (const p of pages) process.stdout.write(`  ${site.url(p)}\n`);
  const stop = () => {
    site.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
