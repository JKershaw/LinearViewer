/**
 * LIN-1887 Step 1 — ONE provider-declared refresh strategy, read by BOTH
 * dispatches.
 *
 * Two of these pins were RED on HEAD before this change, and that is the real
 * signal — a pin that was already green enforces nothing:
 *
 *   (a) proactive, `provider: 'jira'`, expired → HEAD:
 *       `{linearSeamCalled: 1, remainingWorkspaces: 0, sessionDestroyed: true}`
 *   (c) reactive, a `none`-strategy provider's first 401 → HEAD:
 *       `{removed: [{id:'w-x'}], sessionDestroyed: true}`
 *
 * Both dispatches are sliced out of the REAL server.js and executed in a
 * `node:vm` context (server.js is not import-safe in a unit test — it connects
 * to Mongo and listens at module load). The strategy table, `removeWorkspace`
 * and `renderSourceErrorPage` are the REAL implementations; only I/O boundaries are
 * faked. This is the same harness convention as
 * `lin-1885-jira-401-workspace-preservation.test.js` and
 * `lin-1503-github-family-401-remint-behaviour.test.js`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

import { removeWorkspace, normalizeProvider, getWorkspaceTokenExpiry } from '../../lib/workspace.js';
import { renderSourceErrorPage } from '../../lib/render-pages.js';
import { errorReference } from '../../lib/errors.js';
import { withCredentialReadability } from './helpers/credential-readability-world.js';
import { REFRESH_STRATEGY, refreshDeclarationFor, refreshStrategyFor, relinkNotice } from '../../lib/refresh-strategy.js';
import { TokenRefreshError } from '../../lib/token-refresh.js';
import { fingerprintCredential } from '../../lib/credential-diagnostics.js';
import { createRefreshOnResolveGate } from '../../lib/refresh-on-resolve-gate.js';
import { CREDENTIAL_LIFECYCLE_EVENT_KINDS } from '../../lib/credential-lifecycle-events.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(__dirname, '../../server.js'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const startIdx = SERVER_SRC.indexOf(startMarker);
  assert.notEqual(startIdx, -1, `expected to find ${startMarker.slice(0, 60)} in server.js`);
  const endIdx = SERVER_SRC.indexOf(endMarker, startIdx);
  assert.notEqual(endIdx, -1, `expected the marker bounding ${startMarker.slice(0, 60)}`);
  return SERVER_SRC.slice(startIdx, endIdx);
}

const ensureValidTokenSrc = () => sliceBetween(
  'async function ensureValidToken(req, res, next) {',
  '\n// Apply middleware to all routes except auth and logout'
);

const handleUnauthorizedErrorSrc = () => sliceBetween(
  'async function handleUnauthorizedError(workspace, session, teamId, assigneeState, openRouterSource, res, error = null) {',
  '\n/**\n * Home page'
);

const handleWorkspaceRemovalSrc = () => sliceBetween(
  'async function handleWorkspaceRemoval(session, workspaceId, res, deleteDurable = true) {',
  '\n/**\n * Attempts to refresh an expired token and retry the request.'
);

/** The shared collaborator set both dispatches are executed against. */
function makeContext({ workspace, extraWorkspaces = [], durableRecord = null, calls, refreshResult, remintResult, remintError, definitiveRevocation = false }) {
  const session = {
    accountId: 'acct-1',
    activeWorkspaceId: workspace.id,
    workspaces: [workspace, ...extraWorkspaces],
    destroy(cb) { calls.sessionDestroyed = true; cb(null); },
  };

  const context = vm.createContext({
    // Real: the declaration table under test, plus the genuine session mutation
    // and the genuine retryable-503 response.
    REFRESH_STRATEGY,
    refreshDeclarationFor,
    relinkNotice,
    normalizeProvider,
    removeWorkspace,
    renderSourceErrorPage, errorReference,
    isDefinitiveRevocation: () => definitiveRevocation,
    isTransientRefreshFailure: (e) => e instanceof TokenRefreshError && e.code !== 'EXPIRED',

    // Faked I/O.
    renderErrorPage: (title, message, opts) => { calls.renderErrorPage.push({ title, message, opts }); return `<error:${title}>`; },
    refreshOwnerCredential: async (args) => {
      calls.refreshCalls.push({ provider: args.provider, urlKey: args.urlKey });
      // Identify WHICH exchange was handed over — the "Linear seam un-called"
      // assertion is about the exchange, not just the seam.
      calls.exchangesUsed.push(args.refreshAccessToken?.__name ?? 'unknown');
      if (typeof refreshResult === 'function') return refreshResult(args);
      return refreshResult;
    },
    remintActiveCredential: async () => { calls.remint++; if (remintError) throw remintError; return remintResult; },
    refreshAccessToken: Object.assign(async () => ({}), { __name: 'linear' }),
    refreshJiraAccessToken: Object.assign(async () => ({}), { __name: 'jira' }),
    getProviderForWorkspace: () => ({ name: workspace.provider }),
    applyAccessTokenToWorkspace: (ws, token, expiresAt) => { ws.accessToken = token; ws.tokenExpiresAt = expiresAt; },
    saveSession: async () => { calls.save++; },
    renderDashboardAfterRefresh: async () => 'RENDERED',
    handleTokenRefreshAndRetry: async (...args) => { calls.tokenRefreshAndRetry++; return args; },
    evictAllWorkspaceTokens: () => { calls.evictAll++; },
    evictWorkspaceToken: () => {},
    evictWorkspaceTokenPair: (_e, urlKey) => { calls.evictions.push(urlKey); },
    // LIN-4701 (D10): an account without an email identity ends its session as before.
    keepsSignedInWithoutWorkspaces: async () => false,
    // LIN-3124 PR2: the sliced ensureValidToken/handleUnauthorizedError
    // reference these free identifiers.
    connectionStore: {},
    releaseConnectionCredential: async () => ({ released: 0, referents: [] }),
    // LIN-3619: the sliced source calls the revoker on removal paths.
    workspaceRemovalRevoker: { revoke: async (args) => { calls.revokes.push(args); return {}; } },
    evictReferentFor: () => () => {},
    // LIN-3124 PR3 checkpoint C: legacy fixtures have no connection-backed binding.
    activeConnectionIdForWorkspace: () => null,
    connectionAccess: {
      connectionRefreshGateAllows: async () => true,
      refreshConnectionForWorkspace: async () => null,
    },
    ownerCredentialStore: {
      get: async (_a, _u, provider) => { calls.durableGets.push(provider); return durableRecord; },
      delete: async (accountId, urlKey, provider) => { calls.durableDeletes.push([accountId, urlKey, provider]); },
      deleteAll: async (accountId, urlKey) => { calls.durableDeleteAlls.push([accountId, urlKey]); },
    },
    // LIN-2236: ensureValidToken/handleUnauthorizedError's real source now
    // threads this into their refreshOwnerCredential({...}) call — a free
    // identifier this sliced-source VM context must bind, same as every
    // other free identifier here. A no-op stub is all this suite needs: it
    // asserts on `calls.refreshCalls`/`exchangesUsed` via the FAKED
    // refreshOwnerCredential above, never on lifecycle-event recording.
    credentialLifecycleEventStore: { recordEvent: async () => {} },
    getActiveWorkspace: () => workspace,
    // LIN-3124 PR1 (S0): the real ensureValidToken source now reads the raw
    // expiry mirror through this free identifier; bind the genuine accessor.
    getWorkspaceTokenExpiry,
    TOKEN_REFRESH_BUFFER_MS: 5 * 60 * 1000,
    // LIN-2110: ensureValidToken's real source now guards its OAUTH_REFRESH
    // arm with these two free identifiers. REAL implementations (same
    // convention as REFRESH_STRATEGY/refreshDeclarationFor above) — a FRESH
    // gate per makeContext() call means every test here hits the gate's
    // cold-start "no entry yet" path and attempts normally, so this suite's
    // existing assertions (none of which are about the gate itself) are
    // unaffected. The gate's own suppression behavior is pinned separately in
    // tests/unit/lin-2110-ensure-valid-token-refresh-gate.test.js.
    fingerprintCredential,
    refreshOnResolveGate: createRefreshOnResolveGate(),
    CREDENTIAL_LIFECYCLE_EVENT_KINDS,
    getDeployInfo: () => ({}),
    renderLandingPage: () => '<landing/>',
    // LIN-1892: handleWorkspaceRemoval's landing render reads the email predicate.
    isEmailSignInAvailable: () => false,
    getFreeTierKey: () => null,
    isFreeTierOffered: () => false,
    // LIN-2010: this harness evals REAL server.js source, so every free
    // identifier that source references must be declared here. The landing
    // render inside handleWorkspaceRemoval now reads GitHub/Jira configured-ness
    // through the provider registry (`getProvider(name).entryCta.isConfigured()`)
    // rather than the standalone isGitHubConfigured()/isJiraOAuthConfigured()
    // predicates this stub used to fake directly; without this binding the slice
    // throws ReferenceError mid-removal and the preservation assertions fail for
    // a reason unrelated to what they test.
    getProvider: () => ({ entryCta: { isConfigured: () => true } }),
    Date,
    process: { env: {} },
    console: { log() {}, warn() {}, error: (...a) => { calls.errorLogs.push(a); } },
    __session: session,
  });
  // LIN-4672: the readability check and cause notice the sliced bodies now call (the real check, over this context's fakes).
  return withCredentialReadability(context);
}

