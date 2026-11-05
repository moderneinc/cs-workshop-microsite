'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('./lib/config');
const { Storage } = require('./lib/storage');
const { Metrics } = require('./lib/metrics');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const payload = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (rel && !path.extname(rel)) rel += '.html'; // /upload -> upload.html
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found');
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/** Server-Sent Events hub: pushes metric snapshots to every open dashboard. */
function createLiveFeed(metrics) {
  const clients = new Set();
  let timer = null;
  const broadcast = () => {
    timer = null;
    const msg = `event: metrics\ndata: ${JSON.stringify(metrics.snapshot())}\n\n`;
    for (const res of clients) res.write(msg);
  };
  // Coalesce bursts (a single drop can be thousands of files) into ~2 pushes a second.
  metrics.on('change', () => { if (!timer) timer = setTimeout(broadcast, 500); });
  const heartbeat = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25_000);
  heartbeat.unref();

  return {
    subscribe(req, res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // disable proxy buffering (nginx)
      });
      res.write(`retry: 3000\nevent: metrics\ndata: ${JSON.stringify(metrics.snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
    },
    close() {
      clearInterval(heartbeat);
      clearTimeout(timer);
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}

function createServer(config) {
  const storage = new Storage(config.storage);
  const metrics = new Metrics(config.storage.dir, { dashboard: config.dashboard });
  const live = createLiveFeed(metrics);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    try {
      // GET /api/config -> public branding + limits for the UI
      if (req.method === 'GET' && url.pathname === '/api/config') {
        return send(res, 200, {
          branding: config.branding,
          limits: { maxFileSizeMb: config.storage.maxFileSizeMb },
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/metrics') {
        return send(res, 200, metrics.snapshot());
      }

      if (req.method === 'GET' && url.pathname === '/api/metrics/stream') {
        return live.subscribe(req, res);
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        return send(res, 200, { ok: true });
      }

      // PUT /api/files?path=<relative path>  (raw file bytes as body)
      if (req.method === 'PUT' && url.pathname === '/api/files') {
        const { absPath, ...result } = await storage.writeFile(url.searchParams.get('path'), req);
        if (absPath) metrics.ingestFile(absPath); // queued; the dashboard updates via the live feed
        return send(res, result.duplicate ? 200 : 201, result);
      }

      if (parts[0] === 'api') return send(res, 404, { error: 'Not found' });
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
      return send(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) console.error(err);
      // Drain any unread request body so the client sees the response instead of a reset.
      if (!req.complete) req.resume();
      if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Internal server error' : err.message });
    }
  });

  server.storage = storage;
  server.metrics = metrics;
  server.on('close', () => live.close());
  return server;
}

async function main() {
  const config = loadConfig();
  const server = createServer(config);
  await server.storage.init();
  await server.metrics.rebuild();
  const rescanSec = Number(config.metrics.rescanIntervalSec) || 0;
  if (rescanSec > 0) setInterval(() => server.metrics.scanForNew(), rescanSec * 1000).unref();
  server.listen(config.server.port, config.server.host, () => {
    console.log(`${config.branding.company} ${config.branding.siteTitle}`);
    console.log(`  listening on http://${config.server.host}:${config.server.port}`);
    console.log(`  storing traces in ${server.storage.traceRoot}`);
    const m = server.metrics.snapshot();
    console.log(`  metrics: ${m.recipeRuns} recipe runs, ${m.people} people, ${Math.round(m.hoursSaved)} h saved`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { createServer };
