// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4613 — the npm package ships the archive the workshop holds (split from tests/unit/lin-4613-harbour-bin.test.js by
 * LIN-4762, LIN-4608 P2).
 *
 * The archive is not a runtime file (the server runs without it), so it left the pack smoke's REQUIRED_FILES
 * (scripts/pack-smoke.mjs) and the public tree holds it back. Where the tree has it, package.json `files`
 * (`docs/archive/*.html`) puts every edition in the tarball, so a package built from the workshop still serves
 * `/archive/:n`. That is this test's subject: the real archive, private material (plan-c5bab815 decision 1).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/lin-4613-harbour-bin-archive.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('the npm package (LIN-4613)', () => {
  test('the tarball ships every archive edition the tree holds (npm pack --dry-run)', () => {
    const editions = readdirSync(join(ROOT, 'docs', 'archive')).filter(n => /^\d+\.html$/.test(n)).map(n => `docs/archive/${n}`);
    assert.ok(editions.includes('docs/archive/1.html'), 'the workshop holds archive #1');
    const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, env: { ...process.env, npm_config_loglevel: 'silent' } });
    assert.equal(res.status, 0, res.stderr);
    const files = JSON.parse(res.stdout)[0].files.map(f => f.path);
    assert.deepEqual(editions.filter(e => !files.includes(e)), [], 'every edition is in the tarball');
  });
});