function freshCalls() {
  return {
    errorLogs: [], renderErrorPage: [], refreshCalls: [], exchangesUsed: [], durableGets: [], durableDeletes: [],
    durableDeleteAlls: [], revokes: [], evictions: [], remint: 0, save: 0, evictAll: 0, tokenRefreshAndRetry: 0,
    sessionDestroyed: false, nextCalled: false,
  };
}

/** Execute the REAL ensureValidToken body. */
async function runProactive(opts) {
  const calls = freshCalls();
  const context = makeContext({ ...opts, calls });
  const res = {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    send(p) { this.body = p; return this; },
    redirect(t) { this.body = `redirect:${t}`; return this; },
  };
  const script = [
    handleWorkspaceRemovalSrc(),
    ensureValidTokenSrc(),
    // The helpers ensureValidToken calls, reproduced from server.js by SLICE, so
    // a change to either is caught here rather than silently modelled.
    sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
    sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
    'ensureValidToken',
  ].join('\n');
  const fn = vm.runInContext(script, context);
  const req = { session: context.__session };
  await fn(req, res, () => { calls.nextCalled = true; });
  return { calls, res, session: context.__session };
}

/** Execute the REAL handleUnauthorizedError body. */
async function runReactive(opts) {
  const calls = freshCalls();
  const context = makeContext({ ...opts, calls });
  const res = {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    send(p) { this.body = p; return this; },
    redirect(t) { this.body = `redirect:${t}`; return this; },
  };
  const script = [
    handleWorkspaceRemovalSrc(),
    handleUnauthorizedErrorSrc(),
    sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
    sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
    'handleUnauthorizedError',
  ].join('\n');
  const fn = vm.runInContext(script, context);
  await fn(opts.workspace, context.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);
  return { calls, res, session: context.__session };
}

