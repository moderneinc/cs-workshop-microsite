'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  server: { host: '0.0.0.0', port: 3000 },
  storage: { dir: './data', maxFileSizeMb: 200 },
  metrics: { rescanIntervalSec: 60 },
  dashboard: { hourlyRate: 0, currency: 'USD', recipeCards: [] },
  branding: {
    company: 'Moderne',
    siteTitle: 'Workshop Telemetry',
    tagline: '',
    logoUrl: '',
    primary: '#0146b5',
    accent: '#9d5ae8',
    success: '#26aa88',
  },
};

function merge(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  }
  return out;
}

/**
 * Load configuration.
 *
 * Precedence (highest first):
 *   1. Environment variables: PORT, HOST, STORAGE_DIR
 *   2. The JSON file at $CONFIG_FILE (or ./config.json next to server.js)
 *   3. Built-in defaults
 *
 * A relative storage.dir is resolved against the config file's directory, so the
 * location doesn't depend on the working directory the server is launched from.
 */
function loadConfig(env = process.env) {
  const configFile = path.resolve(env.CONFIG_FILE || path.join(__dirname, '..', 'config.json'));
  let fileConfig = {};
  if (fs.existsSync(configFile)) {
    fileConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } else if (env.CONFIG_FILE) {
    throw new Error(`CONFIG_FILE not found: ${configFile}`);
  }

  const config = merge(DEFAULTS, fileConfig);
  if (env.PORT) config.server.port = Number(env.PORT);
  if (env.HOST) config.server.host = env.HOST;

  const rawDir = env.STORAGE_DIR || config.storage.dir;
  const expanded = rawDir.replace(/^~(?=$|[\\/])/, require('node:os').homedir());
  config.storage.dir = path.resolve(env.STORAGE_DIR ? process.cwd() : path.dirname(configFile), expanded);
  config.dashboard = normalizeDashboard(config.dashboard);
  config.configFile = configFile;
  return config;
}

const COUNT_MODES = ['succeeded', 'changed'];

/**
 * Validate and normalize the `dashboard` section. Throws a descriptive error on bad
 * input so a typo in config.json fails at startup instead of showing wrong numbers.
 *
 *   "dashboard": {
 *     "hourlyRate": 78,                 // blended developer cost per hour
 *     "currency": "USD",                // ISO 4217 code, used for formatting
 *     "recipeCards": [{
 *       "title": "Java upgrades",       // optional; defaults to the recipe
 *       "recipe": "org.openrewrite.java.migrate.UpgradeToJava25",  // id or display name, or an array
 *       "minHours": 24, "mediumHours": 52, "maxHours": 80,       // manual effort per repository
 *       "countRepos": "succeeded"       // or "changed": only repos where the recipe made changes
 *     }]
 *   }
 */
function normalizeDashboard(dashboard) {
  const fail = (msg) => { throw new Error(`Invalid config: dashboard.${msg}`); };
  const hourlyRate = Number(dashboard.hourlyRate ?? 0);
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0) fail('hourlyRate must be a number ≥ 0');
  const currency = String(dashboard.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) fail('currency must be a 3-letter ISO code such as "USD"');
  if (!Array.isArray(dashboard.recipeCards)) fail('recipeCards must be an array');

  const recipeCards = dashboard.recipeCards.map((card, i) => {
    const at = `recipeCards[${i}]`;
    if (!card || typeof card !== 'object') fail(`${at} must be an object`);
    const recipes = (Array.isArray(card.recipe) ? card.recipe : [card.recipe])
      .map((r) => (typeof r === 'string' ? r.trim() : ''));
    if (recipes.length === 0 || recipes.some((r) => !r)) fail(`${at}.recipe must be a recipe id/name or a list of them`);
    const hours = {};
    for (const k of ['minHours', 'mediumHours', 'maxHours']) {
      const v = Number(card[k]);
      if (card[k] === undefined || card[k] === '' || !Number.isFinite(v) || v < 0) fail(`${at}.${k} must be a number ≥ 0`);
      hours[k] = v;
    }
    if (!(hours.minHours <= hours.mediumHours && hours.mediumHours <= hours.maxHours)) {
      fail(`${at} needs minHours ≤ mediumHours ≤ maxHours (got ${hours.minHours} / ${hours.mediumHours} / ${hours.maxHours})`);
    }
    const countRepos = card.countRepos ?? 'succeeded';
    if (!COUNT_MODES.includes(countRepos)) fail(`${at}.countRepos must be one of ${COUNT_MODES.join(', ')}`);
    return {
      id: `card-${i}`,
      title: String(card.title || recipes[0]),
      recipes,
      ...hours,
      countRepos,
    };
  });

  return { hourlyRate, currency, recipeCards };
}

module.exports = { loadConfig, normalizeDashboard, DEFAULTS };
