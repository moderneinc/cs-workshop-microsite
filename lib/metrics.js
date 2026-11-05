'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseCsv } = require('./csv');
const { readZip } = require('./zip');
const { listFiles } = require('./storage');
const { isRunTrace } = require('./trace-paths');

const MS_PER_HOUR = 3_600_000;
const UNKNOWN_DEVELOPER = 'unknown developer';

function emptyState() {
  return {
    rowKeys: new Set(),     // runId|origin|path|branch, de-dupes repeat uploads of the same trace
    runIds: new Set(),
    developers: new Set(),  // normalized `developer` values, or UNKNOWN_DEVELOPER when blank
    savedMs: 0,
    files: new Set(),       // absolute paths already ingested
    // lower-cased recipe id/name -> repos ("origin|path") it ran on, for configured cards
    recipeRepos: new Map(),
  };
}

/**
 * Aggregates dashboard metrics from every run trace in the storage's trace folder.
 * - recipes run   = distinct runId values
 * - hours saved   = sum of runEstimatedEffortTimeSavingsMs (each run+repo counted once)
 * - people        = distinct `developer` values. All rows with a blank developer count
 *                   together as one person, "Unknown Developer".
 *
 * - recipe cards  = for each configured card, unique repositories (origin + path, any
 *                   branch) where a matching recipe run Succeeded (or, with
 *                   countRepos: "changed", Succeeded *and* changed at least one file),
 *                   multiplied by the configured manual hours per repository.
 *
 * All mutations go through a single promise queue so incremental ingests and full
 * rescans never interleave.
 */
class Metrics extends EventEmitter {
  constructor(storageDir, { log = console, dashboard = { hourlyRate: 0, currency: 'USD', recipeCards: [] } } = {}) {
    super();
    this.traceRoot = path.join(storageDir, 'trace');
    this.dashboard = dashboard;
    // Only recipes referenced by a card are tracked; matching is case-insensitive.
    this.trackedRecipes = new Set(dashboard.recipeCards.flatMap((c) => c.recipes.map((r) => r.toLowerCase())));
    this.log = log;
    this.state = emptyState();
    this.queue = Promise.resolve();
    this.updatedAt = new Date().toISOString();
  }

  enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch((err) => this.log.error('[metrics]', err));
    return run;
  }

  snapshot() {
    const s = this.state;
    return {
      hoursSaved: s.savedMs / MS_PER_HOUR,
      recipeRuns: s.runIds.size,
      people: s.developers.size,
      hourlyRate: this.dashboard.hourlyRate,
      currency: this.dashboard.currency,
      recipeCards: this.dashboard.recipeCards.map((card) => this.#cardSnapshot(card)),
      updatedAt: this.updatedAt,
    };
  }

  #cardSnapshot(card) {
    const repos = new Set();
    for (const recipe of card.recipes) {
      const entry = this.state.recipeRepos.get(recipe.toLowerCase());
      if (entry) for (const repo of entry[card.countRepos]) repos.add(repo);
    }
    const n = repos.size;
    const medium = n * card.mediumHours;
    return {
      id: card.id,
      title: card.title,
      recipes: card.recipes,
      countRepos: card.countRepos,
      repos: n,
      perRepo: { min: card.minHours, medium: card.mediumHours, max: card.maxHours },
      hours: { min: n * card.minHours, medium, max: n * card.maxHours },
      cost: medium * this.dashboard.hourlyRate,
    };
  }

  /** Ingest one newly stored file. Safe to call for any file; non-run traces are ignored. */
  ingestFile(absPath) {
    return this.enqueue(async () => {
      if (await this.#ingestInto(this.state, absPath)) this.#changed();
    });
  }

  /** Rebuild every metric from scratch by scanning the storage folder (used at startup). */
  rebuild() {
    return this.enqueue(async () => {
      const next = emptyState();
      await this.#scan(next);
      const counts = ({ updatedAt, ...rest }) => JSON.stringify(rest);
      const before = counts(this.snapshot());
      this.state = next;
      if (counts(this.snapshot()) !== before) this.#changed();
    });
  }

  /**
   * Pick up run traces that reached the storage folder without going through the upload
   * API (copied in by hand, restored from backup, written by another instance). Only
   * files not seen before are read, so this stays cheap however much data there is.
   */
  scanForNew() {
    return this.enqueue(async () => {
      if (await this.#scan(this.state)) this.#changed();
    });
  }

  async #scan(state) {
    let changed = false;
    for (const file of await listFiles(this.traceRoot)) {
      if (state.files.has(file)) continue;
      if (await this.#ingestInto(state, file)) changed = true;
    }
    return changed;
  }

  #changed() {
    this.updatedAt = new Date().toISOString();
    this.emit('change', this.snapshot());
  }

  /** Returns true if the file contributed to `state`. */
  async #ingestInto(state, absPath) {
    const rel = path.relative(this.traceRoot, absPath).split(path.sep).join('/');
    if (rel.startsWith('..') || !isRunTrace(rel) || state.files.has(absPath)) return false;
    state.files.add(absPath);

    let texts;
    try {
      const buf = await fsp.readFile(absPath);
      texts = /\.zip$/i.test(rel)
        ? readZip(buf)
            .filter((e) => /\.csv$/i.test(e.name) && !e.name.split('/').some((p) => p === '__MACOSX' || p.startsWith('._')))
            .map((e) => e.data.toString('utf8'))
        : [buf.toString('utf8')];
    } catch (err) {
      this.log.warn(`[metrics] skipping ${rel}: ${err.message}`);
      return false;
    }

    let contributed = false;
    for (const text of texts) {
      const rows = parseCsv(text);
      if (rows.length < 2) continue;
      const header = rows[0];
      const col = (name) => header.indexOf(name);
      const iRun = col('runId');
      if (iRun < 0) continue;
      const iOrigin = col('origin'), iPath = col('path'), iBranch = col('branch');
      const iDev = col('developer'), iSaved = col('runEstimatedEffortTimeSavingsMs');
      const iRecipe = col('runRecipeId'), iRecipeName = col('runRecipeInstanceName');
      const iOutcome = col('runOutcome'), iFixed = col('runFilesWithFixResults');

      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        const runId = row[iRun];
        if (!runId) continue;

        // People and recipe repos are sets, tracked before de-duping, so the result
        // doesn't depend on which copy of a duplicated row is read first.
        const dev = (iDev >= 0 ? String(row[iDev] || '').trim().toLowerCase() : '') || UNKNOWN_DEVELOPER;
        if (!state.developers.has(dev)) {
          state.developers.add(dev);
          contributed = true;
        }

        if (this.trackedRecipes.size > 0) {
          // Older traces have no runOutcome column; treat those rows as succeeded.
          const succeeded = iOutcome < 0 || row[iOutcome] === 'Succeeded';
          if (succeeded) {
            const changed = iFixed >= 0 && Number(row[iFixed]) > 0;
            const repo = `${row[iOrigin] ?? ''}|${row[iPath] ?? ''}`;
            for (const name of new Set([row[iRecipe], row[iRecipeName]])) {
              const recipe = String(name || '').trim().toLowerCase();
              if (!recipe || !this.trackedRecipes.has(recipe)) continue;
              let entry = state.recipeRepos.get(recipe);
              if (!entry) state.recipeRepos.set(recipe, (entry = { succeeded: new Set(), changed: new Set() }));
              if (!entry.succeeded.has(repo)) { entry.succeeded.add(repo); contributed = true; }
              if (changed && !entry.changed.has(repo)) { entry.changed.add(repo); contributed = true; }
            }
          }
        }

        const key = `${runId}|${row[iOrigin] ?? ''}|${row[iPath] ?? ''}|${row[iBranch] ?? ''}`;
        if (state.rowKeys.has(key)) continue;
        state.rowKeys.add(key);
        contributed = true;

        state.runIds.add(runId);
        const saved = iSaved >= 0 ? Number(row[iSaved]) : 0;
        if (Number.isFinite(saved) && saved > 0) state.savedMs += saved;
      }
    }
    return contributed;
  }
}

module.exports = { Metrics, isRunTrace };
