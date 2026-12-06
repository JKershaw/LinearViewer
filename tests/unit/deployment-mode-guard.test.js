// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4679 (folding in LIN-4583): the guard that keeps every production-only
 * check on the one deployment signal, `lib/deployment-mode.js`.
 *
 * The class grew by one site per ticket (secure cookie, HSTS, the PAT refusal,
 * the credential key …), each reading `NODE_ENV` itself and each switching off
 * silently when it was unset or misspelled. This test scans every source file
 * under `lib/`, `routes/`, `scripts/`, `bin/` and `server.js` (walked from disk, not
 * `git ls-files`, so an untracked new file is seen too) for code reads of
 * `NODE_ENV` (tests/unit/helpers/node-env-reads.js) and fails when:
 *   - a file not in CENSUS reads it (use isProduction / isTestMode /
 *     testRoutesEnabled from lib/deployment-mode.js instead);
 *   - a file's count of reads goes up OR down (a down means a shortcut moved
 *     onto the module: lower its row, or delete it at zero);
 *   - a census read compares to 'production' or 'development': those are
 *     production-only checks, and they belong on isProduction.
 *
 * The census is the test-mode shortcuts decision-4b54aa39 left on direct
 * reads (rate-limiter skips, the `test-workspace` urlKey, the mock AI, the
 * startup-warning skips). They are reachable in a hosted deployment only if it
 * booted in test mode, which lib/deployment-mode.js refuses on a hosted
 * process. Moving them onto isTestMode(env) and emptying this list is the
 * Survey finding to `project` on LIN-4679.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/deployment-mode-guard.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { findNodeEnvReads } from './helpers/node-env-reads.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The one module that reads NODE_ENV for a production-only answer. */
const SIGNAL = 'lib/deployment-mode.js';

/** file → number of test-mode shortcut reads it may keep, with why. */
const CENSUS = {
  // OAuth/OpenRouter startup warnings and the token-refresh timer skip under test; four test-workspace urlKey shortcuts.
  'server.js': 7,
  // The Jira OAuth test base is honoured only under test.
  'lib/providers/jira/oauth.js': 1,
  // No paragraph hook under test.
  'lib/run-paragraph-hook.js': 1,
  // Mock AI for the test token and local workspaces.
  'lib/should-mock-ai.js': 2,
  // test-workspace title shortcut.
  'lib/workspace-title-resolver.js': 1,
  // Startup OAuth-var warnings skipped under test.
  'routes/auth.js': 1,
  // Mock summaries under test.
  'routes/dashboard-summaries.js': 1,
  // Rate-limiter skips.
  'routes/dispatch.js': 4,
  'routes/proxy-flight-companion.js': 2,
  // Three limiter skips and the test local urlKey.
  'routes/proxy.js': 4,
  'routes/task-mode.js': 1,
  // test local workspace shortcut.
  'routes/workspace-api-audit.js': 1,
  'routes/workspace-api-feedback.js': 1,
  // The unit runner declares development when the caller left NODE_ENV unset (a harness, not a check).
  'scripts/run-unit-tests.mjs': 1,
  // LIN-4613: the harbour command replaces an inherited mode with development; it only asks whether one was given,
  // and judges it through isProduction (a launcher like the unit runner, not a check).
  'bin/harbour.js': 1
};

function walk(dir, out = []) {
  for (const entry of readdirSync(join(ROOT, dir))) {
    if (entry === 'node_modules') continue;
    const path = `${dir}/${entry}`;
    if (statSync(join(ROOT, path)).isDirectory()) walk(path, out);
    else if (/\.m?js$/.test(entry) && !/\.test\.m?js$/.test(entry)) out.push(path);
  }
  return out;
}

function scannedFiles() {
  return ['server.js', ...walk('lib'), ...walk('routes'), ...walk('scripts'), ...walk('bin')];
}

function readsByFile() {
  const found = new Map();
  for (const file of scannedFiles()) {
    if (file === SIGNAL) continue;
    const reads = findNodeEnvReads(readFileSync(join(ROOT, file), 'utf8'));
    if (reads.length) found.set(file, reads);
  }
  return found;
}

const COMPARES_TO_DEPLOYMENT = /(===|!==|==|!=)\s*['"`](production|development)['"`]|['"`](production|development)['"`]\s*(===|!==|==|!=)/;

