// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4753: the secret scan on the stage (scripts/export/secrets.mjs). The same scanner and rule as
// CI's secret-scan job (lib/secret-scan.js, allowlist narrowed by LIN-4750), over what ships. The
// secrets are FIXTURE_SECRETS, built at run time, so this file spells none of them.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE_SECRETS } from '../fixtures/secret-scan-fixtures.js';
import { makeWorkshop, refusalKeys } from './helpers/export-workshop.js';

const MANIFEST = {
  in: [{ path: 'lib/', why: 'The product code.' }, { path: 'tests/', why: 'The tests.' }, { path: 'data/', why: 'A tracked data folder.' }],
  out: [{ path: 'scripts/export/', why: 'The export tool itself.' }],
};

let shop;
afterEach(() => shop?.cleanup());

function workshop(files) {
  shop = makeWorkshop();
  shop.commitManifest(MANIFEST);
  shop.commit({ 'lib/a.js': 'export const a = 1;\n', ...files });
  shop.lockAll();
  return shop.run();
}

describe('export: secret scan on the stage', () => {
  test('a secret planted in a fixture JSON refuses, naming the file and never the secret', () => {
    const res = workshop({ 'tests/fixtures/x.json': `{ "token": "${FIXTURE_SECRETS.linearApiKey}" }\n` });
    assert.equal(res.ok, false);
    assert.deepEqual(refusalKeys(res), ['secret tests/fixtures/x.json']);
    const line = String(res.refusals[0]);
    assert.match(line, /^refused \[secret\] tests\/fixtures\/x\.json: .+ at line 1, column \d+ \(.+REDACTED.+\)/);
    assert.ok(!line.includes(FIXTURE_SECRETS.linearApiKey), line);
  });

  test('a secret in a tracked data/ folder refuses: the stage is a work tree, so nothing is skipped by name', () => {
    const res = workshop({ 'data/dump.txt': `key=${FIXTURE_SECRETS.githubPat}\n` });
    assert.deepEqual(refusalKeys(res), ['secret data/dump.txt']);
  });

  test("the one file CI's rule allowlists (tests/fixtures/secret-scan-fixtures.js) passes, as in CI", () => {
    const res = workshop({ 'tests/fixtures/secret-scan-fixtures.js': `export const k = "${FIXTURE_SECRETS.linearApiKey}";\n` });
    assert.equal(res.ok, true, res.refusals.map(String).join('\n'));
  });

  test('a clean stage passes the scan', () => {
    const res = workshop({ 'tests/fixtures/y.json': '{ "token": "not-a-secret" }\n' });
    assert.equal(res.ok, true, res.refusals.map(String).join('\n'));
  });
});
