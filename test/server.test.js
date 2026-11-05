'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server');
const { Storage, listFiles, withHashSuffix } = require('../lib/storage');
const { toTraceRelative } = require('../lib/trace-paths');
const { loadConfig } = require('../lib/config');

let server, base, dir, root;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtx-test-'));
  root = path.join(dir, 'trace');
  const config = loadConfig({});
  config.storage = { dir, maxFileSizeMb: 1 };
  server = createServer(config);
  await server.storage.init();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (p, body) => fetch(`${base}/api/files?path=${encodeURIComponent(p)}`, { method: 'PUT', body });
const stored = async () => (await listFiles(root)).map((f) => path.relative(root, f).split(path.sep).join('/')).sort();

test('toTraceRelative maps any dropped folder onto the trace layout and rejects bad paths', () => {
  for (const p of ['trace/run/a.csv', 'cli/trace/run/a.csv', '.moderne/cli/trace/run/a.csv', 'run/a.csv', 'trace\\run\\a.csv']) {
    assert.equal(toTraceRelative(p), 'run/a.csv', p);
  }
  assert.equal(toTraceRelative('a.csv'), 'a.csv');
  assert.equal(toTraceRelative('run/trace'), 'run/trace'); // a *file* called trace isn't the folder
  for (const bad of ['', null, '../x', 'a/../../x', '/etc/passwd', '\\x', 'C:/x', 'a/./b', 'a\0b', 'x'.repeat(1025)]) {
    assert.equal(toTraceRelative(bad), null, String(bad));
  }
});

test('withHashSuffix keeps the extension, including compound ones', () => {
  assert.equal(withHashSuffix('telemetry.log', 'abcdef1234'), 'telemetry.abcdef12.log');
  assert.equal(withHashSuffix('run/a.csv.zip', 'abcdef1234'), 'run/a.abcdef12.csv.zip');
  assert.equal(withHashSuffix('noext', 'abcdef1234'), 'noext.abcdef12');
});

test('stores uploads in one trace folder and skips identical content', async () => {
  const first = await put('trace/run/one.csv', 'a,b\n1,2\n');
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { path: 'run/one.csv', bytes: 8, duplicate: false });
  assert.equal(fs.readFileSync(path.join(root, 'run/one.csv'), 'utf8'), 'a,b\n1,2\n');

  // Same path, same content.
  const again = await put('trace/run/one.csv', 'a,b\n1,2\n');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).duplicate, true);

  // Same content somewhere else in run/: a trace that moved to pushed/.
  assert.equal((await (await put('trace/run/pushed/one.csv', 'a,b\n1,2\n')).json()).duplicate, true);
  // Dropped from a parent folder: same layout.
  assert.equal((await (await put('.moderne/cli/trace/build/b.csv', 'build\n')).json()).path, 'build/b.csv');
  assert.deepEqual(await stored(), ['build/b.csv', 'run/one.csv']);
});

test('different content at a taken path is kept, never overwritten', async () => {
  await put('trace/telemetry.log', 'alice');
  const bob = await (await put('trace/telemetry.log', 'bob')).json();
  assert.match(bob.path, /^telemetry\.[0-9a-f]{8}\.log$/);
  assert.equal(fs.readFileSync(path.join(root, 'telemetry.log'), 'utf8'), 'alice');
  assert.equal(fs.readFileSync(path.join(root, bob.path), 'utf8'), 'bob');
  // Re-uploading either one is a duplicate.
  assert.equal((await (await put('trace/telemetry.log', 'bob')).json()).duplicate, true);
  assert.equal((await (await put('trace/telemetry.log', 'alice')).json()).duplicate, true);
});

test('simultaneous uploads: identical content stored once, same path keeps both', async () => {
  const same = await Promise.all(Array.from({ length: 8 }, () => put('trace/c/same.csv', 'identical')));
  assert.equal(same.filter((r) => r.status === 201).length, 1);
  assert.equal(same.filter((r) => r.status === 200).length, 7);

  const bodies = Array.from({ length: 8 }, (_, i) => `content-${i}`);
  const results = await Promise.all(bodies.map((b) => put('trace/c/clash.log', b).then((r) => r.json())));
  const paths = results.map((r) => r.path);
  assert.equal(new Set(paths).size, 8);
  results.forEach((r, i) => assert.equal(fs.readFileSync(path.join(root, r.path), 'utf8'), bodies[i]));
});

test('a CSV stored outside run/ does not stop the identical file under run/ from counting', async () => {
  const body = 'loose,csv\n';
  assert.equal((await put('loose.csv', body)).status, 201);
  assert.equal((await put('other/loose.csv', body)).status, 200);
  assert.equal((await put('trace/run/loose.csv', body)).status, 201);
});

test('the content index survives a restart', async () => {
  await put('trace/run/keep.csv', 'keep me\n');
  const restarted = new Storage({ dir, maxFileSizeMb: 1 });
  await restarted.init();
  const { Readable } = require('node:stream');
  const res = await restarted.writeFile('trace/run/keep.csv', Readable.from([Buffer.from('keep me\n')]));
  assert.equal(res.duplicate, true);
});

test('rejects traversal and oversized files, leaving nothing behind', async () => {
  const before = await stored();
  assert.equal((await put('../../evil.csv', 'x')).status, 400);
  assert.equal((await put('/etc/evil.csv', 'x')).status, 400);
  assert.equal((await put('big.csv', Buffer.alloc(1024 * 1024 + 1))).status, 413);
  assert.deepEqual(await stored(), before);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.tmp')), []);
  assert.ok(!fs.existsSync(path.join(dir, 'evil.csv')));

  // An oversized file must not poison the index: a later small file still stores.
  assert.equal((await put('after-big.csv', 'small')).status, 201);
});

test('a path that conflicts with a stored file returns 409', async () => {
  await put('trace/conflict', 'i am a file');
  assert.equal((await put('trace/conflict/child.csv', 'x')).status, 409);
  // The rejected content isn't marked as stored.
  assert.equal((await put('trace/ok/child.csv', 'x')).status, 201);
});

test('serves the pages and branding config, and the old upload API is gone', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Workshop impact/);
  const upload = await (await fetch(base + '/upload')).text();
  assert.match(upload, /Drag your <code>trace<\/code> folder/);
  assert.doesNotMatch(upload, /uploader|Your name/);
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.branding.company, 'Moderne');
  assert.deepEqual(cfg.limits, { maxFileSizeMb: 1 });
  assert.equal((await fetch(`${base}/..%2fserver.js`)).status, 404);
  assert.equal((await fetch(`${base}/api/uploads`, { method: 'POST', body: '{}' })).status, 404);
});
