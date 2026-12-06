// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4761 (LIN-4608 P1): the workshop test home is run by every unit-test command and by Playwright.
 *
 * Tests whose subject is private material move to tests/unit/workshop/ and tests/e2e/workshop/
 * (plan-c5bab815 decision 1). A moved test must not silently stop running, so this file holds:
 *   1. every unit-test command (each package.json script that runs the top-level unit glob, the move
 *      probe's default command, the mutation survey's suite glob) names the workshop glob;
 *   2. every test file under tests/unit/workshop/ is matched by a glob in each of those commands
 *      (a `.test.mjs`, or a file in a subfolder, would not be: the glob is not recursive);
 *   3. every spec under tests/e2e/workshop/ lies under Playwright's testDir, with nothing ignoring it.
 * That both folders exist is a workshop fact, held in tests/unit/workshop/workshop-roots.test.js.
 * The pure checks below are also run on planted inputs, so they are seen to fail, not only to pass.
 *
 * Lives at the top level of tests/unit/ and ships: in the public tree the workshop folders are absent,
 * the file lists are empty, and checks 2 and 3 pass vacuously while check 1 still holds the wiring.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import playwrightConfig from '../../playwright.config.js';
import { DEFAULT_TEST_CMD } from '../probes/move-probe.mjs';
import { WORKSHOP_E2E_DIR, WORKSHOP_UNIT_DIR, WORKSHOP_UNIT_GLOB, unitSuiteFiles } from './lib/workshop-roots.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOP_LEVEL_UNIT_GLOB = 'tests/unit/*.test.js';
const RUNNER = 'scripts/run-unit-tests.mjs';

/** The file globs a unit-test command line hands the runner: its path arguments up to the first `&&`. */
export function commandGlobs(command) {
  const words = command.split('&&')[0].trim().split(/\s+/);
  const at = words.indexOf(RUNNER);
  const args = at >= 0 ? words.slice(at + 1) : words;
  return args.filter((w) => !w.startsWith('-'));
}

/** Repo-relative files a glob matches in `root`, as the shell (or `node --test`) would expand it. */
export function expand(glob, root) {
  return globSync(glob, { cwd: root }).map((f) => f.split(sep).join('/'));
}

/** Every `*.test.*` file anywhere under `dir` (recursive), repo-relative. */
export function testFilesUnder(dir, root) {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.test\.[cm]?js$/.test(e.name))
    .map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
}

/** For each command, the workshop files none of its globs match. Empty everywhere means covered. */
export function uncoveredByCommand(commands, files, root) {
  const out = {};
  for (const [name, globs] of Object.entries(commands)) {
    const matched = new Set(globs.flatMap((g) => expand(g, root)));
    const missing = files.filter((f) => !matched.has(f));
    if (missing.length) out[name] = missing;
  }
  return out;
}

/** True when a repo-relative file lies under Playwright's testDir and no testIgnore/testMatch narrows it. */
export function playwrightRuns(config, configDir, file) {
  if (config.testIgnore !== undefined || config.testMatch !== undefined || config.projects !== undefined) return false;
  const rel = relative(resolve(configDir, config.testDir), resolve(configDir, file));
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

/** The unit-test commands, by name, each as its list of globs. */
function unitTestCommands() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const commands = {};
  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (command.includes(RUNNER) || command.includes(TOP_LEVEL_UNIT_GLOB)) commands[`package.json "${name}"`] = commandGlobs(command);
  }
  commands['tests/probes/move-probe.mjs DEFAULT_TEST_CMD'] = commandGlobs(DEFAULT_TEST_CMD);
  // The survey runs its glob on import, so it is read, not imported.
  const survey = readFileSync(join(ROOT, 'scripts/survey-tests-mutate.mjs'), 'utf8');
  const lv = survey.match(/^\s*lv:\s*\{[^}]*glob:\s*'([^']+)'/m);
  assert.ok(lv, 'scripts/survey-tests-mutate.mjs: the lv suite glob was not found; update this reader');
  commands['scripts/survey-tests-mutate.mjs lv'] = lv[1].split(/\s+/);
  return commands;
}