/**
 * LIN-4672: the reactive ladder with a refresh that comes back DEFINITIVELY revoked. The real `handleTokenRefreshAndRetry`
 * is not sliced here, so the fake throws what its seam would: the one path left that removes a Linear workspace.
 */
async function runReactiveRevoked({ workspace }) {
  const calls = freshCalls();
  const ctx = makeContext({ workspace, durableRecord: { refreshToken: 'RT', provider: 'linear' }, definitiveRevocation: true, calls });
  ctx.handleTokenRefreshAndRetry = async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, send(p) { this.body = p; return this; }, redirect(t) { this.body = `redirect:${t}`; return this; } };
  const fn = vm.runInContext([
    handleWorkspaceRemovalSrc(),
    handleUnauthorizedErrorSrc(),
    sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
    sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
    'handleUnauthorizedError',
  ].join('\n'), ctx);
  await fn(workspace, ctx.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);
  return { calls, res, session: ctx.__session };
}

const expired = (over) => ({ id: 'w-x', urlKey: 'acme', tokenExpiresAt: Date.now() - 10_000, ...over });

// ---------------------------------------------------------------------------
// The declaration itself
// ---------------------------------------------------------------------------

describe('LIN-1887 Step 1 — the declaration normalises before the table read (G2)', () => {
  test('a LEGACY providerless workspace reads Linear’s row, not the undeclared default', () => {
    // The mutation this guards: a table keyed on the raw `workspace.provider`
    // with a `?? 'none'` default silently routes every pre-binding workspace to
    // "nothing to refresh". It looks like a one-character choice.
    assert.deepEqual(refreshDeclarationFor({ urlKey: 'a' }), { strategy: REFRESH_STRATEGY.OAUTH_REFRESH, destructiveOnFailure: true });
    assert.equal(refreshStrategyFor({ provider: undefined }), REFRESH_STRATEGY.OAUTH_REFRESH);
  });

  test('each declared provider gets its own strategy', () => {
    assert.equal(refreshStrategyFor({ provider: 'linear' }), REFRESH_STRATEGY.OAUTH_REFRESH);
    assert.equal(refreshStrategyFor({ provider: 'github' }), REFRESH_STRATEGY.REMINT);
    assert.equal(refreshStrategyFor({ provider: 'github-projects' }), REFRESH_STRATEGY.REMINT);
    assert.equal(refreshStrategyFor({ provider: 'jira' }), REFRESH_STRATEGY.OAUTH_REFRESH);
    assert.equal(refreshStrategyFor({ provider: 'local' }), REFRESH_STRATEGY.NONE);
  });

  test('an UNDECLARED provider gets the fail-safe, not Linear’s exchange', () => {
    // The whole point: adding a provider without touching this table can no
    // longer route its credential into Linear's endpoint and delete the
    // workspace when that fails.
    assert.deepEqual(refreshDeclarationFor({ provider: 'gitlab' }), { strategy: REFRESH_STRATEGY.NONE, destructiveOnFailure: false });
  });
});

