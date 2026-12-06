// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3420 — the app-wide CSP over the real archive (moved from tests/unit/security-headers.test.js by LIN-4762,
 * LIN-4608 P2).
 *
 * `/archive/:n` sends the verbatim HTML under docs/archive/ as text/html, so APP_CSP applies and every inline script
 * in an edition must be pinned by hash (`archiveScriptHashes`, lib/security-headers.js). The archive is private
 * material the public tree does not ship (plan-c5bab815 decision 1); the middleware itself is tested in
 * tests/unit/security-headers.test.js, and a missing archive in tests/unit/lin-4613-local-sign-in-boot.test.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/workshop/security-headers-archive.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { securityHeaders, APP_CSP, INLINE_SCRIPT_HASHES } from '../../../lib/security-headers.js';
import { scriptBodyHash } from '../../../lib/components/page.js';

function scriptSrc(csp) {
  return csp.split(';').map(d => d.trim()).find(d => d.startsWith('script-src'));
}

async function build() {
  const app = express();
  app.use(securityHeaders());
  // Mirrors server.js: verbatim docs/archive/*.html via sendFile (text/html).
  app.get('/archive/:n(\\d+)', (req, res) => {
    res.sendFile(`${req.params.n}.html`, { root: fileURLToPath(new URL('../../../docs/archive', import.meta.url)) });
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

function assertAppPolicy(res) {
  const csp = res.headers.get('content-security-policy');
  assert.equal(csp, APP_CSP);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const src = scriptSrc(csp);
  assert.ok(!src.includes('unsafe-inline'), 'script-src has no unsafe-inline');
  assert.ok(!/nonce-/.test(csp), 'no nonce');
  for (const hash of INLINE_SCRIPT_HASHES) assert.ok(src.includes(`'${hash}'`), `script-src pins ${hash}`);
}

describe('securityHeaders()', () => {
  test('/archive/:n (sendFile of verbatim HTML) carries the policy, with its inline scripts pinned', async () => {
    const { base, close } = await build();
    try {
      for (const n of [1, 2, 4, 6]) {
        const res = await fetch(`${base}/archive/${n}`);
        assert.equal(res.status, 200);
        assertAppPolicy(res);
        const html = await res.text();
        const src = scriptSrc(res.headers.get('content-security-policy'));
        const bodies = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
        assert.ok(bodies.length > 0, `archive ${n} has an inline script`);
        for (const body of bodies) assert.ok(src.includes(`'${scriptBodyHash(body)}'`), `archive ${n} script pinned`);
      }
    } finally { await close(); }
  });

});