describe('deployment-mode guard (LIN-4679)', () => {
  const found = readsByFile();

  test('the scan is not vacuous: it sees the signal module and the known census reads', () => {
    const files = scannedFiles();
    assert.ok(files.includes(SIGNAL));
    assert.ok(files.includes('server.js'));
    assert.ok(files.some((f) => f.startsWith('scripts/')), 'scripts/ is scanned');
    assert.ok(files.includes('bin/harbour.js'), 'bin/ is scanned (LIN-4613)');
    assert.strictEqual(findNodeEnvReads(readFileSync(join(ROOT, SIGNAL), 'utf8')).length, 1, 'the module reads it exactly once');
    assert.ok(found.size > 0, 'the census reads are found');
  });

  test('no file outside lib/deployment-mode.js reads NODE_ENV except the census, at its counted reads', () => {
    const actual = Object.fromEntries([...found].map(([file, reads]) => [file, reads.length]));
    const detail = [...found].flatMap(([file, reads]) => reads.map((r) => `${file}:${r.line} ${r.text}`)).join('\n');
    assert.deepStrictEqual(actual, CENSUS,
      'A production-only check reads lib/deployment-mode.js (isProduction / isTestMode / testRoutesEnabled), never NODE_ENV. ' +
      'If a test-mode shortcut moved onto the module, lower its CENSUS row. Reads found:\n' + detail);
  });

  test('no census read compares to production or development (those are isProduction checks)', () => {
    const offenders = [...found].flatMap(([file, reads]) =>
      reads.filter((r) => COMPARES_TO_DEPLOYMENT.test(r.text)).map((r) => `${file}:${r.line} ${r.text}`));
    assert.deepStrictEqual(offenders, []);
  });

  test('the production-only sites read the module (the eight files of the ticket)', () => {
    const sites = {
      'server.js': ['resolveDeploymentMode(process.env)', 'isProduction(process.env)', 'testRoutesEnabled(process.env)'],
      'lib/session-options.js': ['isProduction(env)'],
      'lib/credential-envelope.js': ['isProduction(env)', 'isTestMode(process.env)'],
      'lib/pat-session.js': ['isProduction(env)'],
      'lib/response-headers.js': ['isProduction(env)'],
      'lib/user-preferences.js': ['isProduction(process.env)'],
      'lib/email-transport.js': ['isProduction(env)'],
      'lib/email-availability.js': ['isProduction(env)', 'isTestMode(env)']
    };
    for (const [file, calls] of Object.entries(sites)) {
      const src = readFileSync(join(ROOT, file), 'utf8');
      assert.match(src, /from '\.\/(lib\/)?deployment-mode\.js'/, `${file} imports lib/deployment-mode.js`);
      for (const call of calls) assert.ok(src.includes(call), `${file} calls ${call}`);
    }
  });
});

describe('the NODE_ENV read finder (so the guard cannot pass vacuously)', () => {
  const reads = (src) => findNodeEnvReads(src).map((r) => r.form);

  test('flags every read form', () => {
    assert.deepStrictEqual(reads("if (process.env.NODE_ENV === 'production') {}"), ['property']);
    assert.deepStrictEqual(reads("const p = env.NODE_ENV === 'production';"), ['property']);
    assert.deepStrictEqual(reads("const p = env?.NODE_ENV;"), ['property']);
    assert.deepStrictEqual(reads("const p = process.env['NODE_ENV'];"), ['string']);
    assert.deepStrictEqual(reads('const p = process.env["NODE_ENV"];'), ['string']);
    assert.deepStrictEqual(reads("const p = read(env, 'NODE_ENV');"), ['string']);
    assert.deepStrictEqual(reads('const { NODE_ENV } = process.env;'), ['destructure']);
    assert.deepStrictEqual(reads('const { PORT, NODE_ENV: mode } = env;'), ['destructure']);
    assert.deepStrictEqual(reads('const { ...rest, NODE_ENV = "x" } = env;'), ['destructure']);
    assert.deepStrictEqual(reads('const t = `mode ${process.env.NODE_ENV}`;'), ['property']);
    assert.deepStrictEqual(reads('const t = `a ${`b ${env.NODE_ENV}`}`;'), ['property']);
  });

  test('ignores comments, message text and writes', () => {
    assert.deepStrictEqual(reads('// process.env.NODE_ENV === "production"'), []);
    assert.deepStrictEqual(reads('/* env.NODE_ENV */ const a = 1;'), []);
    assert.deepStrictEqual(reads("throw new Error('refused when NODE_ENV=production: env.NODE_ENV');"), []);
    assert.deepStrictEqual(reads('const t = `NODE_ENV is ${mode}`;'), []);
    assert.deepStrictEqual(reads("spawn(x, { env: { ...process.env, NODE_ENV: 'test' } });"), []);
    assert.deepStrictEqual(reads("process.env.NODE_ENV = 'test';"), []);
    assert.deepStrictEqual(reads("process.env['NODE_ENV'] = 'test';"), []);
    assert.deepStrictEqual(reads('delete process.env.NODE_ENV;'), []);
    assert.deepStrictEqual(reads('function f({ skip = () => true } = {}) {}'), []);
  });

  test('a default value that reads NODE_ENV counts once, as a property read', () => {
    assert.deepStrictEqual(reads("function f({ skip = () => process.env.NODE_ENV === 'test' } = {}) {}"), ['property']);
  });

  test('a comparison to production in a census-style line is caught by the census rule', () => {
    const [r] = findNodeEnvReads("if (process.env.NODE_ENV === 'production') {}");
    assert.match(r.text, COMPARES_TO_DEPLOYMENT);
    const [t] = findNodeEnvReads("if ('development' !== env.NODE_ENV) {}");
    assert.match(t.text, COMPARES_TO_DEPLOYMENT);
    const [ok] = findNodeEnvReads("if (process.env.NODE_ENV === 'test') {}");
    assert.doesNotMatch(ok.text, COMPARES_TO_DEPLOYMENT);
  });
});
