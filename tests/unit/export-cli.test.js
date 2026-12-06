// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4752: the export CLI entry (scripts/export/export.mjs) end to end, as a person runs it from
// inside a checkout: argument parsing, the exit codes (0 staged, 1 refused, 2 bad arguments), the
// `refused [rule] path: why` lines and the stage-left message. Other tests call runExport directly.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWorkshop } from './helpers/export-workshop.js';

const CLI = fileURLToPath(new URL('../../scripts/export/export.mjs', import.meta.url));
const MANIFEST = { in: [{ path: 'lib/', why: 'The product code.' }], out: [{ path: 'scripts/export/', why: 'The export tool itself.' }] };

let shop;
const stages = [];
afterEach(() => {
  shop?.cleanup();
  for (const s of stages.splice(0)) rmSync(s, { recursive: true, force: true });
});

function workshop() {
  shop = makeWorkshop();
  shop.commitManifest(MANIFEST);
  shop.commit({ 'lib/a.js': 'export const a = 1;\n' });
  shop.lockAll();
  return shop;
}

const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: shop.dir, encoding: 'utf8' });
const stageFrom = stdout => {
  const dir = /at (\S+)\s*$/.exec(stdout)?.[1];
  if (dir) stages.push(dir);
  return dir;
};

describe('export CLI', () => {
  test('exit 0 and "staged N files" when the source is clean', () => {
    workshop();
    const res = runCli('--source', 'HEAD');
    const dir = stageFrom(res.stdout);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^staged 5 files from [0-9a-f]{40} at /);
    assert.ok(existsSync(join(dir, 'lib/a.js')));
    // lib/a.js is committed without the licence tag: the stage adds it and says so on stderr (LIN-1651).
    assert.match(res.stderr, /added the SPDX licence line to 1 staged file\(s\).*add-spdx-header\.mjs/);
  });

  test('exit 1 with a "refused [rule] path: why" line and the stage-left message when a check refuses', () => {
    workshop();
    shop.commit({ 'NOTES.md': 'planted: no manifest entry covers it\n' });
    const res = runCli('--source', 'HEAD');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^refused \[unclassified\] NOTES\.md: .+$/m);
    assert.match(res.stderr, /export refused: 1 refusal\(s\)/);
    // Refused before staging, so there is no stage to leave.
    assert.doesNotMatch(res.stderr, /the stage is left at/);
  });

  test('a refusal after staging names the stage it leaves behind', () => {
    workshop();
    shop.commit({ 'lib/b.js': "import './gone.js';\n" });
    shop.lockAll();
    const res = runCli('--source', 'HEAD');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^refused \[import-missing\] lib\/b\.js: /m);
    const left = /the stage is left at (\S+) for inspection/.exec(res.stderr)?.[1];
    assert.ok(left, res.stderr);
    stages.push(left);
    assert.ok(existsSync(join(left, 'lib/b.js')));
  });

  test('--refresh-lock rewrites the lock and says so, exit 0', () => {
    workshop();
    shop.commit({ 'lib/c.js': 'export const c = 1;\n' });
    const res = runCli('--refresh-lock', '--source', 'HEAD');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^wrote .*in\.lock; read and commit the diff/);
    assert.match(shop.lockOnDisk(), /^lib\/c\.js$/m);
  });

  test('exit 2 for a flag with no value, an unknown flag and a flag followed by a flag', () => {
    workshop();
    for (const args of [['--source'], ['--stage'], ['--source', '--refresh-lock'], ['--bogus']]) {
      const res = runCli(...args);
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
      assert.match(res.stderr, /needs a value|unknown argument/);
      assert.equal(res.stdout, '');
    }
  });
});
