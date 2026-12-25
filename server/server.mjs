#!/usr/bin/env node
// Serves the browser debugger over HTTP.  Zero configuration:
//
//   node server/server.mjs
//
// Environment:
//   HTTP_PORT (8080)  port for the web console
//   HOST      (0.0.0.0)

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOST = process.env.HOST || '0.0.0.0';
const HTTP_PORT = Number(process.env.HTTP_PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gdb': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

// GDB's wasm payload changes only with a rebuild; cache both the raw and
// precompressed representations for 48 hours.
const WASM_CACHE_CONTROL = 'public, max-age=172800';

// Whether the request accepts a gzip transfer encoding.
function acceptsGzip(header) {
  if (!header) {
    return false;
  }
  let wildcard = false;
  for (const part of String(header).split(',')) {
    const [rawEncoding, ...params] = part.trim().split(';');
    const encoding = rawEncoding.trim().toLowerCase();
    if (!encoding) {
      continue;
    }
    let q = 1;
    for (const param of params) {
      const index = param.indexOf('=');
      if (index === -1) {
        continue;
      }
      if (param.slice(0, index).trim().toLowerCase() !== 'q') {
        continue;
      }
      const parsed = Number.parseFloat(param.slice(index + 1).trim());
      if (Number.isFinite(parsed)) {
        q = parsed;
      }
    }
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      return q > 0;
    }
    if (encoding === '*' && q > 0) {
      wildcard = true;
    }
  }
  return wildcard;
}

const httpServer = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    let pathname = decodeURIComponent(url.pathname);

    if (pathname === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/api/session-bridge') {
      // The Node server only hosts the page. MCP sessions are provided by
      // server-go, so report the bridge as disabled without a 404.
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({ enabled: false, protocol: 1 }));
      return;
    }
    if (pathname === '/') {
      response.writeHead(302, { Location: '/web/debugger.html' });
      response.end();
      return;
    }
    if (pathname === '/web' || pathname === '/web/') {
      response.writeHead(302, { Location: '/web/debugger.html' });
      response.end();
      return;
    }
    if (pathname === '/llm.txt') {
      // The source file lives with the browser assets; expose it at the
      // conventional site-root path for agents.
      pathname = '/web/llm.txt';
    }

    if (pathname.endsWith('/')) {
      pathname += 'index.html';
    }
    const relative = normalize(pathname).replace(/^([/\\])+/, '');
    const file = resolve(ROOT, relative);
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
      response.writeHead(403, { 'Content-Type': 'text/plain' });
      response.end('forbidden\n');
      return;
    }

    const info = await stat(file);
    if (!info.isFile()) {
      response.writeHead(404, { 'Content-Type': 'text/plain' });
      response.end('not found\n');
      return;
    }

    // If a precompressed gzip sibling exists (e.g. dist/gdb.wasm.gz), serve it
    // with Content-Encoding: gzip.  The browser decompresses it transparently
    // and the server never compresses on the fly.
    let gzipInfo = null;
    try {
      const candidate = await stat(`${file}.gz`);
      if (candidate.isFile()) {
        gzipInfo = candidate;
      }
    } catch {
      // No precompressed variant.
    }
    const useGzip = gzipInfo !== null && acceptsGzip(request.headers['accept-encoding']);
    const selectedFile = useGzip ? `${file}.gz` : file;
    const selectedInfo = useGzip ? gzipInfo : info;
    const isWasm = extname(file) === '.wasm';

    const headers = {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Content-Length': selectedInfo.size,
      'Cache-Control': isWasm ? WASM_CACHE_CONTROL : 'no-cache',
    };
    if (gzipInfo !== null) {
      headers['Vary'] = 'Accept-Encoding';
    }
    if (useGzip) {
      headers['Content-Encoding'] = 'gzip';
    }
    if (request.method === 'HEAD') {
      response.writeHead(200, headers);
      response.end();
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end();
      return;
    }
    const body = await readFile(selectedFile);
    response.writeHead(200, headers);
    response.end(body);
  } catch (error) {
    const status = error?.code === 'ENOENT' ? 404 : 500;
    response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(status === 404 ? 'not found\n' : `${error.message}\n`);
  }
});

httpServer.listen(HTTP_PORT, HOST, () => {
  console.log(`webgdb debugger: http://localhost:${HTTP_PORT}/`);
  console.log(`  also on LAN:  http://${HOST === '0.0.0.0' ? '<your-ip>' : HOST}:${HTTP_PORT}/`);
  console.log('press Ctrl-C to stop');
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    httpServer.close();
    process.exit(0);
  });
}