describe('LIN-1887 G3 — the non-destructive response is provider-appropriate', () => {
  test('a `local` workspace is NOT told to reconnect Jira', () => {
    const notice = relinkNotice({ provider: 'local', urlKey: 'acme' });
    assert.doesNotMatch(notice.message, /Jira/, 'the pre-LIN-1887 response was Jira’s, hard-coded');
    assert.doesNotMatch(notice.action, /Jira/);
    assert.equal(notice.actionUrl, '/workspace/acme/settings/sources');
  });

  test('a Basic Jira workspace keeps LIN-1885’s copy byte-for-byte', () => {
    const notice = relinkNotice({ provider: 'jira', urlKey: 'acme', bindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net', credentials: { token: 't', email: 'a@b.c' } }], accessToken: 't' });
    assert.equal(notice.title, 'Access Token Invalid');
    assert.equal(notice.message, 'Your Jira API token is no longer valid. Reconnect Jira with a fresh API token to continue.');
    assert.equal(notice.action, 'Reconnect Jira');
    assert.equal(notice.actionUrl, '/auth/jira?workspace=acme');
  });

  test('an OAuth Jira workspace is pointed at the OAuth re-link, not the API-token form', () => {
    const notice = relinkNotice({ provider: 'jira', urlKey: 'acme', accessToken: 't', bindings: [{ provider: 'jira', scope: 'https://acme.atlassian.net', credentials: { token: 't', authType: 'oauth', cloudId: 'cid' } }] });
    assert.match(notice.actionUrl, /^\/auth\/jira\/oauth\?/);
    assert.doesNotMatch(notice.message, /API token/);
  });
});

// ---------------------------------------------------------------------------
// (a) The proactive dispatch
// ---------------------------------------------------------------------------

describe('LIN-1887 Step 1(a) — proactive: a jira workspace never reaches Linear’s exchange [RED on HEAD]', () => {
  test('an expired jira workspace refreshes through the JIRA exchange, and survives when it cannot', async () => {
    // HEAD: `{linearSeamCalled: 1, remainingWorkspaces: 0, sessionDestroyed: true}`.
    const workspace = expired({ provider: 'jira' });
    const { calls, session, res } = await runProactive({ workspace, refreshResult: null });

    assert.deepEqual(calls.exchangesUsed, ['jira'], 'the Linear exchange must never be handed a Jira credential');
    assert.deepEqual(calls.refreshCalls, [{ provider: 'jira', urlKey: 'acme' }], 'and the durable read is jira-partitioned');
    assert.equal(session.workspaces.length, 1, 'the workspace must survive a failed Jira refresh');
    assert.equal(calls.sessionDestroyed, false);
    assert.deepEqual(calls.durableDeletes, [], 'nothing revoked');
    assert.deepEqual(calls.evictions, []);
    assert.equal(res.statusCode, 401, 'the user gets an actionable re-link page, not a deletion');
  });

  test('a successful jira refresh mirrors the token and continues the request', async () => {
    const workspace = expired({ provider: 'jira' });
    const { calls } = await runProactive({
      workspace,
      refreshResult: { token: 'fresh-jira', expiresAt: Date.now() + 3_600_000, provider: 'jira' },
    });
    assert.equal(calls.nextCalled, true);
    assert.equal(workspace.accessToken, 'fresh-jira');
  });

  test('(d) a LEGACY providerless expired workspace still routes to the Linear arm', async () => {
    const workspace = expired({});
    const { calls } = await runProactive({
      workspace,
      refreshResult: { token: 'fresh', expiresAt: Date.now() + 3_600_000, provider: 'linear' },
    });
    assert.deepEqual(calls.exchangesUsed, ['linear']);
    assert.deepEqual(calls.refreshCalls, [{ provider: 'linear', urlKey: 'acme' }]);
    assert.equal(calls.nextCalled, true);
  });

  test('LIN-4672: a Linear workspace whose refresh finds NO READABLE credential is kept and shown the credential notice (it was removed)', async () => {
    const workspace = expired({ provider: 'linear' });
    // The refresh seam answers null and the store holds no record that opens: absent, or sealed for somewhere else.
    const { calls, session, res } = await runProactive({ workspace, refreshResult: null, durableRecord: null });
    assert.equal(session.workspaces.length, 1, 'no readable credential says nothing about what Linear granted: the workspace stays');
    assert.equal(calls.sessionDestroyed, false);
    assert.deepEqual(calls.evictions, []);
    assert.deepEqual(calls.durableDeletes, []);
    assert.deepEqual(calls.durableDeleteAlls, []);
    assert.equal(res.statusCode, 401);
    assert.equal(calls.renderErrorPage[0].title, 'Credential Not Readable');
    assert.equal(calls.renderErrorPage[0].opts.actionUrl, '/auth/linear');
    assert.equal(calls.nextCalled, false);
  });

  test('LIN-4672: the same null refresh with a READABLE record behaves as before: the workspace is removed (the guard keys on the read, not on the null)', async () => {
    const workspace = expired({ provider: 'linear' });
    const { calls, session } = await runProactive({ workspace, refreshResult: null, durableRecord: { refreshToken: 'R0', provider: 'linear' } });
    assert.equal(session.workspaces.length, 0);
    assert.equal(calls.sessionDestroyed, true);
    assert.deepEqual(calls.evictions, ['acme']);
  });

  test('(b) github-family still re-mints and never touches the durable seam', async () => {
    for (const provider of ['github', 'github-projects']) {
      const workspace = expired({ provider });
      const { calls } = await runProactive({ workspace });
      assert.equal(calls.remint, 1, `${provider} must re-mint`);
      assert.deepEqual(calls.refreshCalls, [], `${provider} must never reach the durable exchange`);
      assert.equal(calls.nextCalled, true);
    }
  });

  test('a `none` provider is not refreshed, and above all is not removed', async () => {
    const workspace = expired({ provider: 'local' });
    const { calls, session, res } = await runProactive({ workspace });
    assert.deepEqual(calls.refreshCalls, []);
    assert.equal(calls.remint, 0);
    assert.equal(session.workspaces.length, 1);
    assert.equal(calls.sessionDestroyed, false);
    assert.equal(res.statusCode, 401);
  });

  test('the durable delete on a definitive revocation is PARTITIONED to the routed provider (N2)', async () => {
    const workspace = expired({ provider: 'linear' });
    const { calls } = await runProactive({
      workspace,
      definitiveRevocation: true,
      refreshResult: () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); },
    });
    assert.deepEqual(calls.durableDeletes, [['acct-1', 'acme', 'linear']], 'the partition deleted is the one that was ROUTED');
  });
});

