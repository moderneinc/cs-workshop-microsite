'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { isRunTrace, toTraceRelative } = require('./trace-paths');

class LimitExceededError extends Error {}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** "run/a.csv.zip" + hash -> "run/a.<hash8>.csv.zip": a second file wanting a taken path. */
function withHashSuffix(rel, hash) {
  const dir = path.posix.dirname(rel);
  const name = path.posix.basename(rel);
  const dot = name.indexOf('.', 1);
  const renamed = dot < 0
    ? `${name}.${hash.slice(0, 8)}`
    : `${name.slice(0, dot)}.${hash.slice(0, 8)}${name.slice(dot)}`;
  return dir === '.' ? renamed : `${dir}/${renamed}`;
}

/**
 * All uploads land in one folder laid out like ~/.moderne/cli/trace:
 *   <dir>/trace/run/pushed/trace-....csv
 *   <dir>/trace/build/...
 *
 * - A file whose content is already stored is discarded, wherever it was stored, so
 *   uploading the same folder over and over costs no disk.
 * - Files with the same path but different content (every user has a telemetry.log) are
 *   all kept: later ones get a content hash in their name. Nothing is ever overwritten.
 *
 * The content index is rebuilt by hashing the stored files at startup, so it can't go
 * stale. Run traces and other files are indexed separately: otherwise a CSV first
 * uploaded outside a run/ folder would block the identical file under run/ from counting.
 */
class Storage {
  constructor({ dir, maxFileSizeMb }) {
    this.dir = dir;
    this.traceRoot = path.join(dir, 'trace');
    this.tmpDir = path.join(dir, '.tmp');
    this.maxFileBytes = Math.floor(maxFileSizeMb * 1024 * 1024);
    this.contents = new Set(); // content keys (see #contentKey) already stored
    this.pathsInFlight = new Set(); // paths claimed by files still being renamed into place
  }

  #contentKey(hash, rel) {
    return `${isRunTrace(rel) ? 'run' : 'other'}:${hash}`;
  }

  async init() {
    await fsp.mkdir(this.traceRoot, { recursive: true });
    // Fail fast if the directory isn't writable.
    await fsp.access(this.dir, fs.constants.W_OK);
    // Temp files left by a crash are never complete files.
    await fsp.rm(this.tmpDir, { recursive: true, force: true });
    await fsp.mkdir(this.tmpDir, { recursive: true });

    this.contents = new Set();
    for (const file of await listFiles(this.traceRoot)) {
      const rel = path.relative(this.traceRoot, file).split(path.sep).join('/');
      this.contents.add(this.#contentKey(await hashFile(file), rel));
    }
  }

  /**
   * Stream `readable` into the trace folder. It's written to a temp file and hashed on the
   * way, then either discarded as a duplicate or renamed into place, so a partial upload
   * never looks like a complete file.
   * Returns { path, bytes, duplicate, absPath }; absPath is null for a duplicate.
   */
  async writeFile(relPath, readable) {
    const requested = toTraceRelative(relPath);
    if (!requested) throw httpError(400, 'Invalid file path');

    const tmp = path.join(this.tmpDir, `${crypto.randomBytes(8).toString('hex')}.part`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const max = this.maxFileBytes;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        if (bytes > max) return cb(new LimitExceededError(`File exceeds ${Math.round(max / 1048576)} MB limit`));
        hash.update(chunk);
        cb(null, chunk);
      },
    });

    let key = null;
    let claimed = null;
    try {
      await pipeline(readable, meter, fs.createWriteStream(tmp));
      const digest = hash.digest('hex');

      // No await between this check and the reservations below, so two identical files
      // arriving together can't both be stored and two can't claim one path.
      key = this.#contentKey(digest, requested);
      if (this.contents.has(key)) {
        key = null; // belongs to the file already stored; keep it on any failure below
        await fsp.rm(tmp, { force: true });
        return { path: requested, bytes, duplicate: true, absPath: null };
      }
      this.contents.add(key);

      const taken = this.pathsInFlight.has(requested) || fs.existsSync(path.join(this.traceRoot, requested));
      const rel = taken ? withHashSuffix(requested, digest) : requested;
      claimed = rel;
      this.pathsInFlight.add(rel);
      const target = path.join(this.traceRoot, ...rel.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.rename(tmp, target);
      return { path: rel, bytes, duplicate: false, absPath: target };
    } catch (err) {
      if (key) this.contents.delete(key);
      await fsp.rm(tmp, { force: true });
      if (err instanceof LimitExceededError) err.status = 413;
      // A folder in the path is already stored as a file, or the reverse.
      if (['ENOTDIR', 'EEXIST', 'EISDIR'].includes(err.code)) throw httpError(409, 'File path conflicts with a stored file');
      throw err;
    } finally {
      if (claimed) this.pathsInFlight.delete(claimed);
    }
  }
}

async function listFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

module.exports = { Storage, listFiles, withHashSuffix };
