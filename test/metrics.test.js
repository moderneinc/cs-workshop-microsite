'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createServer } = require('../server');
const { loadConfig } = require('../lib/config');
const { parseCsv } = require('../lib/csv');
const { readZip } = require('../lib/zip');
const { isRunTrace } = require('../lib/metrics');

const HEADER = 'origin,path,branch,developer,runOutcome,runId,runRecipeId,runRecipeOptions,runEstimatedEffortTimeSavingsMs';
const row = (repo, dev, runId, ms, opts = '') =>
  `github.com,${repo},main,${dev},Succeeded,${runId},org.openrewrite.Foo,${opts},${ms}`;

/** Build a minimal zip (deflate) in memory. The reader doesn't check CRCs. */
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = zlib.deflateRawSync(Buffer.from(content));
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, data); centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('parseCsv handles quoted fields with commas, escaped quotes and CRLF', () => {
  const rows = parseCsv('a,b,c\r\n1,"{""x"":""1"",""y"":""2""}",3\r\n\r\n4,,"multi\nline"\n');
  assert.deepEqual(rows, [['a', 'b', 'c'], ['1', '{"x":"1","y":"2"}', '3'], ['4', '', 'multi\nline']]);
});

test('readZip extracts deflated entries', () => {
  const entries = readZip(makeZip({ 'a.csv': 'hello', 'dir/b.csv': 'world' }));
  assert.deepEqual(entries.map((e) => [e.name, e.data.toString()]), [['a.csv', 'hello'], ['dir/b.csv', 'world']]);
});

test('isRunTrace only accepts files under a run/ folder', () => {
  assert.ok(isRunTrace('trace/run/run-trace-1.csv'));
  assert.ok(isRunTrace('trace/run/pushed/trace-1.csv'));
  assert.ok(isRunTrace('run/trace-1.csv.zip'));
  assert.ok(!isRunTrace('trace/build/build-trace-1.csv'));
  assert.ok(!isRunTrace('trace/run/._trace-1.csv'));
  assert.ok(!isRunTrace('trace/telemetry.log'));
});

let server, base, dir;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtx-metrics-'));
  const config = loadConfig({});
  config.storage = { dir, maxFileSizeMb: 10 };
  server = createServer(config);
  await server.storage.init();
  await server.metrics.rebuild();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function uploadFiles(files) {
  for (const [p, body] of Object.entries(files)) {
    const res = await fetch(`${base}/api/files?path=${encodeURIComponent(p)}`, { method: 'PUT', body });
    assert.ok(res.ok, `${p}: ${res.status}`);
  }
  await server.metrics.queue; // wait for queued ingests
}
const metrics = async () => (await fetch(`${base}/api/metrics`)).json();

test('aggregates hours, runs and people; de-dupes repeat uploads', async () => {
  assert.deepEqual(
    (({ hoursSaved, recipeRuns, people }) => ({ hoursSaved, recipeRuns, people }))(await metrics()),
    { hoursSaved: 0, recipeRuns: 0, people: 0 }
  );

  const run1 = [HEADER, row('a/one', 'Ann@Example.com', 'R1', 3_600_000, '"{""k"":""v"",""k2"":""v2""}"'), row('a/two', 'ann@example.com', 'R1', 1_800_000)].join('\n');
  const run2 = [HEADER, row('a/one', 'bob@example.com', 'R2', 7_200_000)].join('\n');
  // Build traces carry a developer too but must not count.
  const build = 'origin,path,branch,developer,buildId\ngithub.com,a/one,main,carol@example.com,B1\n';
  await uploadFiles({
    'trace/run/pushed/trace-R1.csv': run1,
    'trace/run/run-trace-R2.csv': run2,
    'trace/build/build-trace-B1.csv': build,
  });
  let m = await metrics();
  assert.equal(m.recipeRuns, 2);
  assert.equal(m.people, 2); // ann (case-insensitive) + bob
  assert.equal(m.hoursSaved, 3.5);
  assert.equal('uploads' in m, false);

  // Re-uploading the same file changes nothing.
  await uploadFiles({ 'trace/run/pushed/trace-R1.csv': run1 });
  m = await metrics();
  assert.equal(m.recipeRuns, 2);
  assert.equal(m.hoursSaved, 3.5);

  // Different file, same rows (a re-exported trace): stored, but counted once.
  await uploadFiles({ 'trace/run/copy-of-R1.csv': `${run1}\n` });
  m = await metrics();
  assert.equal(m.recipeRuns, 2);
  assert.equal(m.hoursSaved, 3.5);

  // Zipped trace with a blank developer -> "Unknown Developer".
  const run3 = [HEADER, row('b/x', '', 'R3', 3_600_000)].join('\n');
  await uploadFiles({
    'trace/run/trace-R3.csv.zip': makeZip({ 'trace-R3.csv': run3, '__MACOSX/._trace-R3.csv': 'junk' }),
  });
  m = await metrics();
  assert.equal(m.recipeRuns, 3);
  assert.equal(m.people, 3);
  assert.equal(m.hoursSaved, 4.5);

  // More blank-developer rows are the same "Unknown Developer"; a new name is a new person.
  await uploadFiles({
    'trace/run/trace-R4.csv': [HEADER, row('d/z', 'frank@example.com', 'R4', 0), row('d/w', '', 'R4', 0)].join('\n'),
  });
  m = await metrics();
  assert.equal(m.recipeRuns, 4);
  assert.equal(m.people, 4);

  // Files copied straight into the storage folder are picked up by scanForNew().
  fs.writeFileSync(path.join(dir, 'trace', 'run', 'trace-R5.csv'), [HEADER, row('e/v', 'gina@example.com', 'R5', 3_600_000)].join('\n'));
  await server.metrics.scanForNew();
  m = await metrics();
  assert.equal(m.recipeRuns, 5);
  assert.equal(m.people, 5);
  assert.equal(m.hoursSaved, 5.5);

  // A full rescan from disk reproduces the same numbers.
  await server.metrics.rebuild();
  const rebuilt = await metrics();
  assert.deepEqual({ ...rebuilt, updatedAt: 0 }, { ...m, updatedAt: 0 });
});

test('pushes updated metrics to subscribers over SSE', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/metrics/stream`, { signal: ctrl.signal });
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const nextEvent = async () => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += decoder.decode(value, { stream: true });
    }
  };

  const initial = await nextEvent();
  await uploadFiles({ 'trace/run/trace-R9.csv': [HEADER, row('c/y', 'eve@example.com', 'R9', 3_600_000)].join('\n') });
  const updated = await nextEvent();
  assert.equal(updated.recipeRuns, initial.recipeRuns + 1);
  assert.equal(updated.people, initial.people + 1);
  ctrl.abort();
});
