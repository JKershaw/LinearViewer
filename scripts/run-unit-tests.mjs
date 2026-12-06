#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit-suite wrapper (LIN-3605): runs `node --test` over the file list it is
 * given, capping file concurrency locally so several agent sessions can share
 * one machine. Node's default is availableParallelism() - 1 processes per
 * session, which froze a laptop running three suites at once.
 *
 * The npm scripts keep the shell glob and pass the already-expanded file list
 * here, so the list and its order are exactly what `node --test <glob>` saw.
 *
 * Concurrency, first match wins:
 *   1. UNIT_TEST_CONCURRENCY (non-empty) - a positive integer, used as is;
 *      anything else is refused. Empty counts as unset.
 *   2. CI set (any non-empty value, as in playwright.config.js, so a local
 *      CI=false also counts as CI) - no flag: today's behaviour, CI unchanged.
 *   3. max(1, floor(availableParallelism / 2)).
 *
 * `--test-concurrency` needs Node >= 20.10 and is rejected in NODE_OPTIONS, so
 * it goes on the command line. UNIT_TEST_DRY_RUN=1 prints the argv as JSON
 * instead of spawning (used by tests/unit/run-unit-tests.test.js).
 *
 * Credentials (LIN-2369): the suite is handed OPENROUTER_API_KEY and
 * OPENROUTER_FREE_TIER_KEY set to '' whatever the caller's shell or .env holds,
 * so no test can reach a live model, and the result does not depend on whether
 * a key is around. See unitTestEnv.
 *
 * Credential key (LIN-4661): the suite is handed CREDENTIAL_ENCRYPTION_KEY set
 * to the published test key, whatever the caller holds, so every test runs real
 * encryption under one known key and a developer's own key never seals a
 * fixture. See lib/credential-envelope.js.
 *
 * Deployment mode (LIN-4679): NODE_ENV is declared as development when the
 * caller left it unset, since lib/deployment-mode.js refuses an undeclared mode.
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_KEY_ENV, TEST_CREDENTIAL_KEY } from '../lib/credential-envelope.js';

// Blanked, not deleted: server.js loads .env via dotenv/config, which fills a
// variable that is unset but never one that is set to ''. Empty is "unset" to
// the code too (getPaidEnvKey and the free-tier reader trim() to '').
const OPENROUTER_CREDENTIALS = ['OPENROUTER_API_KEY', 'OPENROUTER_FREE_TIER_KEY'];

export function unitTestEnv(env) {
  const out = { ...env };
  // LIN-4679: lib/deployment-mode.js refuses an undeclared NODE_ENV. Unset was
  // "not production, not test" at every site, which is development; a caller's
  // declared mode is kept.
  if (!out.NODE_ENV) out.NODE_ENV = 'development';
  for (const name of OPENROUTER_CREDENTIALS) out[name] = '';
  out[CREDENTIAL_KEY_ENV] = TEST_CREDENTIAL_KEY;
  return out;
}

export function unitTestConcurrency({ env, cpus }) {
  const override = env.UNIT_TEST_CONCURRENCY;
  if (override !== undefined && override !== '') {
    if (!/^[1-9]\d*$/.test(override)) {
      throw new Error(`UNIT_TEST_CONCURRENCY must be a positive integer, got "${override}"`);
    }
    return Number(override);
  }
  if (env.CI) return undefined;
  return Math.max(1, Math.floor(cpus / 2));
}

export function nodeTestArgs(files, n) {
  if (!files.length) {
    // A bare `node --test` would auto-discover a different set of files.
    throw new Error('run-unit-tests: no test files given');
  }
  return ['--test', ...(n ? [`--test-concurrency=${n}`] : []), ...files];
}

function main() {
  const cpus = availableParallelism();
  let args;
  try {
    const n = unitTestConcurrency({ env: process.env, cpus });
    args = nodeTestArgs(process.argv.slice(2), n);
    if (n) console.error(`[unit] --test-concurrency=${n} (${cpus} CPUs)`);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (process.env.UNIT_TEST_DRY_RUN) {
    console.log(JSON.stringify(args));
    return;
  }
  const child = spawn(process.execPath, args, { stdio: 'inherit', env: unitTestEnv(process.env) });
  child.on('error', (err) => {
    console.error(`[unit] could not start node: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code ?? 1));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
