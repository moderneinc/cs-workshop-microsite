'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeDashboard } = require('../lib/config');
const { Metrics } = require('../lib/metrics');

const card = (over = {}) => ({ recipe: 'org.example.Upgrade', minHours: 24, mediumHours: 52, maxHours: 80, ...over });

test('normalizeDashboard validates cards and fills defaults', () => {
  const d = normalizeDashboard({ hourlyRate: 78, currency: 'usd', recipeCards: [card(), card({ title: 'Both', recipe: ['a', 'b'], countRepos: 'changed' })] });
  assert.equal(d.currency, 'USD');
  assert.deepEqual(d.recipeCards[0], {
    id: 'card-0', title: 'org.example.Upgrade', recipes: ['org.example.Upgrade'],
    minHours: 24, mediumHours: 52, maxHours: 80, countRepos: 'succeeded',
  });
  assert.deepEqual(d.recipeCards[1].recipes, ['a', 'b']);

  const bad = [
    [{ hourlyRate: -1, recipeCards: [] }, /hourlyRate/],
    [{ currency: 'dollars', recipeCards: [] }, /currency/],
    [{ recipeCards: [card({ recipe: '' })] }, /recipeCards\[0\]\.recipe/],
    [{ recipeCards: [card({ mediumHours: undefined })] }, /mediumHours/],
    [{ recipeCards: [card({ minHours: 90 })] }, /minHours ≤ mediumHours ≤ maxHours/],
    [{ recipeCards: [card({ countRepos: 'all' })] }, /countRepos/],
  ];
  for (const [input, re] of bad) assert.throws(() => normalizeDashboard(input), re);
});

test('recipe cards count unique successful repos and price them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtx-cards-'));
  try {
    const H = 'origin,path,branch,developer,runOutcome,runId,runRecipeId,runRecipeInstanceName,runFilesWithFixResults,runEstimatedEffortTimeSavingsMs';
    const rows = [
      H,
      'github.com,o/a,main,x@e.com,Succeeded,R1,org.example.Upgrade,Upgrade it,3,0',
      'github.com,o/a,dev,x@e.com,Succeeded,R1,org.example.Upgrade,Upgrade it,1,0',   // same repo, other branch
      'github.com,o/b,main,x@e.com,Succeeded,R1,org.example.Upgrade,Upgrade it,0,0',  // ran, no changes
      'github.com,o/c,main,x@e.com,Failed,R1,org.example.Upgrade,Upgrade it,0,0',     // failed: not counted
      'github.com,o/c,main,x@e.com,Skipped,R1,org.example.Upgrade,Upgrade it,0,0',
      'github.com,o/d,main,x@e.com,Succeeded,R2,ORG.EXAMPLE.OTHER,,2,0',              // case-insensitive id
      'github.com,o/a,main,x@e.com,Succeeded,R3,org.example.Unrelated,,5,0',
    ].join('\n');
    const files = path.join(dir, 'trace', 'run');
    fs.mkdirSync(files, { recursive: true });
    fs.writeFileSync(path.join(files, 'trace.csv'), rows);

    const dashboard = normalizeDashboard({
      hourlyRate: 78,
      recipeCards: [
        card({ title: 'By id' }),
        card({ title: 'By display name', recipe: 'upgrade it', countRepos: 'changed' }),
        card({ title: 'Combined', recipe: ['org.example.Upgrade', 'org.example.other'], minHours: 1, mediumHours: 2, maxHours: 3 }),
        card({ title: 'Never run', recipe: 'org.example.Nope' }),
      ],
    });
    const metrics = new Metrics(dir, { dashboard, log: { warn() {}, error() {} } });
    await metrics.rebuild();
    const [byId, byName, combined, never] = metrics.snapshot().recipeCards;

    assert.equal(byId.repos, 2); // o/a (both branches) + o/b
    assert.deepEqual(byId.hours, { min: 48, medium: 104, max: 160 });
    assert.equal(byId.cost, 104 * 78);

    assert.equal(byName.repos, 1); // only o/a made changes
    assert.equal(byName.countRepos, 'changed');

    assert.equal(combined.repos, 3); // o/a, o/b, o/d
    assert.deepEqual(combined.hours, { min: 3, medium: 6, max: 9 });

    assert.equal(never.repos, 0);
    assert.equal(never.cost, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