// ---------------------------------------------------------------------------
// (c) The reactive dispatch — the half that made HEAD's fail-safe only half a
// fail-safe.
// ---------------------------------------------------------------------------

describe('LIN-1887 Step 1(c) — reactive: a `none` provider survives its first 401 [RED on HEAD]', () => {
  test('renders re-link and removes nothing', async () => {
    // HEAD: `{removed: [{id:'w-x'}], sessionDestroyed: true}` — the workspace the
    // proactive fail-safe spared was destroyed one hop later, here.
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'local' };
    const { calls, session, res } = await runReactive({ workspace });

    assert.equal(session.workspaces.length, 1, 'must not be removed');
    assert.equal(calls.sessionDestroyed, false);
    assert.equal(calls.tokenRefreshAndRetry, 0);
    assert.deepEqual(calls.durableDeletes, []);
    assert.deepEqual(calls.durableDeleteAlls, []);
    assert.deepEqual(calls.evictions, []);
    assert.equal(calls.evictAll, 0);
    assert.equal(res.statusCode, 401);
    assert.doesNotMatch(calls.renderErrorPage[0].message, /Jira/, 'and is not told to reconnect Jira (G3)');
  });

  test('a BASIC jira 401 is byte-for-byte LIN-1885’s response', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'jira' };
    const { calls, session } = await runReactive({ workspace, durableRecord: null });
    assert.equal(calls.tokenRefreshAndRetry, 0, 'no durable record → nothing to refresh');
    assert.equal(session.workspaces.length, 1);
    assert.equal(calls.sessionDestroyed, false);
    assert.equal(calls.renderErrorPage[0].title, 'Access Token Invalid');
    assert.equal(calls.renderErrorPage[0].message, 'Your Jira API token is no longer valid. Reconnect Jira with a fresh API token to continue.');
    assert.equal(calls.renderErrorPage[0].opts.actionUrl, '/auth/jira?workspace=acme');
  });

  test('an OAUTH jira 401 DOES attempt a refresh — the Phase 1 branch could not (Step 7)', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'jira' };
    const { calls } = await runReactive({ workspace, durableRecord: { refreshToken: 'JIRA-RT', provider: 'jira' } });
    assert.deepEqual(calls.durableGets, ['jira'], 'the durable read is jira-partitioned — never Linear’s');
    assert.equal(calls.tokenRefreshAndRetry, 1);
  });

  test('a FAILED oauth jira refresh degrades to the re-link page and never reaches handleWorkspaceRemoval', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'jira' };
    const context = { workspace, durableRecord: { refreshToken: 'JIRA-RT', provider: 'jira' }, definitiveRevocation: true };
    const calls = freshCalls();
    const ctx = makeContext({ ...context, calls });
    ctx.handleTokenRefreshAndRetry = async () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); };
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, send(p) { this.body = p; return this; }, redirect(t) { this.body = `redirect:${t}`; return this; } };
    const fn = vm.runInContext([
      handleWorkspaceRemovalSrc(),
      handleUnauthorizedErrorSrc(),
      sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
      sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
      'handleUnauthorizedError',
    ].join('\n'), ctx);
    await fn(workspace, ctx.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);

    assert.equal(ctx.__session.workspaces.length, 1, 'a dead Jira token must not strand a co-resident workspace');
    assert.equal(calls.sessionDestroyed, false);
    assert.deepEqual(calls.durableDeleteAlls, [], 'handleWorkspaceRemoval must not be reached');
    assert.equal(res.statusCode, 401);
  });

  test('(b) Linear’s reactive ladder: refresh when there is a durable record, the credential notice (no removal) when there is not', async () => {
    const withRecord = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'linear' }, durableRecord: { refreshToken: 'R0', provider: 'linear' } });
    assert.equal(withRecord.calls.tokenRefreshAndRetry, 1);
    assert.deepEqual(withRecord.calls.durableGets, ['linear']);

    // LIN-4672: no durable record is no READABLE credential, not a revocation: the workspace is kept and the person is told.
    const without = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'linear' }, durableRecord: null });
    assert.equal(without.session.workspaces.length, 1, 'no readable credential → kept');
    assert.equal(without.calls.sessionDestroyed, false);
    assert.equal(without.res.statusCode, 401);
    assert.equal(without.calls.renderErrorPage[0].title, 'Credential Not Readable');
  });

  test('(b) a LEGACY providerless 401 still takes the Linear ladder', async () => {
    const { calls } = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme' }, durableRecord: { refreshToken: 'R0', provider: 'linear' } });
    assert.deepEqual(calls.durableGets, ['linear']);
    assert.equal(calls.tokenRefreshAndRetry, 1);
  });

  test('(b) github-family still re-mints, ahead of any durable read', async () => {
    const { calls } = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'github' } });
    assert.equal(calls.remint, 1);
    assert.deepEqual(calls.durableGets, [], 'the re-mint arm must never perform a durable read');
  });

  test('whole-workspace removal deletes EVERY partition (N2)', async () => {
    // LIN-4672: a missing record no longer removes the workspace; a definitive revocation still does.
    const { calls } = await runReactiveRevoked({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'linear' } });
    assert.deepEqual(calls.durableDeleteAlls, [['acct-1', 'acme']], 'a single-partition delete here would orphan the sibling');
  });
});