describe('the workshop test home (LIN-4761)', () => {
  const commands = unitTestCommands();

  test('the unit-test commands found include test and test:unit, the probe and the survey', () => {
    const names = Object.keys(commands);
    for (const name of ['package.json "test"', 'package.json "test:unit"', 'tests/probes/move-probe.mjs DEFAULT_TEST_CMD', 'scripts/survey-tests-mutate.mjs lv']) {
      assert.ok(names.includes(name), `${name} was not found among ${names.join(', ')}`);
    }
  });

  test('every unit-test command names the top-level glob and the workshop glob', () => {
    for (const [name, globs] of Object.entries(commands)) {
      assert.ok(globs.includes(TOP_LEVEL_UNIT_GLOB), `${name} does not name ${TOP_LEVEL_UNIT_GLOB}: ${globs.join(' ')}`);
      assert.ok(globs.includes(WORKSHOP_UNIT_GLOB), `${name} does not name ${WORKSHOP_UNIT_GLOB}: ${globs.join(' ')}`);
    }
  });

  test('every test file under tests/unit/workshop/ is matched by a glob in each unit-test command', () => {
    const files = testFilesUnder(WORKSHOP_UNIT_DIR, ROOT);
    assert.deepEqual(uncoveredByCommand(commands, files, ROOT), {}, 'a workshop test no unit-test command runs');
  });

  test('every spec under tests/e2e/workshop/ lies under Playwright\'s testDir, with nothing ignoring it', () => {
    assert.ok(playwrightRuns(playwrightConfig, ROOT, `${WORKSHOP_E2E_DIR}x.spec.js`), 'Playwright would not run a spec in tests/e2e/workshop/');
    const specs = existsSync(join(ROOT, WORKSHOP_E2E_DIR))
      ? readdirSync(join(ROOT, WORKSHOP_E2E_DIR), { recursive: true }).filter((f) => /\.(spec|test)\.[cm]?[jt]s$/.test(f))
      : [];
    for (const spec of specs) assert.ok(playwrightRuns(playwrightConfig, ROOT, join(WORKSHOP_E2E_DIR, spec)), `${spec} lies outside Playwright's run`);
  });
});

describe('the coverage checks fail on what they guard (planted inputs)', () => {
  // A scratch tree under tests/fixtures would be walked by other censuses; the real tree's own files
  // serve as the planted set instead: run-unit-tests.test.js stands in for a workshop file.
  const planted = ['tests/unit/run-unit-tests.test.js'];

  test('a command whose glob was removed is reported, by name, with the file it misses', () => {
    const commands = { full: [TOP_LEVEL_UNIT_GLOB, WORKSHOP_UNIT_GLOB], cut: [WORKSHOP_UNIT_GLOB] };
    assert.deepEqual(uncoveredByCommand(commands, planted, ROOT), { cut: planted });
  });

  test('a file the glob does not reach (another extension, a subfolder) is reported', () => {
    const files = ['tests/unit/lib/import-graph.js', 'tests/unit/run-unit-tests.test.js'];
    assert.deepEqual(uncoveredByCommand({ only: [TOP_LEVEL_UNIT_GLOB] }, files, ROOT), { only: ['tests/unit/lib/import-graph.js'] });
  });

  test('commandGlobs keeps path arguments, drops flags and the Playwright tail', () => {
    assert.deepEqual(
      commandGlobs('node scripts/run-unit-tests.mjs --test-reporter=tap a/*.test.js b.mjs && playwright test'),
      ['a/*.test.js', 'b.mjs'],
    );
  });

  test('a testIgnore, a testMatch, projects, or a file outside testDir means Playwright does not run it', () => {
    const base = { testDir: './tests/e2e' };
    assert.equal(playwrightRuns(base, ROOT, 'tests/e2e/workshop/a.spec.js'), true);
    assert.equal(playwrightRuns(base, ROOT, 'tests/e2e-other/a.spec.js'), false);
    assert.equal(playwrightRuns({ ...base, testIgnore: '**/workshop/**' }, ROOT, 'tests/e2e/workshop/a.spec.js'), false);
    assert.equal(playwrightRuns({ ...base, testMatch: '*.spec.js' }, ROOT, 'tests/e2e/workshop/a.spec.js'), false);
    assert.equal(playwrightRuns({ ...base, projects: [] }, ROOT, 'tests/e2e/workshop/a.spec.js'), false);
  });
});

describe('unitSuiteFiles: what the censuses of the unit suites read (LIN-4761)', () => {
  test('lists the top level and workshop/<file>, so a moved test stays in every census', () => {
    const files = unitSuiteFiles(join(ROOT, 'tests/unit'));
    assert.ok(files.includes('workshop-test-home.test.js'));
    if (existsSync(join(ROOT, WORKSHOP_UNIT_DIR))) assert.ok(files.includes('workshop/workshop-roots.test.js'), files.filter((f) => f.startsWith('workshop/')).join(', '));
    assert.ok(!files.some((f) => f.startsWith('lib/')), 'helpers under tests/unit/lib/ are not suites');
  });

  test('a folder with no workshop/ inside (the public tree) lists its own files and does not throw', () => {
    const files = unitSuiteFiles(join(ROOT, 'tests/unit/lib'));
    assert.ok(files.includes('workshop-roots.js'));
    assert.ok(files.every((f) => !f.includes('/')));
  });
});
