// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageError, areaOf, compileGuide, compileScope, loadAreas, ownChurnByPattern, parseArgs } from './code-shape-lib.mjs';
import { makeRepo } from './test-helpers.mjs';

test('default scope: JavaScript minus node_modules, vendored dirs, minified files and tests', () => {
  const inScope = compileScope();
  for (const p of ['server.js', 'lib/a.mjs', 'src/deep/b.cjs', 'public/app.js']) assert.ok(inScope(p), p);
  for (const p of ['README.md', 'lib/a.ts', 'node_modules/x/index.js', 'public/vendor/x.js', 'public/vendored/x.js', 'public/a.min.js',
    'tests/a.js', 'test/a.js', 'lib/__tests__/a.js', 'lib/a.test.js', 'lib/a.spec.mjs']) assert.ok(!inScope(p), p);
});

test('default scope: pinned replay snapshots and work copies are out (LIN-3881); live experiments and a pinned/ dir elsewhere are not', () => {
  const inScope = compileScope();
  assert.ok(!inScope('experiments/rebuild-rung7/replay/pinned/origin-main/workspace-api.js'));
  assert.ok(!inScope('experiments/rebuild-rung5b/replay/pinned/origin-main/render.js'));
  assert.ok(!inScope('experiments/rebuild-rung7/replay/work/run-52969/old/routes/workspace-api.js'), 'replay work copies are the same frozen replicas');
  assert.ok(inScope('experiments/rebuild-rung7/replay/run.js'), 'the live replay harness stays in scope');
  assert.ok(inScope('experiments/rebuild-rung7/lib/pinned/a.js'), 'only the replay snapshot path is excluded');
  assert.ok(inScope('lib/pinned/a.js'));
});

test('--include replaces only the default include; --exclude replaces only the default exclude', () => {
  const onlyLib = compileScope({ include: '^lib/.*\\.js$' });
  assert.ok(onlyLib('lib/a.js'));
  assert.ok(!onlyLib('routes/a.js'));
  assert.ok(!onlyLib('lib/a.test.js'), 'the default exclude still applies');
  const noExclude = compileScope({ exclude: '^$' });
  assert.ok(noExclude('lib/a.test.js'), 'a new exclude replaces the default one');
  assert.ok(!noExclude('lib/a.ts'), 'the default include still applies');
  const custom = compileScope({ exclude: '^lib/skip/' });
  assert.ok(!custom('lib/skip/a.js'));
  assert.ok(custom('tests/a.js'), 'the default exclude is gone, not stacked');
});

test('loadAreas: the default file is used when present; an explicit missing or malformed path is a usage error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'code-shape-areas-'));
  try {
    assert.ok(loadAreas(undefined).areaMap.areas.length > 0);
    assert.throws(() => loadAreas(join(dir, 'missing.json')), UsageError);
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    assert.throws(() => loadAreas(join(dir, 'bad.json')), UsageError);
    writeFileSync(join(dir, 'shape.json'), '{"areas": "nope"}');
    assert.throws(() => loadAreas(join(dir, 'shape.json')), UsageError);
    writeFileSync(join(dir, 'ok.json'), '{"areas":[{"name":"X","match":["^x/"]}]}');
    assert.equal(loadAreas(join(dir, 'ok.json')).areaMap.areas[0].name, 'X');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('areaOf: first matching area wins; unclaimed files fall back to the top-level directory', () => {
  const guide = compileGuide({ areas: [{ name: 'A', match: ['^lib/a'] }, { name: 'B', match: ['^lib/'] }] });
  assert.equal(areaOf(guide, 'lib/a1.js'), 'A');
  assert.equal(areaOf(guide, 'lib/z.js'), 'B');
  assert.equal(areaOf(guide, 'routes/x.js'), 'routes');
  assert.equal(areaOf(null, 'server.js'), 'server.js');
});

test('parseArgs: values, booleans, positionals; unknown flags and missing values are usage errors', () => {
  const spec = { '--a': 'value', '--b': 'bool' };
  assert.deepEqual(parseArgs(['x', '--a', '1', '--b', 'y'], spec), { positional: ['x', 'y'], flags: { '--a': '1', '--b': true } });
  assert.throws(() => parseArgs(['--c'], spec), UsageError);
  assert.throws(() => parseArgs(['--a'], spec), UsageError);
});

// LIN-3629 review: the CLI test's churn fixture has every commit matching, so it could not tell `-G` or `--since` was missing.
test('ownChurnByPattern: -G keeps only commits whose changed lines match; --since bounds the window; -i is opt-in', () => {
  const repo = makeRepo();
  try {
    repo.commit({ 'lib/a.js': "x === 'open';\n" }, '2026-01-01T00:00:00Z');
    repo.commit({ 'lib/a.js': "x === 'open';\n// Next Steps\n" }, '2026-05-01T00:00:00Z');
    repo.commit({ 'lib/a.js': "x === 'open';\n// Next Steps\nlet y = 1;\n" }, '2026-05-10T00:00:00Z');
    const head = repo.commit({ 'lib/a.js': "x === 'open' || x === 'closed';\n// Next Steps\nlet y = 1;\n" }, '2026-05-20T00:00:00Z');
    const date = '2026-05-20T00:00:00Z';
    const open = "['\"`](open)['\"`]";
    assert.equal(ownChurnByPattern(repo.dir, head, date, 90, ['lib/a.js'], open), 1);
    assert.equal(ownChurnByPattern(repo.dir, head, date, 365, ['lib/a.js'], open), 2);
    assert.equal(ownChurnByPattern(repo.dir, head, date, 90, ['lib/a.js'], 'next[[:space:]]+steps', { ignoreCase: true }), 1);
    assert.equal(ownChurnByPattern(repo.dir, head, date, 90, ['lib/a.js'], 'next[[:space:]]+steps'), 0);
  } finally { repo.cleanup(); }
});

// LIN-4376: one registry path and one first-match lookup for the kit. The spelling is the product's leaf
// (lib/prompts/area-registry-path.js, LIN-4383); the kit and the tests' helper both re-export it.
test('REGISTRY_PATH is the one spelling of the registry path, and DEFAULT_AREAS resolves it', async () => {
  const lib = await import('./code-shape-lib.mjs');
  const leaf = await import('../../lib/prompts/area-registry-path.js');
  assert.equal(lib.REGISTRY_PATH, leaf.REGISTRY_PATH);
  assert.equal(lib.REGISTRY_PATH, 'docs/areas/areas.json');
  assert.ok(lib.DEFAULT_AREAS.endsWith(`/${lib.REGISTRY_PATH}`), lib.DEFAULT_AREAS);
  const helper = await import('../../tests/unit/helpers/area-registry.js');
  assert.equal(helper.REGISTRY_PATH, lib.REGISTRY_PATH);
});

test('claimedBy is null for a file no area claims; areaOf falls back to its top-level directory', async () => {
  const { claimedBy, areaOf, compileGuide } = await import('./code-shape-lib.mjs');
  const guide = compileGuide({ areas: [{ name: 'Lib', match: ['^lib/'] }, { name: 'Also lib', match: ['^lib/x'] }] });
  assert.equal(claimedBy(guide, 'lib/x.js'), 'Lib', 'first match wins');
  assert.equal(claimedBy(guide, 'tests/a.js'), null);
  assert.equal(areaOf(guide, 'tests/a.js'), 'tests');
  assert.equal(areaOf(null, 'docs/a.md'), 'docs');
});