// ---------------------------------------------------------------------------
// Close-out F2 — non-destructive spares the WORKSPACE, not a revoked credential
// ---------------------------------------------------------------------------

describe('LIN-1887 close-out F2 — a definitively-revoked non-destructive credential is revoked from its own partition', () => {
  // The defect these pin: both non-destructive early returns sat BEFORE their
  // dispatch's durable delete, so a Jira `invalid_grant` rendered the re-link
  // page and left the dead rotating Atlassian token in the store indefinitely.
  // The fix must revoke the dead partition and NOTHING else — sparing the
  // workspace is the whole point of the branch it lives in.
  const revoked = () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); };

  test('proactive: the jira partition is deleted, while the workspace, its sibling and the session all survive', async () => {
    const workspace = expired({ provider: 'jira' });
    const { calls, session, res } = await runProactive({
      workspace,
      extraWorkspaces: [{ id: 'w-y', urlKey: 'other', provider: 'linear' }],
      definitiveRevocation: true,
      refreshResult: revoked,
    });

    assert.deepEqual(calls.durableDeletes, [['acct-1', 'acme', 'jira']], 'exactly the dead partition — never Linear’s, never a deleteAll');
    assert.deepEqual(calls.durableDeleteAlls, [], 'the whole-workspace verb would take every co-resident partition with it');
    assert.equal(session.workspaces.length, 2, 'F2 is a hygiene fix, not a licence to remove the workspace');
    assert.equal(calls.sessionDestroyed, false);
    assert.deepEqual(calls.evictions, [], 'eviction tracks session-side removal, which did not happen');
    assert.equal(res.statusCode, 401, 'the user still gets the actionable re-link page');
  });

  test('reactive: the same, on a 401 whose refresh comes back definitively revoked', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'jira' };
    const calls = freshCalls();
    const ctx = makeContext({
      workspace,
      extraWorkspaces: [{ id: 'w-y', urlKey: 'other', provider: 'linear' }],
      durableRecord: { refreshToken: 'JIRA-RT', provider: 'jira' },
      definitiveRevocation: true,
      calls,
    });
    ctx.handleTokenRefreshAndRetry = async () => revoked();
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, send(p) { this.body = p; return this; }, redirect(t) { this.body = `redirect:${t}`; return this; } };
    const fn = vm.runInContext([
      handleWorkspaceRemovalSrc(),
      handleUnauthorizedErrorSrc(),
      sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
      sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
      'handleUnauthorizedError',
    ].join('\n'), ctx);
    await fn(workspace, ctx.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);

    assert.deepEqual(calls.durableDeletes, [['acct-1', 'acme', 'jira']]);
    assert.deepEqual(calls.durableDeleteAlls, [], 'handleWorkspaceRemoval must still not be reached');
    assert.equal(ctx.__session.workspaces.length, 2);
    assert.equal(calls.sessionDestroyed, false);
    assert.equal(res.statusCode, 401);
  });

  test('a NON-definitive failure still keeps the credential, in both dispatches', async () => {
    // The gate is LIN-1545's, shared with the destructive arm: a transient blip
    // returns a 503 earlier, and a plain Error (the "no durable credential"
    // throw, or a post-refresh save failure where the token may in fact have
    // just rotated) must never delete a record it cannot prove is dead.
    const proactive = await runProactive({ workspace: expired({ provider: 'jira' }), refreshResult: null });
    assert.deepEqual(proactive.calls.durableDeletes, []);

    const calls = freshCalls();
    const ctx = makeContext({
      workspace: { id: 'w-x', urlKey: 'acme', provider: 'jira' },
      durableRecord: { refreshToken: 'JIRA-RT', provider: 'jira' },
      calls,
    });
    ctx.handleTokenRefreshAndRetry = async () => { throw new Error('post-refresh render blew up'); };
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, send(p) { this.body = p; return this; } };
    const fn = vm.runInContext([
      handleWorkspaceRemovalSrc(),
      handleUnauthorizedErrorSrc(),
      sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
      sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
      'handleUnauthorizedError',
    ].join('\n'), ctx);
    await fn({ id: 'w-x', urlKey: 'acme', provider: 'jira' }, ctx.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);
    assert.deepEqual(calls.durableDeletes, []);
  });

  test('the DESTRUCTIVE providers are unchanged: Linear still deletes-and-removes, github-family still never reads the store', async () => {
    // The control that matters — F2 adds a delete to the branch Linear never
    // enters, so Linear's own delete must still be the one below it (fired
    // alongside removal), and github-family must still reach neither.
    const linear = await runProactive({
      workspace: expired({ provider: 'linear' }),
      definitiveRevocation: true,
      refreshResult: revoked,
    });
    assert.deepEqual(linear.calls.durableDeletes, [['acct-1', 'acme', 'linear']]);
    assert.equal(linear.session.workspaces.length, 0, 'Linear’s removal-on-revocation semantics are byte-for-byte');
    assert.equal(linear.calls.sessionDestroyed, true);

    for (const provider of ['github', 'github-projects']) {
      const { calls } = await runProactive({ workspace: expired({ provider }), definitiveRevocation: true });
      assert.deepEqual(calls.durableDeletes, [], `${provider} re-mints and owns no durable record`);
      assert.deepEqual(calls.durableDeleteAlls, []);
    }
  });
});

