// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (plan-78a85f6d): the per-address limiter keys on the visitor, not on
 * Railway's edge hop.
 *
 * Railway sends `X-Forwarded-For: <client>, <edge hop>`, with a new edge hop
 * on almost every request. Under `trust proxy` 1 `req.ip` was the edge hop, so
 * twelve live creates from one address all answered 302 (RateLimit-Remaining
 * 4,4,4,4,3,4,...). `PROXY_HOPS` (lib/client-address.js) is the count
 * `server.js` and these tests share.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-trust-proxy-hops.test.js
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import { startWorkspaceNewHarness, fromAddress, HARNESS_SESSION_SECRET } from '../fixtures/workspace-new-harness.js';
import { PROXY_HOPS, viaRailway } from '../fixtures/railway-edge.js';
import { createClientAddressCheck } from '../../lib/client-address.js';
import { mintFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../../lib/form-nonce.js';

const SECRET = HARNESS_SESSION_SECRET;

async function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

describe('POST /workspace/new behind Railway: one client, a new edge hop every request', () => {
  let harness;
  afterEach(async () => { await harness?.close(); harness = null; });

  test('five creates count down 4,3,2,1,0, the sixth is 429, another client still creates', async () => {
    const clock = { ms: Date.now() };
    harness = await startWorkspaceNewHarness({
      routeOptions: { nonceSecret: SECRET, now: () => clock.ms },
      limiterOptions: { skip: () => false },
    });
    const create = (address) => {
      const nonce = mintFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, { secret: SECRET, now: clock.ms - 5000 });
      // fromAddress puts each request behind a fresh edge hop (tests/fixtures/railway-edge.js).
      return harness.browser().post('/workspace/new', { name: 'Hops', nonce }, { headers: fromAddress(address) });
    };
    const seen = [];
    await quietly(async () => {
      for (let i = 0; i < 6; i++) {
        const res = await create('198.51.100.20');
        seen.push([res.status, res.headers['ratelimit-remaining']]);
      }
    });
    assert.deepEqual(seen, [[302, '4'], [302, '3'], [302, '2'], [302, '1'], [302, '0'], [429, '0']]);
    assert.equal((await harness.counts()).registry, 5);

    const other = await quietly(() => create('198.51.100.21'));
    assert.equal(other.status, 302, 'the edge hops are not the key: another client has its own budget');
  });
});

describe('PROXY_HOPS reads the client from Railway\'s header', () => {
  async function ipOf(xff) {
    const app = express();
    app.set('trust proxy', PROXY_HOPS);
    app.get('/ip', (req, res) => res.send(req.ip));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      return await (await fetch(`http://127.0.0.1:${server.address().port}/ip`, { headers: { 'X-Forwarded-For': xff } })).text();
    } finally { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
  }

  test('`<client>, <edge hop>` gives the client, whatever the edge hop', async () => {
    assert.equal(await ipOf(viaRailway('198.51.100.30')), '198.51.100.30');
    assert.equal(await ipOf(viaRailway('198.51.100.30')), '198.51.100.30');
  });

  test('an entry left of the client (one Railway would have dropped) is not trusted', async () => {
    assert.equal(await ipOf('1.2.3.4, 198.51.100.30, 152.233.12.9'), '198.51.100.30');
  });

  test('server.js sets trust proxy to PROXY_HOPS and mounts the check, with no literal hop count', () => {
    const source = readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
    assert.match(source, /app\.set\('trust proxy', PROXY_HOPS\)\n\s*app\.use\(createClientAddressCheck\(\)\)/);
    assert.doesNotMatch(source, /'trust proxy', \d/);
  });
});

describe('createClientAddressCheck: once per process, match or mismatch, never the address', () => {
  function run(check, req) {
    let nexted = false;
    check({ ip: req.ip, get: (name) => req.headers[name.toLowerCase()] }, {}, () => { nexted = true; });
    assert.ok(nexted, 'always passes the request on');
  }
  function logger() {
    const lines = { warn: [], error: [] };
    return { lines, logger: { warn: (m) => lines.warn.push(m), error: (m) => lines.error.push(m) } };
  }

  test('waits for a request with X-Real-IP, logs a match once', () => {
    const { lines, logger: l } = logger();
    const check = createClientAddressCheck({ logger: l });
    run(check, { ip: '10.0.0.1', headers: {} });
    assert.deepEqual(lines, { warn: [], error: [] }, 'a request without X-Real-IP (the deploy probe) decides nothing');
    run(check, { ip: '198.51.100.40', headers: { 'x-real-ip': '198.51.100.40' } });
    run(check, { ip: '152.233.12.1', headers: { 'x-real-ip': '198.51.100.40' } });
    assert.deepEqual(lines, { warn: ['[client-address] req.ip matches the edge (X-Real-IP)'], error: [] });
  });

  test('a mismatch (the edge hop, as under trust proxy 1) logs an error naming no address', () => {
    const { lines, logger: l } = logger();
    run(createClientAddressCheck({ logger: l }), { ip: '152.233.12.7', headers: { 'x-real-ip': '198.51.100.41' } });
    assert.equal(lines.warn.length, 0);
    assert.equal(lines.error.length, 1);
    assert.match(lines.error[0], /DIFFERS/);
    assert.ok(!/198\.51|152\.233/.test(lines.error[0]), 'never the address');
  });
});
