// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1980 — pins that all 10 `resolveWorkspaceAccess`-consuming surfaces in
 * routes/proxy.js stamp `req.resolvedCredentialFingerprint` before any other
 * logic (including the `!token`/`!accessToken` early return), so a future
 * 11th call site — or an edit to one of the existing ten — can't silently
 * reintroduce the "markSuspect can't fire from this route" gap the plan's
 * F1/round-2 review findings identified.
 *
 * Deliberately a NEW file rather than folded into
 * workspace-accesstoken-linear-egress-census.test.js: that census pins a
 * DIFFERENT class (LIN-1899's Linear-bound egress mechanisms) that happens to
 * share the same `resolveWorkspaceAccess(` regex target for its site COUNT.
 * This file pins what happens AT each of those sites, which is LIN-1980's
 * concern, not LIN-1899's. tests/unit/workspace-accesstoken-linear-egress-census.test.js:195-205
 * remains the count-of-10 pin; this file is the per-site stamping pin the
 * plan's own review asked for ("a single shared test asserting all 10 sites
 * stamp req.resolvedCredentialFingerprint before returning").
 *
 * Source-text census, in the same spirit and with the same honesty caveat as
 * the LIN-1899 census: this pins the SHAPE of the stamp at each site, not
 * runtime correctness — routes/proxy.js:2072-3427's chokepoint sites are one
 * shared surface (resolveProviderAccess itself), separately behaviourally
 * proven end-to-end in tests/unit/credential-rejection-logging.test.js. The 9
 * direct sites are proven behaviourally only for /issues/:id-shaped routes
 * elsewhere; the remaining 8 are proven here by source position only, which
 * is why this file exists — driving all 9 direct routes' full request/response
 * cycle (recommend, brief, recap, autopilot/kickoff, ...) would mean building
 * out OpenRouter/dispatch-queue/preset fixtures unrelated to what LIN-1980
 * actually changed.
 *
 * LIN-679 Stage 6 (LIN-2540) closes the three-way split named below: group
 * I's 1 direct site (recommend-and-dispatch) has moved to
 * routes/proxy-dispatch.js, so routes/proxy.js now carries 0 of the 9 direct
 * sites and the F=7 + H=1 + I=1 = 9 partition is a true partition rather than
 * a moving target.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROXY_SRC = readFileSync(join(__dirname, '../../routes/proxy.js'), 'utf8');
// LIN-679 Stage 4 (LIN-2538): group F's 7 direct sites (stack, prompt,
// recommend, recap x2, brief x2) moved to their own sub-router. The
// remaining 2 (autopilot/kickoff, recommend-and-dispatch) stay in
// routes/proxy.js until Stages 5/6 land — three-way split, part 1 of 3.
const PROXY_COMPUTE_SRC = readFileSync(join(__dirname, '../../routes/proxy-compute.js'), 'utf8');
// LIN-679 Stage 5 (LIN-2539): group H's 1 direct site (autopilot/kickoff)
// moved to its own sub-router — three-way split, part 2 of 3.
const PROXY_KICKOFF_SRC = readFileSync(join(__dirname, '../../routes/proxy-kickoff.js'), 'utf8');
// LIN-679 Stage 6 (LIN-2540): group I's 1 direct site (recommend-and-dispatch)
// moved to its own sub-router — three-way split, part 3 of 3, closing. The
// partition is now true: F=7 + H=1 + I=1 = 9, and routes/proxy.js has 0.
const PROXY_DISPATCH_SRC = readFileSync(join(__dirname, '../../routes/proxy-dispatch.js'), 'utf8');
// LIN-3601: the proxy entrances (routes/proxy-kickoff.js + routes/proxy-dispatch.js)
// are judged together with lib/dispatch-entrance.js as one unit, so the two E call
// sites may sit in any of the three files. The 7 sites in routes/proxy-compute.js and
// the 0 in routes/proxy.js are not E and stay exact.
const ENTRANCE_LIB_SRC = readFileSync(join(__dirname, '../../lib/dispatch-entrance.js'), 'utf8');

// The 7 direct call sites that moved to routes/proxy-compute.js, named by
// the endpoint tag their own workspaceUnavailable(...) call passes — a
// stable, human-readable anchor that survives line-number drift. Order
// matches the plan's own enumeration.
const COMPUTE_SITE_ENDPOINTS = [
  '/api/proxy/stack',
  '/api/proxy/prompt',
  '/api/proxy/recommend',
  // LIN-4536 made GET /brief the records brief, which reads no tracker and resolves no credential;
  // LIN-4537 retired GET/POST /recap and POST /brief, the other three sites.
];

// The 1 direct call site that moved to routes/proxy-kickoff.js (group H).
const KICKOFF_SITE_ENDPOINTS = [
  '/api/proxy/autopilot/kickoff',
];

// The 1 direct call site that moved to routes/proxy-dispatch.js (group I).
const DISPATCH_SITE_ENDPOINTS = [
  '/api/proxy/recommend-and-dispatch',
];

describe('LIN-1980 — req.resolvedCredentialFingerprint stamping coverage', () => {
  test('resolveProviderAccess (the provider-lane chokepoint, fronting ~24 sites as ONE surface) stamps req.resolvedCredentialFingerprint on every return path that resolves a credential, including the TEST_LOCAL_URL_KEY short-circuit — but NOT on a resolveWorkspaceAccess failure (LIN-1746: an earlier revision stamped unconditionally, which misfiled a workspace-resolution 503 as stage:"provider-lane")', () => {
    const start = PROXY_SRC.indexOf('async function resolveProviderAccess');
    assert.ok(start >= 0, 'resolveProviderAccess not found');
    const end = PROXY_SRC.indexOf('\n  }', start); // closes at the 2-space method-body indent inside createProxyRoutes
    const body = PROXY_SRC.slice(start, end);

    const stampCount = (body.match(/req\.resolvedCredentialFingerprint\s*=/g) || []).length;
    assert.equal(stampCount, 2, 'expected exactly 2 stamps: the TEST_LOCAL_URL_KEY short-circuit and the real resolveWorkspaceAccess path');
  });

  // LIN-679 Stage 3a / LIN-2536 (F4): derived from the filesystem rather than
  // a hard-coded file list, so this floor covers every present AND future
  // routes/proxy-*.js extraction (E/F/H/I) with no further manual append —
  // the exact non-extensibility defect LIN-2557 documents for the sibling
  // rateLimit( census. House precedent: tests/unit/test-server-listen-bind.test.js's
  // directory-derived file discovery.
  const routesDir = join(__dirname, '../../routes');
  const proxyRouteFiles = readdirSync(routesDir).filter(f => f.startsWith('proxy') && f.endsWith('.js'));

  test('every routes/proxy*.js file\'s resolveProviderAccess call sites pass `req` as the third argument, so the chokepoint can actually stamp onto THIS request', () => {
    const invocations = [];
    for (const file of proxyRouteFiles) {
      const src = readFileSync(join(routesDir, file), 'utf8');
      const callSites = src.match(/resolveProviderAccess\([^)]*\)/g) || [];
      // Exclude the function's own definition line (routes/proxy.js only), which matches a different shape.
      const filtered = callSites.filter(c => !c.startsWith('resolveProviderAccess(urlKey'));
      invocations.push(...filtered.map(call => ({ file, call })));
    }
    // LIN-3601: lib/dispatch-entrance.js is part of the entrance unit, so a call that
    // moves there is still checked for the `req` argument.
    invocations.push(...((ENTRANCE_LIB_SRC.match(/resolveProviderAccess\([^)]*\)/g) || []).map(call => ({ file: 'lib/dispatch-entrance.js', call }))));
    assert.ok(invocations.length >= 10, `expected at least 10 resolveProviderAccess call sites across ${proxyRouteFiles.join(', ')}, found ${invocations.length}`);
    const missingReq = invocations.filter(({ call }) => !/,\s*req[,)]/.test(call));
    assert.deepEqual(missingReq, [], `every resolveProviderAccess(...) call must pass \`req\` as the third argument so the chokepoint can stamp — offenders: ${JSON.stringify(missingReq)}`);
  });

  test('each of the 9 direct resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req) call sites destructures `provider` (LIN-2044) — the manual per-site stamp is gone because resolveProviderAccess now stamps internally, proven by the chokepoint test above', () => {
    // Pre-LIN-2044 this pinned a DIFFERENT shape: a raw resolveWorkspaceAccess(...)
    // call destructuring `credentialFingerprint`, immediately followed by a manual
    // `req.resolvedCredentialFingerprint = credentialFingerprint ?? null;` line.
    // LIN-2044 routed all 9 of these sites onto resolveProviderAccess (passing `req`
    // as the third arg so ITS internal stamp, already pinned above, lands on this
    // request) and deleted the now-redundant manual stamp line at each site.
    //
    // LIN-679 Stage 4 (LIN-2538) — three-way split, part 1 of 3: 7 of the 9
    // sites moved to routes/proxy-compute.js.
    // LIN-679 Stage 5 (LIN-2539) — three-way split, part 2 of 3: 1 more
    // (group H kickoff) moved to routes/proxy-kickoff.js.
    // LIN-679 Stage 6 (LIN-2540) — three-way split, part 3 of 3, closing: the
    // last direct site (group I recommend-and-dispatch) moved to
    // routes/proxy-dispatch.js, so routes/proxy.js now has 0.
    // LIN-3335: the pair-era `{ intent: BINDING_INTENT.* }` fourth argument (and
    // the ISSUE-arm `selectedBinding` destructure) are gone; an issue-addressed
    // site now passes a kind-only `{ source: ... }` fourth argument, while a
    // workspace-level site stays three-arg. The pattern accepts either shape.
    const pattern = /const \{ token: accessToken, reason, provider \} = await resolveProviderAccess\(req\.proxyUrlKey, req\.proxyCreatedBy, req(?:, \{[^}]*\})?\);/g;
    const computeMatches = PROXY_COMPUTE_SRC.match(pattern) || [];
    const kickoffMatches = PROXY_KICKOFF_SRC.match(pattern) || [];
    const dispatchMatches = PROXY_DISPATCH_SRC.match(pattern) || [];
    const entranceLibMatches = ENTRANCE_LIB_SRC.match(pattern) || [];
    const proxyMatches = PROXY_SRC.match(pattern) || [];
    // LIN-4536: GET /brief is the records brief: it reads no tracker, so it resolves no provider credential.
    // LIN-4537: 3 (stack, prompt, recommend). GET/POST /recap and POST /brief were retired.
    assert.equal(
      computeMatches.length,
      3,
      `expected 3 direct resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req) call sites in routes/proxy-compute.js, found ${computeMatches.length}.`
    );
    // LIN-3601: was `kickoffMatches.length === 1`, `dispatchMatches.length === 1` and
    // the F=7 + H=1 + I=1 = 9 partition. The two entrance sites (autopilot/kickoff,
    // recommend-and-dispatch) are one unit with lib/dispatch-entrance.js: at least one
    // direct site must remain in it, each with the destructure shape above. Which of
    // the three files holds it is not pinned. That the !accessToken guard still
    // answers 503 and calls nothing further is dispatch-entrance-no-token.test.js's.
    const entranceMatches = kickoffMatches.length + dispatchMatches.length + entranceLibMatches.length;
    assert.ok(
      entranceMatches >= 1,
      `expected at least 1 direct resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req) call site in the dispatch entrances (routes/proxy-kickoff.js, routes/proxy-dispatch.js, lib/dispatch-entrance.js), found ${entranceMatches}.`
    );
    assert.equal(
      proxyMatches.length,
      0,
      `expected 0 direct resolveProviderAccess(req.proxyUrlKey, req.proxyCreatedBy, req) call sites remaining in routes/proxy.js, found ${proxyMatches.length}. ` +
      'A count above 0 means a site did not move with group I, or a NEW direct site was added — update this pin\'s expected counts only after also ' +
      'updating the "expected exactly 1" resolveWorkspaceAccess( count pinned in workspace-accesstoken-linear-egress-census.test.js.'
    );
  });

  // Belt-and-braces on the ordering claim itself (not just presence): since
  // resolveProviderAccess's own internal stamp (pinned above) completes before
  // the `await` on its call site returns, the meaningful residual risk is a
  // stray statement sneaking in BETWEEN the resolve call and its !accessToken
  // guard that reads/uses accessToken (or anything else) before the guard can
  // reject an unresolved credential — so assert nothing but the LIN-1980
  // comment sits in that gap, for each of the 9 direct sites.
  //
  // LIN-679 Stage 4 (LIN-2538) — three-way split, part 1 of 3: run this check
  // separately over routes/proxy-compute.js (7 sites).
  // LIN-679 Stage 5 (LIN-2539) — three-way split, part 2 of 3: also run it
  // over routes/proxy-kickoff.js (1 site).
  // LIN-679 Stage 6 (LIN-2540) — three-way split, part 3 of 3, closing: also
  // run it over routes/proxy-dispatch.js (1 site, group I
  // recommend-and-dispatch) and the complementary 0-site no-op over
  // routes/proxy.js (valid per the function's own loop-over-zero-matches shape).
  function assertOrderingGuard(source, expectedCount, label) {
    const resolveIdx = [];
    // LIN-3335: the pair-era fourth `{ intent: BINDING_INTENT.* }` argument is
    // gone; an issue-addressed site passes a kind-only `{ source: ... }` fourth
    // argument (a workspace-level site stays three-arg), so accept both.
    const prefix = /const \{ token: accessToken, reason, provider \} = await resolveProviderAccess\(req\.proxyUrlKey, req\.proxyCreatedBy, req(?:, \{[^}]*\})?\)/g;
    for (const m of source.matchAll(prefix)) {
      resolveIdx.push(m.index);
    }
    assert.equal(resolveIdx.length, expectedCount, `expected ${expectedCount} direct sites in ${label}, found ${resolveIdx.length}`);

    for (const idx of resolveIdx) {
      // Bounded by the NEXT resolve site (or EOF) rather than a fixed char
      // count, so a comment of any length between the resolve call and its
      // guard can't produce a false "guard not found".
      const stmtEnd = source.indexOf(';', idx);
      assert.ok(stmtEnd > idx, `resolve site has no statement terminator in ${label} (offset ${idx})`);
      const nextResolveIdx = resolveIdx.find(other => other > idx) ?? source.length;
      const window = source.slice(stmtEnd + 1, Math.min(stmtEnd + 400, nextResolveIdx));
      const guardIdx = window.indexOf('if (!accessToken)');
      assert.ok(guardIdx >= 0, `no !accessToken guard found shortly after the resolve site in ${label} (offset ${idx})`);
      const between = window.slice(0, guardIdx);
      const strippedOfComments = between.replace(/\/\/[^\n]*/g, '').trim();
      assert.equal(strippedOfComments, '',
        `unexpected non-comment code between the resolve call and its !accessToken guard in ${label} (offset ${idx}): ${JSON.stringify(between)}`);
    }
  }

  // LIN-3601: this test also ran assertOrderingGuard over routes/proxy-kickoff.js (1 site)
  // and routes/proxy-dispatch.js (1 site) by source position. Those two are the
  // dispatch entrances; the property (nothing acts on a request whose provider
  // resolution failed) is now carried by dispatch-entrance-no-token.test.js, which
  // calls kickoff and both recommend-and-dispatch arms with no token and requires 503
  // with the credential resolution as the only call made. The guards negated in a
  // scratch copy fail it (PR evidence). The 7 sites in routes/proxy-compute.js and the
  // 0 in routes/proxy.js are not E and stay exactly as they were.
  test('each of the 9 direct sites checks !accessToken immediately after the resolveProviderAccess(...) call, with nothing but the LIN-1980 comment between them — no logic can act on a request whose provider resolution failed before the guard has a chance to reject it', () => {
    assertOrderingGuard(PROXY_COMPUTE_SRC, 3, 'routes/proxy-compute.js'); // LIN-4536: GET /brief resolves no credential; LIN-4537: recap x2 + POST /brief retired
    assertOrderingGuard(PROXY_SRC, 0, 'routes/proxy.js');
  });

  test('endpoint coverage sanity: every endpoint tag this ticket\'s plan named for the 9 direct sites is actually present in its own file', () => {
    for (const endpoint of new Set(COMPUTE_SITE_ENDPOINTS)) {
      assert.ok(PROXY_COMPUTE_SRC.includes(`'${endpoint}'`), `expected to find the endpoint tag '${endpoint}' in routes/proxy-compute.js`);
    }
    for (const endpoint of new Set(KICKOFF_SITE_ENDPOINTS)) {
      assert.ok(PROXY_KICKOFF_SRC.includes(`'${endpoint}'`), `expected to find the endpoint tag '${endpoint}' in routes/proxy-kickoff.js`);
    }
    for (const endpoint of new Set(DISPATCH_SITE_ENDPOINTS)) {
      assert.ok(PROXY_DISPATCH_SRC.includes(`'${endpoint}'`), `expected to find the endpoint tag '${endpoint}' in routes/proxy-dispatch.js`);
    }
  });

  test('logEvent calls rejectedCredentialRegistry.markSuspect(req.resolvedCredentialFingerprint, ...) inside its status === 401 || status === 503 branch (LIN-2236 widened it to cover 503 too), reading the stamp — not a fresh fingerprint and not credentialResolutions', () => {
    const start = PROXY_SRC.indexOf('function logEvent(req, endpoint, status, note = null, { skipWitness = false, skipCredentialHealth = false } = {}) {');
    assert.ok(start >= 0);
    const end = PROXY_SRC.indexOf('\n  }', start);
    const body = PROXY_SRC.slice(start, end);
    // LIN-3572 added `&& !skipCredentialHealth` to the guard; the 401/503 pair is unchanged.
    assert.match(body, /if \(\(status === 401 \|\| status === 503\) && !skipCredentialHealth\)/);
    assert.match(body, /rejectedCredentialRegistry\?\.markSuspect\(req\.resolvedCredentialFingerprint,/);
  });
});
