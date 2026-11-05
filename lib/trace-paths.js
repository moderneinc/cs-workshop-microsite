'use strict';

/**
 * Is this stored file (path relative to the trace folder) a recipe-run trace?
 * Run traces live under ~/.moderne/cli/trace/run/ (and run/pushed/). Other trace types
 * (build, apply, commit, ...) are kept on disk but don't feed the metrics.
 */
function isRunTrace(relPath) {
  const parts = relPath.split('/');
  const name = parts[parts.length - 1];
  if (name.startsWith('._') || parts.includes('__MACOSX')) return false;
  if (!/\.(csv|zip)$/i.test(name)) return false;
  return parts.slice(0, -1).some((p) => p.toLowerCase() === 'run');
}

/**
 * Map a browser-supplied path onto the trace folder's own structure, whichever folder was
 * dropped: "trace/run/a.csv", "cli/trace/run/a.csv", ".moderne/cli/trace/run/a.csv" and
 * "run/a.csv" all become "run/a.csv". Returns null for an unusable path.
 */
function toTraceRelative(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 1024) return null;
  if (relPath.includes('\0') || /^[\\/]/.test(relPath)) return null;
  const parts = relPath.split(/[\\/]+/).filter((p) => p.length > 0);
  if (parts.length === 0 || /^[a-zA-Z]:$/.test(parts[0])) return null;
  if (parts.some((p) => p === '.' || p === '..')) return null;
  const traceAt = parts.slice(0, -1).indexOf('trace');
  return parts.slice(traceAt + 1).join('/');
}

module.exports = { isRunTrace, toTraceRelative };
