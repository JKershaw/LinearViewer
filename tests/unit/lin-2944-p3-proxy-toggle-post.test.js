// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2944 P3 (review a6be902a R1 + R2) — the client toggle write and the 429
 * copy fallback, exercised against the SHIPPED `public/common.js` in a vm
 * sandbox.
 *
 *   C2: `setActive()` optimistically flips the body dataset AND POSTs the new
 *       value to the proxy-default route (the mutant that drops the POST is
 *       killed here).
 *   R1: with the toggle on, a 429 from the toggle-path `prompt-proxy` mint makes
 *       `maybeAppend` return the prompt WITHOUT the block (copy/download still
 *       completes) and `takeRateLimitNotice()` reports the skip. Any other mint
 *       failure still throws (surface, don't drop), and the forced path still
 *       throws on 429.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { withHarnessModels } from '../fixtures/harness-models.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const COMMON_SRC = readFileSync(join(__dirname, '../../public/common.js'), 'utf8');

/** Load common.js in a fresh sandbox; `window.api` is left for the test to set. */
function load({ pathname = '/workspace/acme/swipe', proxyActive = 'false' } = {}) {
  const sandbox = {
    window: { location: { origin: 'https://harbour.test', pathname } },
    document: { addEventListener() {}, dispatchEvent() {}, body: { dataset: { proxyFeature: 'true', proxyActive } } },
    console,
    CustomEvent: function CustomEvent() {},
    fetch() { throw new Error('fetch should not be called'); },
  };
  vm.createContext(sandbox);
  vm.runInContext(withHarnessModels(COMMON_SRC), sandbox, { filename: 'common.js' });
  return sandbox;
}

/** A capturing `window.api` that resolves `{}`; returns the captured calls. */
function captureApi(sandbox) {
  const calls = [];
  sandbox.window.api = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    return {};
  };
  return calls;
}

/** A `window.api` that always throws an error carrying the HTTP status. */
function apiThrowing(sandbox, status) {
  sandbox.window.api = async () => {
    const err = new Error(`mint failed ${status}`);
    err.status = status;
    throw err;
  };
}

describe('LIN-2944 P3 — setActive POSTs the preference (C2)', () => {
  test('turning the toggle on flips the dataset and POSTs { proxyDefault: true }', () => {
    const sandbox = load({ proxyActive: 'false' });
    const calls = captureApi(sandbox);
    sandbox.window.ProxyToggle.setActive(true);
    assert.equal(sandbox.window.ProxyToggle.isActive(), true, 'the dataset flips optimistically');
    assert.equal(calls.length, 1, 'C2: a POST is sent');
    assert.equal(calls[0].url, '/workspace/acme/settings/proxy-default');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { proxyDefault: true });
    assert.equal(calls[0].headers['X-Requested-With'], 'XMLHttpRequest');
  });

  test('turning the toggle off POSTs { proxyDefault: false }', () => {
    const sandbox = load({ proxyActive: 'true' });
    const calls = captureApi(sandbox);
    sandbox.window.ProxyToggle.setActive(false);
    assert.equal(sandbox.window.ProxyToggle.isActive(), false);
    assert.deepEqual(calls[0].body, { proxyDefault: false });
  });

  test('a non-workspace path has no route to POST to', () => {
    const sandbox = load({ pathname: '/swipe', proxyActive: 'true' });
    const calls = captureApi(sandbox);
    sandbox.window.ProxyToggle.setActive(false);
    assert.equal(calls.length, 0, 'landing/non-workspace surfaces do not POST');
  });
});

describe('LIN-2944 P3 — the 429 toggle-path append SKIPS, other failures throw (R1)', () => {
  test('a 429 returns the prompt unchanged and records the skip', async () => {
    const sandbox = load({ proxyActive: 'true' });
    apiThrowing(sandbox, 429);
    const out = await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme');
    assert.equal(out, 'PROMPT', 'no block appended, no throw');
    assert.equal(sandbox.window.ProxyToggle.takeRateLimitNotice(), true, 'the skip is reported once');
    assert.equal(sandbox.window.ProxyToggle.takeRateLimitNotice(), false, 'and consumed');
  });

  test("a non-429 failure still throws (surface, don't drop)", async () => {
    const sandbox = load({ proxyActive: 'true' });
    apiThrowing(sandbox, 500);
    await assert.rejects(sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme'), /proxy token could not be created/);
    assert.equal(sandbox.window.ProxyToggle.takeRateLimitNotice(), false, 'no skip recorded on a hard failure');
  });

  test('a forced append still throws on 429 (the autopilot path must not drop)', async () => {
    const sandbox = load({ proxyActive: 'false' });
    apiThrowing(sandbox, 429);
    await assert.rejects(sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { force: true }), /Too many prompt copies/);
  });
});

describe('LIN-4673: the toggle-path mint body carries the copied prompt\'s ticket and kind, and nothing else', () => {
  /** A capturing `window.api` that answers a mint with a token, so maybeAppend completes. */
  function captureMints(sandbox) {
    const calls = [];
    sandbox.window.api = async (url, opts) => {
      calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
      return { token: 'bootstrap-1', providerDisplayName: null };
    };
    return calls;
  }

  test('a bound copy sends ticket and kind with the prompt-proxy body', async () => {
    const sandbox = load({ proxyActive: 'true' });
    const calls = captureMints(sandbox);
    await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { force: false, binding: { ticket: 'LIN-7', kind: 'research' } });
    assert.deepEqual(calls.map(c => c.body), [{ label: 'prompt-proxy', scope: 'readWrite', bootstrap: true, ticket: 'LIN-7', kind: 'research' }]);
  });

  test('no binding keeps the body byte for byte; a binding with no ticket sends nothing extra', async () => {
    const sandbox = load({ proxyActive: 'true' });
    const calls = captureMints(sandbox);
    await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme');
    await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { force: false, binding: { ticket: '', kind: 'plan' } });
    assert.equal(calls.length, 2);
    for (const c of calls) assert.deepEqual(c.body, { label: 'prompt-proxy', scope: 'readWrite', bootstrap: true });
  });

  test('the client never forwards a stamp: only ticket and kind leave the page', async () => {
    const sandbox = load({ proxyActive: 'true' });
    const calls = captureMints(sandbox);
    await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { binding: { ticket: 'LIN-7', kind: null, writes: 'work', writesTarget: 'LIN-1' } });
    assert.deepEqual(calls[0].body, { label: 'prompt-proxy', scope: 'readWrite', bootstrap: true, ticket: 'LIN-7' });
  });

  test('a bound copy\'s block names the ticket its token writes to; an unbound one says nothing new', async () => {
    const sandbox = load({ proxyActive: 'true' });
    captureMints(sandbox);
    const bound = await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { binding: { ticket: 'LIN-7', kind: 'plan' } });
    assert.ok(bound.endsWith(' It writes only to LIN-7, the ticket this prompt is for; the instructions name what it may do there.'), bound.slice(-200));
    const unbound = await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme');
    assert.ok(unbound.endsWith('the dispatch routes return 403 `DISPATCH_GRANT_REQUIRED`.'), unbound.slice(-200));
  });

  test('a forced copy mints the driver copy and ignores the binding (LIN-4674 owns that path)', async () => {
    const sandbox = load({ proxyActive: 'false' });
    const calls = captureMints(sandbox);
    await sandbox.window.ProxyToggle.maybeAppend('PROMPT', 'acme', { force: true, binding: { ticket: 'LIN-7', kind: 'plan' } });
    assert.deepEqual(calls[0].body, { purpose: 'driver' });
  });
});
