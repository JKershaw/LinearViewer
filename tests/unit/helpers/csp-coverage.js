// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3420 — the CSP coverage check shared by the inline-script witnesses (tests/unit/inline-script-policy.test.js and,
 * for the real archive, tests/unit/workshop/inline-script-policy-archive.test.js; split by LIN-4762).
 *
 * A page is covered when every inline executable `<script>` body is hashed into APP_CSP's `script-src` and it has no
 * `on*=` handler attribute (a CSP without `unsafe-inline` silently disables them).
 */
import assert from 'node:assert/strict';
import { APP_CSP } from '../../../lib/security-headers.js';
import { scriptBodyHash } from '../../../lib/components/page.js';

/** Executable inline script bodies (JSON data blocks are never executed). */
export function inlineScriptBodies(html) {
  const bodies = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    if (/\bsrc=/.test(attrs)) continue;
    if (/type="application\/json"/.test(attrs)) continue;
    bodies.push(m[2]);
  }
  return bodies;
}

export function assertCovered(label, html) {
  const src = APP_CSP.split(';').map(d => d.trim()).find(d => d.startsWith('script-src'));
  assert.ok(!src.includes('unsafe-inline'));
  const bodies = inlineScriptBodies(html);
  assert.ok(bodies.length > 0 || !/<script>/.test(html), `${label}: scan found the scripts`);
  for (const body of bodies) {
    assert.ok(src.includes(`'${scriptBodyHash(body)}'`), `${label}: inline script not in script-src: ${body.slice(0, 60)}`);
  }
  const handlers = html.match(/<[a-z][^>]*\son[a-z]+\s*=/gi) || [];
  assert.deepEqual(handlers, [], `${label}: inline event handlers are blocked by the policy`);
}