// ---------------------------------------------------------------------------
// LIN-3619 — involuntary removals revoke tokens and /t/ links like LIN-3421
// ---------------------------------------------------------------------------

describe('LIN-3619 — workspace-removal revocation on the involuntary paths', () => {
  const revoked = () => { throw new TokenRefreshError('invalid_grant', 'EXPIRED'); };
  const blip = () => { throw new TokenRefreshError('upstream 503', 'NETWORK'); };
  const expectedRevoke = [{ urlKey: 'acme', workspaceId: 'w-x', accountId: 'acct-1' }];

  test('proactive: a definitive revocation that removes the workspace revokes its artifacts', async () => {
    const { calls } = await runProactive({ workspace: expired({ provider: 'linear' }), definitiveRevocation: true, refreshResult: revoked });
    assert.deepEqual(calls.revokes, expectedRevoke);
  });

  test('proactive: the non-destructive (Jira) arm keeps the workspace, so it revokes nothing', async () => {
    const { calls } = await runProactive({ workspace: expired({ provider: 'jira' }), definitiveRevocation: true, refreshResult: revoked });
    assert.deepEqual(calls.revokes, []);
  });

  test('proactive: a transient refresh failure revokes nothing', async () => {
    const { calls } = await runProactive({ workspace: expired({ provider: 'linear' }), definitiveRevocation: false, refreshResult: blip });
    assert.deepEqual(calls.revokes, []);
  });

  test('proactive: a non-definitive failure that still removes the workspace keeps today\'s behaviour (no revoke)', async () => {
    // Documented divergence from the reactive path (LIN-3619 open question).
    // LIN-4672: with a READABLE record (LIN-4672 keeps the workspace only when nothing readable is stored).
    const { calls, session } = await runProactive({ workspace: expired({ provider: 'linear' }), definitiveRevocation: false, durableRecord: { refreshToken: 'R0', provider: 'linear' }, refreshResult: () => { throw new Error('rotate/save failed'); } });
    assert.equal(session.workspaces.length, 0);
    assert.deepEqual(calls.revokes, []);
  });

  test('reactive: a definitive revocation on a destructive provider removes the workspace and revokes', async () => {
    const { calls } = await runReactiveRevoked({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'linear' } });
    assert.deepEqual(calls.revokes, expectedRevoke);
  });

  test('LIN-4672 reactive: no readable durable record keeps the workspace and revokes nothing', async () => {
    const { calls, session } = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'linear' }, durableRecord: null });
    assert.equal(session.workspaces.length, 1);
    assert.deepEqual(calls.revokes, []);
    assert.deepEqual(calls.durableDeleteAlls, []);
  });

  test('reactive: a GitHub-family re-mint failure removes the workspace without revoking (deleteDurable=false)', async () => {
    const errorLog = console.error;
    console.error = () => {};
    let result;
    try {
      result = await runReactive({ workspace: { id: 'w-x', urlKey: 'acme', provider: 'github' }, remintError: new Error('installation token mint failed') });
    } finally {
      console.error = errorLog;
    }
    const { calls, session } = result;
    assert.equal(calls.remint, 1);
    assert.equal(session.workspaces.length, 0, 'the workspace is still removed');
    assert.deepEqual(calls.durableDeleteAlls, [], 'no durable delete on this arm');
    assert.deepEqual(calls.revokes, [], 'a re-mint failure is no evidence of revocation: nothing to revoke');
  });

  test('reactive: a non-destructive provider\'s revoked credential revokes nothing', async () => {
    const { calls } = await runReactive({
      workspace: { id: 'w-x', urlKey: 'acme', provider: 'jira' },
      durableRecord: { refreshToken: 'r' }, definitiveRevocation: true, refreshResult: revoked,
    });
    assert.deepEqual(calls.revokes, []);
  });
});

// ---------------------------------------------------------------------------
// Step 10 — the monitor's key
// ---------------------------------------------------------------------------

describe('LIN-1887 Step 10 — the refresh monitor keys on a stable log string', () => {
  test('the log line still carries the keyed prefix, and now names the provider so the monitor can filter to Jira', () => {
    // Per LIN-1579 the two discriminating signals for this ticket (a session
    // surviving past `expires_in`; a headless proxy call after expiry) are
    // ELAPSED-TIME and route to a named monitor, never a pre-merge gate. The
    // monitor keys on the LOG STRING, never on a line number — Step 1 edits the
    // function directly above it, so the number moves. This is the pin that
    // stops the key itself moving silently.
    assert.match(SERVER_SRC, /console\.log\(`Token refreshed for workspace \$\{workspace\.id\} \(provider=\$\{provider\}\)`\)/);
    // The keyed prefix must remain a contiguous substring — appending is safe,
    // interpolating INTO it is not.
    assert.ok(SERVER_SRC.includes('Token refreshed for workspace ${workspace.id}'));
  });

  test('a mislabelled durable record fails loudly rather than silently, so the credential-gate has a watchable signal too', async () => {
    const { refreshOwnerCredential, _resetInflightForTests } = await import('../../lib/workspace-token-refresh.js');
    _resetInflightForTests();
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
      const store = { async get() { return { provider: 'jira', refreshToken: 'JIRA-RT' }; } };
      const result = await refreshOwnerCredential({ ownerAccountId: 'a', urlKey: 'acme', provider: 'linear', store, refreshAccessToken: async () => { throw new Error('must not be called'); } });
      assert.equal(result, null);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1, 'the refusal must be observable, not a silent null');
    assert.match(warnings[0], /labelled jira in the linear partition/);
  });
});

