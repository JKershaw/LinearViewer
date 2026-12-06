// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4751 (LIN-4607 P2): the owner backfill no longer runs at boot.
 *
 * The one-shot owner backfill (LIN-3142) holds a person's account and Linear user ids as source constants, so it
 * cannot ship in a release. John chose (decision-5341c1f7) to stop it at boot and keep it workshop-only, run by hand
 * for account-erasure recovery. Its production boot run had nothing left to do (targets=0 assigned=0).
 *
 * This boots the real `server.js` on a fresh data directory and reads everything it prints up to the listen line:
 * with the boot step in place it always printed one `[owner-backfill]` summary line (a fresh database reads
 * `skipped=...`), so no such line means the step is gone. The census row in
 * tests/unit/lin-4529-retirement-census.test.js keeps the import from coming back.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4751-no-owner-backfill-at-boot.test.js
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { freePort, waitFor } from './helpers/server-boot.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('booting server.js (LIN-4751)', () => {
  let dataDir;

  before(() => { dataDir = mkdtempSync(join(tmpdir(), 'lin-4751-boot-')); });
  after(() => rmSync(dataDir, { recursive: true, force: true }));

  test('boot prints no [owner-backfill] line: the backfill is not a boot step', async () => {
    const port = await freePort();
    const env = {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: join(dataDir, 'no-such.env'),
      NODE_ENV: 'test',
      SESSION_SECRET: 'a-real-random-secret-value-for-lin-4751',
      CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      LINEAR_ACCESS_TOKEN: '',
      OPENROUTER_API_KEY: '',
      OPENROUTER_FREE_TIER_KEY: '',
      HARBOUR_DATA_DIR: join(dataDir, 'db'),
      PORT: String(port),
    };
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    try {
      await waitFor(() => out.includes('Harbour running at') || child.exitCode !== null, 60000, () => `no listen line\n${out}`);
      assert.equal(child.exitCode, null, `server.js exited before listening:\n${out}`);
      // The boot step ran before listen, so by the listen line its summary would already be printed.
      const lines = out.split('\n').filter((line) => line.includes('[owner-backfill]'));
      assert.deepStrictEqual(lines, [], `boot still runs the owner backfill:\n${lines.join('\n')}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit'); }
    }
  });
});