// ---------------------------------------------------------------------------
// LIN-3775 — the 503 exits name the source and carry the log line's reference
// ---------------------------------------------------------------------------

describe('LIN-3775 — ensureValidToken (1380) and handleUnauthorizedError (2210) 503 pages', () => {
  const refOf = (calls, prefix) => {
    const log = calls.errorLogs.find((a) => String(a[0]).startsWith(prefix));
    assert.ok(log, `expected a console.error starting "${prefix}"`);
    const ref = String(log.at(-1)).match(/^\[ref ([0-9a-f]{8})\]$/)?.[1];
    assert.ok(ref, 'the last console.error argument is [ref <8 hex>]');
    return ref;
  };

  async function reactiveWith(workspace, handleTokenRefreshAndRetry) {
    const calls = freshCalls();
    const ctx = makeContext({ workspace, durableRecord: { refreshToken: 'RT', provider: workspace.provider }, calls });
    ctx.handleTokenRefreshAndRetry = handleTokenRefreshAndRetry;
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, send(p) { this.body = p; return this; } };
    const fn = vm.runInContext([
      handleWorkspaceRemovalSrc(),
      handleUnauthorizedErrorSrc(),
      sliceBetween('const REFRESH_EXCHANGES = {', '\n/**\n * Render the non-destructive'),
      sliceBetween('function sendRelinkNotice(workspace, res) {', '\n/**\n * Middleware to ensure access token is valid'),
      'handleUnauthorizedError',
    ].join('\n'), ctx);
    await fn(workspace, ctx.__session, 'team-1', { selectedAssignee: 'all', resolvedAssigneeName: null }, null, res);
    return { calls, res };
  }

  test('1380: a NETWORK refresh blip is a 503 naming Linear, no reconnect, same ref on page and log', async () => {
    const { calls, res } = await runProactive({
      workspace: expired({ provider: 'linear', name: 'Acme WS' }),
      refreshResult: () => { throw new TokenRefreshError('upstream 503', 'NETWORK'); },
    });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /Linear \(Acme WS\)/);
    assert.doesNotMatch(res.body, /[Rr]econnect|Go to settings/);
    assert.ok(res.body.includes(refOf(calls, 'Token refresh failed for workspace')));
  });

  test('2210: a refresh failure is a 503 that never offers reconnect, ref matches the log', async () => {
    const { calls, res } = await reactiveWith({ id: 'w-x', urlKey: 'acme', provider: 'linear', name: 'Acme WS' },
      async () => { throw new TokenRefreshError('upstream', 'NETWORK'); });
    assert.equal(res.statusCode, 503);
    assert.doesNotMatch(res.body, /[Rr]econnect|Go to settings/);
    assert.ok(res.body.includes(refOf(calls, 'Token refresh failed after 401')));
  });

  test('2210: a render-time auth failure on the active source offers the relink target', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'linear', name: 'Acme WS', activeBinding: { provider: 'linear', scope: 'org-1' } };
    const tag = { provider: 'linear', scope: 'org-1', connectionId: 'c' };
    const { calls, res } = await reactiveWith(workspace,
      async () => { throw Object.assign(new Error('Bad credentials'), { status: 401, binding: tag }); });
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /HTTP 401/);
    assert.match(res.body, /Linear \(Acme WS\)/);
    assert.ok(res.body.includes(refOf(calls, 'Token refresh failed after 401')));
    assert.match(res.body, /[Rr]econnect/);
  });

  test('2210: a render-time plain Error is "internal" with no reconnect', async () => {
    const { res } = await reactiveWith({ id: 'w-x', urlKey: 'acme', provider: 'linear', name: 'Acme WS' },
      async () => { throw new Error('boom'); });
    assert.equal(res.statusCode, 503);
    assert.doesNotMatch(res.body, /[Rr]econnect|Go to settings/);
  });

  test('2210: a tagged legacy secondary GitHub 401 names GitHub and offers settings', async () => {
    const workspace = { id: 'w-x', urlKey: 'acme', provider: 'linear', name: 'Acme WS', activeBinding: { provider: 'linear', scope: 'org-1' } };
    const tag = { provider: 'github', scope: 'o/r', connectionId: null };
    const { res } = await reactiveWith(workspace,
      async () => { throw Object.assign(new Error('Bad credentials'), { status: 401, binding: tag }); });
    assert.match(res.body, /GitHub Issues \(o\/r\)/);
    assert.match(res.body, /href="\/workspace\/acme\/settings\/sources"/);
  });
});
