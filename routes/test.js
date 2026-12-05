/**
 * Test-only routes for Playwright E2E tests.
 *
 * Allows tests to bypass OAuth and use predictable mock data.
 * Only mounted when NODE_ENV === 'test'.
 */
import express, { Router } from 'express';
import { personMint } from '../lib/stage-writes.js';
import { BLIND_READ_KIND } from '../lib/prompts/blind-read-words.js';
import { STAGE_KINDS } from '../lib/prompts/stage-kinds.js';
import { REVIEW_JUDGEMENT, CLOSE_OUT_STAGE } from '../lib/records/words.js';
import { createRecordWrites } from '../lib/records/writes.js';
import { isTerminalState } from '../lib/providers/state-map.js';
import { longQuestion, findingNotes } from '../lib/sample-data/question-workload.js';
import { pinVerdictToHeads } from '../lib/change-records.js';
import crypto from 'crypto';
import { getWorkspaceByUrlKey } from '../lib/workspace.js';
import { RUNNER_GRANTS } from '../lib/proxy-scopes.js';
import { isValidFeatureKey, isValidWorkspaceFeatureKey } from '../lib/feature-defaults.js';
import { setWorkspaceFeature } from '../lib/workspace-preferences.js';
import { getProvider } from '../lib/providers/registry.js';
import { defaultLocalSeed, LOCAL_WORKSPACE_URL_KEY } from '../tests/fixtures/local-harness.js';
// Importing the GitHub provider module self-registers it under 'github' (see
// registry.js lifecycle), so the read seam can resolve a `provider: 'github'`
// workspace. The fake client backs the E2E with no network/auth (LIN-178).
import '../lib/providers/github/index.js';
import { createFakeGitHubClient } from '../lib/providers/github/fake-client.js';
import { defaultGitHubSeed, GITHUB_WORKSPACE_URL_KEY, GITHUB_REPO } from '../tests/fixtures/github-harness.js';
// Same self-registration for the GitHub Projects v2 provider (LIN-560): importing
// it registers 'github-projects' so the read seam can resolve a board-backed
// workspace, and its fake GraphQL client backs the E2E with no network/auth.
import '../lib/providers/github-projects/index.js';
import { createFakeGitHubProjectsClient } from '../lib/providers/github-projects/fake-client.js';
import { defaultGitHubProjectsSeed, GITHUB_PROJECTS_WORKSPACE_URL_KEY, GITHUB_PROJECTS_BOARD } from '../tests/fixtures/github-projects-harness.js';
// Same self-registration for the Jira Cloud provider (LIN-1885, Phase 1 of
// LIN-275): importing it registers 'jira' so the read seam can resolve a
// Jira-backed workspace, and its fake REST client backs the E2E with no
// network/auth (never live Jira).
import '../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../lib/providers/jira/fake-client.js';
import { defaultJiraSeed, JIRA_WORKSPACE_URL_KEY, JIRA_SITE } from '../tests/fixtures/jira-harness.js';
import { establishAccount } from '../lib/account-session.js';
import { respondToAccountConflict } from '../lib/account-conflict.js';
import { convertToConnectionBacked, isConnectionBacked } from '../lib/connection-credential.js';
import { sealCredential } from '../lib/credential-envelope.js';
import { unitIdForBinding, isJiraBasicCredential } from '../lib/connection-binding.js';
import { primeFailOpenPrStatus, clearFailOpenPrStatus } from '../lib/github-pr-status.js';
import { primePrStateCache, clearPrStateCache, prStateUpstreamFetchCount } from './dashboard.js';
import { setLinearFetchImpl } from '../lib/linear-fetch.js';
import { harbourModelChanges } from '../lib/model-routing.js';

// LIN-3798: the e2e server's Linear transport. `/test/set-session` workspaces carry
// the fake `test-token`, and any Linear read the mock short-circuits miss (the
// dispatch referent guard, lib/dispatch-referent-guard.js, on every dispatch that
// names an issue) sent it to api.linear.app, which answers it unauthenticated. That
// round trip is a live call from the tests, and its latency kept a test's enqueue in
// flight past the next test's /test/clear-dispatch-queue, so the stray row landed in
// the cleared partition. This answers `test-token` in-process with the same 401, so
// every caller sees what it saw before, with no network. Other tokens pass through.
// The unit suite's equivalent is tests/fixtures/hermetic-linear.js (LIN-1880).
const LINEAR_UNAUTHENTICATED_BODY = JSON.stringify({
  errors: [{
    message: 'Authentication required, not authenticated',
    extensions: { type: 'authentication error', code: 'AUTHENTICATION_ERROR', userError: true }
  }]
});

export function installTestTokenLinearTransport({ setImpl = setLinearFetchImpl, passThrough = (url, options) => globalThis.fetch(url, options) } = {}) {
  setImpl(async (url, options = {}) => {
    if (new Headers(options.headers).get('authorization') === 'test-token') {
      return new Response(LINEAR_UNAUTHENTICATED_BODY, { status: 401, headers: { 'content-type': 'application/json' } });
    }
    return passThrough(url, options);
  });
}

// A stable UUID-shaped id derived from a urlKey (sha1, version/variant bits set).
// Shared by /test/set-local-session (LIN-3383) and /test/set-session (LIN-3798):
// the workspace id keys the owner edge, so each partition's urlKey needs its own.
// The hash prefix stays `local-workspace:` so existing local ids are unchanged.
const uuidForUrlKey = (key) => {
  const h = crypto.createHash('sha1').update(`local-workspace:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// The stand-in OpenRouter key every seam that turns AI on puts on the session (set-session, set-local-session and
// LIN-4637's set-openrouter-key). It never reaches OpenRouter: the specs that need AI stub or mock the stream.
const TEST_OPENROUTER_KEY = 'test-openrouter-key';

/**
 * Create test routes with required dependencies.
 * @param {Object} options
 * @param {Object} options.dispatchQueueStore - Dispatch queue store
 * @param {Object} options.dispatchTokenStore - Dispatch token store
 * @param {Object} options.workspaceHaltStore - Workspace halt store (LIN-2994/LIN-3026 test isolation)
 * @param {Object} options.freeTierStore - Free tier usage store
 * @param {Object} options.userPreferencesStore - User preferences store
 * @param {Object} options.proxyTokenStore - Proxy token store
 * @param {Object} options.proxyEventStore - Proxy event store
 * @param {Object} options.agentStatusStore - Agent status store
 * @param {Object} options.localStore - Local provider's issue/project store (LIN-356)
 * @param {Function} options.getWorkspaceAccessToken - Function to look up workspace access token
 * @param {Object} options.dispatchHistoryCollection - Raw dispatch-history collection (LIN-3002: /kpis aggregation-failure fault injection)
 * @param {Object} options.proxyEventsCollection - Raw proxy-events collection (LIN-3002: /kpis aggregation-failure fault injection)
 * @param {Function} options.resetKpiCache - Resets lib/kpi-page.js's cache (LIN-3002; server.js wires it)
 * @param {Function} [options.clearWorkspaceKpis] - `(urlKey) => void`: drops one workspace's cached KPIs page read
 *   (lib/workspace-kpis-cache.js, LIN-4201), so a seam that rewrites the rollup is seen on the next load
 * @param {Object|null} [options.emailTransport] - The capture email transport (LIN-1892), or null when email sign-in isn't in capture mode
 * @param {Object|null} [options.commentDedupe] - In-process comment dedupe cache (LIN-3198 reset seam), or null when not wired
 * @param {Object|null} [options.taskModeStore] - Task-mode event store (LIN-2942), for /test/clear-task-mode-events
 * @returns {Router} Express router
 */
export function createTestRoutes({ dispatchQueueStore, dispatchTokenStore, freeTierStore, userPreferencesStore, workspacePreferencesStore, modelRoutingStore = null, customPromptsStore, collectiveCharactersStore, collectivePresetsStore, dispatchPresetsStore, proxyTokenStore, proxyEventStore, agentStatusStore, observationSessionsStore, sessionsFeedCache, runSummaryCacheStore, sessionSummaryCacheStore, reportHistoryStore, shipBiscuitHistoryStore, savedChatStore, localStore, recordsStore = null, getWorkspaceAccessToken, accountStore, accountWorkspaceStore, ownerCredentialStore, connectionStore, clearWorkspaceIssuesMemo, resetKeyState = null, observerStateStore, dispatchHistoryCollection, proxyEventsCollection, resetKpiCache, workspaceHaltStore, emailTransport = null, commentDedupe = null, taskModeStore = null, taskShareCollection = null, kpiDailyRollupCollection = null, clearWorkspaceKpis = () => {}, workspaceStore = null }) {
  const router = Router();

  // ── Connection-backed fixture variants (LIN-3124 PR3 checkpoint F, T27) ────
  // The four fixture writers below (local `extraBindings`, github,
  // github-projects, jira) default to the LEGACY session-carried shape, byte-
  // identical to before the cutover. `connectionBacked: true` (body or query)
  // runs the REAL phase-B converter on the session-resident workspace after
  // establishAccount, exactly as a live seam does, so an e2e spec can drive a
  // connection-backed binding through the stubbed providers: the binding
  // becomes {provider, scope, connectionId}, the credential lives on the
  // Connection row, and every read is served by hydration. Explicitly opted in
  // (`writesEnabled: true`), so the fixture ignores CONNECTION_BACKED_WRITES.
  const wantsConnectionBacked = (req) =>
    (req.body && req.body.connectionBacked === true) || req.query.connectionBacked === 'true';
  const convertFixtureBinding = (req, workspaceId, binding, refreshToken) => convertToConnectionBacked({
    connectionStore, ownerCredentialStore, session: req.session, accountId: req.session.accountId,
    workspaceId, provider: binding.provider, scope: binding.scope, credentials: binding.credentials,
    refreshToken, prior: 'none', writesEnabled: true,
  });

  // LIN-4663 (decision-15b9423e): a Jira Basic binding is only ever connection-backed. A session holding a legacy
  // Basic token is not live (lib/session-codec.js drops it), and the real Basic link seam lands connection-backed or
  // fails, so every Basic fixture converts its binding the same way. A Basic seed starts the seeded (account, site)
  // Connection over: an earlier seed may have left an OAuth grant there that still names a workspace as a referent
  // (this key's, or another seed's that ran in the same browser context and so on the same account), and a Basic link
  // never overwrites a referenced OAuth grant (LIN-4663 trap 1, the production rule). Test-only: production refuses.
  const convertJiraBasicFixture = async (req, workspaceId, urlKey, binding) => {
    const unitId = unitIdForBinding(binding);
    if (unitId && req.session.accountId) {
      await connectionStore?.deleteConnection?.(`${req.session.accountId}::jira::${unitId}`);
    }
    const conversion = await convertFixtureBinding(req, workspaceId, binding);
    if (!conversion.connectionBacked) throw new Error('jira Basic fixture did not convert');
    return conversion;
  };

  // ── Unreadable stored credentials (LIN-4672) ───────────────────────────────
  // LIN-4661 seals every stored provider secret to its place; one that does not open reads ABSENT. `credentialUnreadable`
  // (body or query) leaves the stored credential exactly as a key or storage fault would: the secret fields are
  // replaced with an envelope sealed for ANOTHER record, so the stores really read them as absent. Every home the
  // shape has is planted: the Connection's `credentials.token` and the connection-keyed record when connection-backed,
  // the owner record when legacy. Planted through the sealing helper, never by writing a bad string by hand. A row
  // that does not exist is left absent (that is the "absent" state).
  const wantsUnreadable = (req) =>
    (req.body && req.body.credentialUnreadable === true) || req.query.credentialUnreadable === 'true';
  // A secret sealed for a place that is not the one it is stored in: it does not open there (lib/credential-envelope.js
  // binds collection, id and field), so every store reads it as absent. The place named is invented, never a real one.
  const sealedElsewhere = () => sealCredential('sealed-for-another-place', { collection: 'elsewhere', id: 'another-record', field: 'another-field' });
  // The Connection's credentials are replaced as a whole (`credentials` is the bag the converter was given), so this file
  // names no secret path: the session-codec census (tests/unit/lin-4660-session-codec-census.test.js) allows that
  // spelling to the stores alone.
  const plantUnreadableCredentials = async ({ ownerAccountId, urlKey, provider, connectionId = null, credentials = {} }) => {
    const ownerSecrets = { token: sealedElsewhere(), refreshToken: sealedElsewhere() };
    if (connectionId) {
      await connectionStore.collection.updateOne({ _id: connectionId }, { $set: { credentials: { ...credentials, token: sealedElsewhere() } } });
      await ownerCredentialStore.collection.updateOne({ _id: connectionId }, { $set: ownerSecrets });
    } else {
      await ownerCredentialStore.collection.updateOne({ _id: ownerCredentialStore._id(ownerAccountId, urlKey, provider) }, { $set: ownerSecrets });
    }
  };

  // T27: the binding SHAPES of this session (never a credential value), so a
  // spec can assert connection-backed vs legacy without reading the session.
  router.get('/test/session-bindings', (req, res) => {
    res.json({
      accountId: req.session.accountId || null,
      workspaces: (req.session.workspaces || []).map(w => ({
        urlKey: w.urlKey,
        activeBinding: w.activeBinding || null,
        hasScalarMirror: w.accessToken !== undefined || w.credentials !== undefined,
        bindings: (w.bindings || []).map(b => ({
          provider: b.provider,
          scope: b.scope,
          connectionId: isConnectionBacked(b) ? b.connectionId : null,
          hasCredentials: b.credentials !== undefined,
        })),
      })),
    });
  });

  // ── Mock Yap server (LIN-450) ─────────────────────────────────────────────
  // A tiny in-memory stand-in for the Yap chat server so the Collective live
  // view can be exercised deterministically in e2e without real network egress.
  // Enabled by pointing YAP_BASE_URL at `http://localhost:PORT/test/yap`
  // (see playwright.config.js). say→poll round-trips through a per-channel ring.
  const yapBuffers = new Map(); // channel -> { messages: [], nextId }
  const yapChannel = (name) => {
    if (!yapBuffers.has(name)) yapBuffers.set(name, { messages: [], nextId: 1 });
    return yapBuffers.get(name);
  };
  router.post('/test/yap/api/join', (req, res) => {
    const buf = yapChannel(req.body?.channel || '#test');
    res.json({ recent: buf.messages.slice(-50), cursor: buf.nextId - 1 });
  });
  router.post('/test/yap/api/say', (req, res) => {
    // Mirror real Yap: the say request carries `message`, but stored/polled
    // messages expose the body as `text`.
    const { channel = '#test', nick = 'anon', message = '', type } = req.body || {};
    const buf = yapChannel(channel);
    const id = buf.nextId++;
    const entry = { id, channel, nick, text: message, type: type || 'message', timestamp: Date.now() };
    buf.messages.push(entry);
    res.json({ id, timestamp: entry.timestamp });
  });
  router.post('/test/yap/api/poll', (req, res) => {
    const { channel = '#test', since_id = 0 } = req.body || {};
    const buf = yapChannel(channel);
    const messages = buf.messages.filter(m => m.id > since_id);
    res.json({ messages, mentions: [], cursor: buf.nextId - 1, truncated: false });
  });
  router.post('/test/yap/api/history', (req, res) => {
    const buf = yapChannel(req.body?.channel || '#test');
    const limit = req.body?.limit;
    res.json({ messages: limit ? buf.messages.slice(-limit) : buf.messages });
  });
  router.get('/test/yap/clear', (req, res) => { yapBuffers.clear(); res.send('ok'); });

  // ── Mock Atlassian OAuth token/accessible-resources endpoints (LIN-2001) ───
  // In-process stand-ins for the two direct-`fetch` calls
  // `lib/providers/jira/oauth.js` makes to Atlassian during the OAuth 3LO
  // callback (`postJiraToken`'s POST, `fetchJiraAccessibleResources`'s GET) —
  // same idiom as the Yap block above, enabled by pointing the new
  // JIRA_OAUTH_TEST_BASE env var at `http://localhost:PORT/test/atlassian`
  // (see playwright.config.js). Both are stateless canned responses: in
  // production the token endpoint and the accessible-resources endpoint live
  // on two DIFFERENT hosts with two DIFFERENT path shapes, but the fake only
  // needs its two path SUFFIXES to stay distinct, which one shared base
  // achieves for free. No `myself`/REST-gateway fake is needed here — the
  // identity lookup and the post-redirect dashboard reads both resolve
  // through the Jira `clientFactory` seam below, to the sign-in cloud's own
  // fake once a spec seeds it with /test/seed-jira-sign-in (LIN-4637).
  const JIRA_OAUTH_TEST_CLOUD_ID = 'test-oauth-cloud-id';
  router.post('/test/atlassian/oauth/token', (req, res) => {
    res.json({ access_token: 'fake-oauth-access-token', refresh_token: 'fake-oauth-refresh-token', expires_in: 3600 });
  });
  router.get('/test/atlassian/oauth/token/accessible-resources', (req, res) => {
    res.json([{ id: JIRA_OAUTH_TEST_CLOUD_ID, url: JIRA_SITE, name: 'Acme' }]);
  });

  // LIN-3849: run controls need a live Claude Code runner key or Simple Dispatcher key, so e2e specs
  // that exercise them seed one through the SAME mint path production uses
  // (mintGrantBootstrap, then the bootstrap's one exchange for the working token).
  // `want === false` clears both stores for the workspace, so a spec that asserts
  // "no key" cannot inherit one a previous spec minted on the same per-worker urlKey.
  //
  // `claimOwner` (the seed routes pass it, /test/create-runner-key does not) makes the
  // session account the workspace's owner first, as a fresh-id seed already is. A
  // per-worker urlKey keeps its workspace id across specs, so an earlier spec that
  // left the owner edge 'foreign' would otherwise refuse this mint (GRANT_OWNER_ONLY)
  // and, worse, hide the owner-only set-up rung from a spec that asks for it.
  async function seedRunnerKey({ urlKey, workspaceId, ownerAccountId, want, claimOwner = false, queueToken = false, keepQueueTokens = false }) {
    await proxyTokenStore.clear(urlKey);
    // A spec that made a Simple Dispatcher key BEFORE seeding (consumer-API specs) keeps it.
    if (!keepQueueTokens) await dispatchTokenStore.clear(urlKey);
    if (claimOwner && ownerAccountId) {
      const edges = accountWorkspaceStore.collection;
      await edges.updateMany({ workspaceId }, { $set: { role: null } });
      const existing = await edges.findOne({ accountId: ownerAccountId, workspaceId });
      if (existing) await edges.updateOne({ _id: existing._id }, { $set: { role: 'owner' } });
      else await edges.insertOne({ _id: crypto.randomUUID(), accountId: ownerAccountId, workspaceId, createdAt: new Date(), role: 'owner' });
    }
    // `queueToken` gives run controls through the other half of the rule (a live
    // Simple Dispatcher key) WITHOUT a runner credential. A runner key counts as "someone is
    // listening" for 20 minutes (lib/consumer-poll-warning.js), so a spec that
    // asserts the "nothing is listening" warning uses this instead.
    if (queueToken) {
      const { tokenId } = await dispatchTokenStore.createToken(urlKey, 'e2e Simple Dispatcher key');
      return { tokenId };
    }
    if (!want) return null;
    const bootstrap = await proxyTokenStore.mintGrantBootstrap({
      ...personMint(), urlKey, workspaceId, ownerAccountId, grants: RUNNER_GRANTS, label: 'e2e runner key'
    });
    const working = await proxyTokenStore.exchangeBootstrapToken(bootstrap.token);
    if (!working) throw new Error('runner key exchange failed');
    return { tokenId: working.tokenId };
  }

  // LIN-4168: every seed seam calls the one per-key reset (lib/key-state.js), once per workspace it puts in the session.
  // A seam calls it after its seeding and before its session save (or return), so a refill reads the new seed (LIN-4110).
  // A throwing clear propagates to the seam, which answers 500 (loud); a refill that fails never fails the seam.
  async function resetSessionKeys(req) {
    if (!resetKeyState) return;
    for (const ws of req.session.workspaces || []) {
      await resetKeyState({ urlKey: ws.urlKey, workspace: ws, accountId: req.session.accountId ?? null });
    }
  }

  // Endpoint to set a test session without going through OAuth flow
  // Query parameters:
  //   ?tokenExpired=true        - Set token expiry in the past
  //   ?noRefreshToken=true      - Omit refresh token
  //   ?connectionBacked=true    - (LIN-4672) the first workspace's Linear binding is connection-backed (the default shape
  //                               since LIN-3124): the credential lives on a Connection, not on the session
  //   ?credentialUnreadable=true - (LIN-4672) the stored credential reads absent: sealed for another place (see above).
  //                               With `tokenExpired=true` for the legacy shape, whose session copy still works until it expires
  //   ?multiWorkspace=true      - Set up 2 workspaces
  //   ?maxWorkspaces=true       - Set up 10 workspaces (at limit)
  //   ?openRouterConnected=true - Set up OpenRouter API key in session
  //   ?freeTierEnabled=true     - Simulate free tier mode (no OAuth, no env key)
  //   ?linearUser=<id>          - (LIN-4701) the Linear identity to sign in as, instead of the shared
  //                               'test-linear-user-id', so a spec can bind its workspace to its own account
  //   ?registry=true            - (LIN-4701) write the first workspace's urlKey registry row, as the real Linear link
  //                               seams do, so the account restore can rebuild it on another device
  //   ?urlKey=<workspace>       - Per-worker urlKey for the FIRST workspace
  //                               (LIN-625 S1). Defaults to 'test-workspace' for
  //                               back-compat. The multiWorkspace / maxWorkspaces
  //                               branches derive their sibling keys from the
  //                               per-worker suffix carried by this key (LIN-628),
  //                               so every workspace in the session is partition-
  //                               distinct per worker once workers>1 (S3); without
  //                               a `-wN` suffix the siblings stay second-workspace
  //                               / workspace-N, keeping the default byte-identical.
  router.get('/test/set-session', async (req, res) => {
    const { tokenExpired, noRefreshToken, multiWorkspace, maxWorkspaces, openRouterConnected, freeTierEnabled, features, swimSample, shipSample, patMode, noLinearUser, proxyDefault } = req.query
    const linearConnectionBacked = req.query.connectionBacked === 'true'
    // Per-worker key for the first workspace; same `?urlKey=` interface the
    // teardown endpoints already use, with the identical 'test-workspace' default.
    const singleUrlKey = req.query.urlKey || 'test-workspace'
    // The per-worker discriminator (`-w<parallelIndex>`, set by the workerUrlKey
    // fixture) that the multi-workspace siblings inherit so they don't collide
    // across parallel workers. Empty for the bare 'test-workspace' default or any
    // custom key, so the multiWorkspace / maxWorkspaces output is unchanged then.
    const workerSuffix = (singleUrlKey.match(/-w\d+$/) || [''])[0]

    // Base workspace configuration - IDs must be valid UUIDs to pass validation.
    // LIN-1524: no `refreshToken` field — Linear session workspaces never carry
    // one anymore. `noRefreshToken` now controls whether a durable record gets
    // seeded (below, once accountId is known), not a session-side field.
    const createWorkspace = (id, name, urlKey) => ({
      id,
      name,
      urlKey,
      accessToken: 'test-token',
      tokenExpiresAt: tokenExpired
        ? Date.now() - (60 * 60 * 1000)  // 1 hour in the past
        : Date.now() + (24 * 60 * 60 * 1000),  // 24 hours from now
      addedAt: Date.now()
    })

    // Test UUIDs (valid format for workspace validation)
    const TEST_UUID_1 = '11111111-1111-1111-1111-111111111111'
    const TEST_UUID_2 = '22222222-2222-2222-2222-222222222222'
    // LIN-3798: the workspace id keys the owner edge (/test/set-workspace-ownership,
    // the LIN-3383 owner-only enqueue gate), so a per-worker urlKey gets its OWN
    // deterministic id, as /test/set-local-session already does. One shared id let a
    // spec that seeds 'foreign' on its worker's key take ownership from every other
    // worker for that window, and a parallel collective fan-out came back
    // RUNNER_OWNER_ONLY. A fixed default key keeps its fixed id.
    const workspaceIdFor = (fixedId, urlKey, defaultUrlKey) =>
      urlKey === defaultUrlKey ? fixedId : uuidForUrlKey(urlKey)

    let workspaces
    if (maxWorkspaces) {
      // Create 10 workspaces (at the limit) with valid UUIDs
      workspaces = Array.from({ length: 10 }, (_, i) =>
        createWorkspace(
          workspaceIdFor(
            `${i}${i}${i}${i}${i}${i}${i}${i}-${i}${i}${i}${i}-${i}${i}${i}${i}-${i}${i}${i}${i}-${i}${i}${i}${i}${i}${i}${i}${i}${i}${i}${i}${i}`,
            `workspace-${i}${workerSuffix}`,
            `workspace-${i}`
          ),
          `Workspace ${i}`,
          `workspace-${i}${workerSuffix}`
        )
      )
    } else if (multiWorkspace) {
      // Create 2 workspaces for switching tests. The first uses the per-worker
      // key verbatim; the second inherits the same worker suffix (LIN-628).
      const secondUrlKey = `second-workspace${workerSuffix}`
      workspaces = [
        createWorkspace(workspaceIdFor(TEST_UUID_1, singleUrlKey, 'test-workspace'), 'Test Workspace', singleUrlKey),
        createWorkspace(workspaceIdFor(TEST_UUID_2, secondUrlKey, 'second-workspace'), 'Second Workspace', secondUrlKey)
      ]
    } else {
      // Default: single workspace (urlKey is per-worker-aware; LIN-625 S1)
      workspaces = [
        createWorkspace(workspaceIdFor(TEST_UUID_1, singleUrlKey, 'test-workspace'), 'Test Workspace', singleUrlKey)
      ]
    }

    // PAT mode: mark first workspace as personal access token. No durable
    // record follows (LIN-1524 close-out Finding #3: PAT gets none, by design
    // — a PAT has no refresh_token to persist).
    if (patMode) {
      workspaces[0].isPAT = true;
      workspaces[0].tokenExpiresAt = Number.MAX_SAFE_INTEGER;
    }

    req.session.workspaces = workspaces
    req.session.activeWorkspaceId = workspaces[0].id
    // `noLinearUser` simulates a session with no user identity (local/GitHub App
    // link path), so specs can exercise the "saved chats unavailable" boundary
    // (LIN-1008). Default establishes an account below, so existing specs are
    // unchanged. Also clears any pre-existing `accountId` (LIN-1353) — a prior
    // `/test/set-session` in the same test session (e.g. a beforeEach chain) may
    // have already established one, and the saved-chat/prompt gates key on
    // `accountId`; leaving a stale accountId behind would make "no identity at
    // all" unfalsifiable. The flag name is retained even though it only clears
    // `accountId` now — it is consumed by test-routes-account-fixtures.test.js
    // and tests/e2e/task-chat.spec.js.
    if (noLinearUser) {
      delete req.session.accountId
    }

    // LIN-1329 fixture re-point (Q4): establish a REAL accountId through the
    // production seam rather than fabricating one, so specs exercising
    // session.accountId run against the same code path production does. Bound
    // to the first workspace only; a real Linear sign-in would bind every
    // workspace the human belongs to, but one binding is enough to prove the
    // fixture goes through the real seam. Skipped for `noLinearUser` (mirrors
    // having no identity to link).
    if (!noLinearUser) {
      const linearUser = typeof req.query.linearUser === 'string' && req.query.linearUser ? req.query.linearUser : 'test-linear-user-id'
      await establishAccount(req.session, accountStore, accountWorkspaceStore, 'linear', linearUser, {}, workspaces[0].id)
      if (req.query.registry === 'true' && workspaceStore) {
        await workspaceStore.registerWorkspace({ id: workspaces[0].id, urlKey: workspaces[0].urlKey, provider: 'linear' })
      }
      // LIN-3849: `?runnerKey=1` mints a live runner key for the first workspace
      // (the owner is the session account); `?runnerKey=0` clears every key.
      // Omitted leaves the stores alone.
      const runnerKeyParam = req.query.runnerKey
      if (runnerKeyParam !== undefined) {
        await seedRunnerKey({
          urlKey: workspaces[0].urlKey,
          workspaceId: workspaces[0].id,
          ownerAccountId: req.session.accountId,
          want: runnerKeyParam === '1' || runnerKeyParam === 'true',
          claimOwner: true,
          keepQueueTokens: req.query.keepQueueTokens === '1'
        })
      }
    }

    // LIN-1524: seed a durable record for every non-PAT Linear workspace,
    // mirroring what a real OAuth connection would have written durably —
    // `noRefreshToken` now controls whether that durable record exists
    // (previously a session-side field), so ensureValidToken's durable-store
    // refresh path has something to find when a spec drives `tokenExpired`.
    // Skipped for `noLinearUser` (no accountId to key on) and any `isPAT`
    // workspace (close-out Finding #3: PAT gets no durable record, by design).
    if (!noLinearUser && !noRefreshToken && ownerCredentialStore) {
      for (const ws of workspaces) {
        if (ws.isPAT) continue
        // LIN-4672: a connection-backed first workspace keeps its credential on a Connection (written below), not here.
        if (linearConnectionBacked && ws === workspaces[0]) continue
        await ownerCredentialStore.put(req.session.accountId, ws.urlKey, {
          provider: 'linear',
          scope: ws.id,
          token: ws.accessToken,
          refreshToken: 'test-refresh-token',
          tokenExpiresAt: ws.tokenExpiresAt
        })
      }
    }

    // LIN-4672: the connection-backed Linear shape, and the unreadable stored credential, for the first workspace.
    // `convertToConnectionBacked` is the production converter (as the Jira and GitHub fixtures use it): the binding
    // becomes {provider, scope, connectionId}, the credential moves to a Connection row and a connection-keyed record,
    // and the workspace carries no scalar mirror. `noRefreshToken` then means no connection-keyed record.
    if (!noLinearUser && !workspaces[0].isPAT && (linearConnectionBacked || wantsUnreadable(req))) {
      const first = workspaces[0]
      let connectionId = null
      let credentials = {}
      if (linearConnectionBacked) {
        // The binding is a literal, as the Jira and GitHub fixtures build theirs; the converter takes it from here.
        credentials = { token: first.accessToken, tokenExpiresAt: first.tokenExpiresAt }
        first.provider = 'linear'
        first.bindings = [{ provider: 'linear', scope: first.id, credentials }]
        const conversion = await convertToConnectionBacked({
          connectionStore, ownerCredentialStore, session: req.session, accountId: req.session.accountId,
          workspaceId: first.id, provider: 'linear', scope: first.id, credentials,
          refreshToken: noRefreshToken ? undefined : 'test-refresh-token', prior: 'none', writesEnabled: true,
        })
        if (!conversion.connectionBacked) throw new Error('connection-backed linear fixture did not convert')
        connectionId = conversion.connectionId
      }
      if (wantsUnreadable(req)) {
        await plantUnreadableCredentials({ ownerAccountId: req.session.accountId, urlKey: first.urlKey, provider: 'linear', connectionId, credentials })
      }
    }

    // Set or clear OpenRouter API key in session based on flag
    if (openRouterConnected) {
      req.session.openRouterApiKey = TEST_OPENROUTER_KEY
    } else {
      delete req.session.openRouterApiKey
    }

    // Set free tier mode flag in session for testing
    if (freeTierEnabled) {
      req.session.freeTierEnabled = true
    } else {
      delete req.session.freeTierEnabled
    }

    // Set feature flags in session for testing (JSON string of overrides)
    // Validate each key against the whitelist to prevent arbitrary session injection
    if (features) {
      try {
        const parsed = JSON.parse(features)
        const validated = {}
        for (const [key, value] of Object.entries(parsed)) {
          if (isValidFeatureKey(key)) {
            validated[key] = value
          }
        }
        req.session.features = validated
      } catch {
        // Ignore invalid JSON
      }
    }

    // LIN-2944 P3: the +proxy toggle's durable default lives in the session
    // (`proxyDefault`); this seam sets it explicitly so specs can run with the
    // toggle ON or OFF without touching localStorage. Absent leaves it unset
    // (server renders active, per unset-means-on).
    if (proxyDefault !== undefined) {
      req.session.proxyDefault = proxyDefault === 'true' || proxyDefault === true
    }

    // Set swim sample data flag for swim page testing/screenshots
    if (swimSample) {
      req.session.swimSample = true
    } else {
      delete req.session.swimSample
    }

    // Dense ship sample (8 projects, 6 WIP, ~36 cards) for stress-testing the
    // Ship view's layout at realistic density.
    if (shipSample) {
      req.session.shipSample = true
    } else {
      delete req.session.shipSample
    }

    try {
      await resetSessionKeys(req)
    } catch (err) {
      return res.status(500).send(`key reset failed: ${err.message}`)
    }

    // Explicitly save session before responding to ensure it's persisted
    req.session.save((err) => {
      if (err) {
        res.status(500).send('session error')
      } else {
        res.send('ok')
      }
    })
  })

  // LIN-2285 close-out ledger item 2: no E2E coverage exists for the
  // account-merge confirm flow at all (409 offer -> confirm -> redirect).
  // This fixture builds the exact LIN-2285 acceptance scenario — B merged
  // into A before the session starts, a third account C signs in with B's
  // identity and gets offered a merge against the CANONICAL absorber A, not
  // the raw merged id — through the real production seams: `establishAccount`
  // for every identity and the real `respondToAccountConflict` responder for
  // the offer (same function `routes/auth.js` calls on a live conflict). The
  // confirm step itself is deliberately NOT reimplemented here — the spec
  // submits the real `POST /auth/merge/confirm` form the response renders.
  router.get('/test/set-merge-conflict-session', async (req, res) => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const baseUrlKey = req.query.urlKey || 'merge-conflict';

    const workspaceFor = (label) => ({
      id: crypto.randomUUID(),
      name: `Merge ${label}`,
      urlKey: `${baseUrlKey}-${label}-${suffix}`,
      accessToken: 'test-token',
      tokenExpiresAt: Date.now() + (24 * 60 * 60 * 1000),
      addedAt: Date.now()
    });

    const wsA = workspaceFor('a');
    const wsB = workspaceFor('b');
    const wsC = workspaceFor('c');

    // A (the canonical absorber) and B (merged into A) are set up on their
    // own throwaway sessions, entirely before this request's own session
    // exists — mirroring "B merged into A before this session ever starts".
    const aResult = await establishAccount({}, accountStore, accountWorkspaceStore, 'linear', `test-merge-a-${suffix}`, {}, wsA.id);
    const bSession = {};
    const bResult = await establishAccount(bSession, accountStore, accountWorkspaceStore, 'linear', `test-merge-b-${suffix}`, {}, wsB.id);
    const merged = await accountStore.mergeAccounts(aResult.accountId, bResult.accountId, { accountWorkspaceStore });
    if (!merged.ok) {
      return res.status(500).send(`fixture setup failed: merge (${merged.reason})`);
    }

    // A THIRD, unrelated account C mints via THIS session.
    req.session.workspaces = [wsC];
    req.session.activeWorkspaceId = wsC.id;
    const cResult = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'linear', `test-merge-c-${suffix}`, {}, wsC.id);
    if (!cResult.ok) {
      return res.status(500).send('fixture setup failed: mint C');
    }

    // Same session signs in with B's identity — B is already merged into A.
    // A genuine conflict: C is a distinct canonical account from A.
    const established = await establishAccount(req.session, accountStore, accountWorkspaceStore, 'linear', `test-merge-b-${suffix}`, {}, wsB.id);
    if (established.ok || !established.conflict) {
      return res.status(500).send('fixture setup failed: expected a conflict, got ' + JSON.stringify(established));
    }

    try {
      await resetSessionKeys(req);
    } catch (err) {
      return res.status(500).send(`key reset failed: ${err.message}`);
    }

    return respondToAccountConflict({
      req,
      res,
      established,
      workspace: wsB,
      refreshToken: null,
      mode: 'new',
      returnUrlKey: wsB.urlKey,
      identityLabel: 'Linear',
      reauthUrl: '/auth/linear',
      provider: 'linear',
    });
  });

  // LIN-1892 (email magic-link sign-in): the newest captured sign-in email for
  // `?to=` (case-insensitive), from the capture transport the Playwright server
  // runs (see playwright.config.js). Nothing is ever sent; 404 when there is no
  // capture transport or no message for that address.
  router.get('/test/email-outbox', (req, res) => {
    const message = emailTransport?.lastMessageTo?.(String(req.query.to || ''));
    if (!message) return res.status(404).json({ error: 'no captured email for that address' });
    res.json({ to: message.to, subject: message.subject, text: message.text, html: message.html });
  });

  // LIN-1892 S3 (G3): opt THIS session into the provider-user email prompt. The
  // Playwright server runs the capture transport (promptStep 'opt-in'), so a
  // spec that wants the step calls this AFTER signing in — provider callbacks'
  // regenerate() drops non-carried fields.
  router.all('/test/email-prompt-opt-in', (req, res) => {
    req.session.emailPromptOptIn = true;
    req.session.save(() => res.json({ ok: true, emailPromptOptIn: true }));
  });

  // LIN-1892: which account this browser's session is signed in as (or null),
  // so an e2e spec can assert "the same account" rather than assume it.
  router.get('/test/session-account', (req, res) => {
    res.json({ accountId: req.session.accountId || null });
  });

  // Drive the owner-checked runner mint's refusal states over HTTP (LIN-3131
  // S2b.5). Test-only. Sets the session workspace's owner edge to:
  //   owner (default) — the session account owns it
  //   ownerless       — no owner edge (membership may remain)  -> 409
  //   foreign         — a synthetic account (not the session's) owns it -> 403
  //   corrupt         — the session (owner) account's mergedInto chain is a
  //                     cycle, so canonical resolution throws -> 503
  router.get('/test/set-workspace-ownership', async (req, res) => {
    try {
      const urlKey = req.query.urlKey;
      const state = req.query.state || 'owner';
      const ws = getWorkspaceByUrlKey(req.session, urlKey);
      if (!ws) return res.status(400).json({ error: 'workspace not in session' });
      const workspaceId = ws.id;
      const edges = accountWorkspaceStore.collection;
      // `role: null` is outside the `{role:'owner'}` partial index and the owner
      // query, so this clears any existing owner without needing $unset.
      await edges.updateMany({ workspaceId }, { $set: { role: null } });
      if (state === 'ownerless') return res.json({ ok: true, state });

      let ownerAccountId;
      if (state === 'foreign') {
        ownerAccountId = `foreign-owner-${workspaceId}`;
      } else if (state === 'corrupt') {
        // A SYNTHETIC owner account (never the session's), so corrupting its
        // merge chain cannot poison the shared local account identity.
        ownerAccountId = `corrupt-owner-${workspaceId}`;
      } else {
        ownerAccountId = req.session.accountId;
        if (!ownerAccountId) return res.status(400).json({ error: 'session has no accountId' });
      }
      const existing = await edges.findOne({ accountId: ownerAccountId, workspaceId });
      if (existing) {
        await edges.updateOne({ _id: existing._id }, { $set: { role: 'owner' } });
      } else {
        await edges.insertOne({ _id: crypto.randomUUID(), accountId: ownerAccountId, workspaceId, createdAt: new Date(), role: 'owner' });
      }
      if (state === 'corrupt') {
        const peer = `corrupt-peer-${workspaceId}`;
        const now = new Date();
        for (const id of [ownerAccountId, peer]) {
          const other = id === ownerAccountId ? peer : ownerAccountId;
          const acct = await accountStore.getAccount(id);
          if (acct) await accountStore.collection.updateOne({ _id: id }, { $set: { mergedInto: other } });
          else await accountStore.collection.insertOne({ _id: id, identities: [], createdAt: now, updatedAt: now, mergedInto: other });
        }
      }
      res.json({ ok: true, state, ownerAccountId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to clear session (for testing logout and unauthenticated states)
  router.get('/test/clear-session', (req, res) => {
    req.session.destroy((err) => {
      if (err) {
        res.status(500).send('session error')
      } else {
        res.send('ok')
      }
    })
  })

  // LIN-4527: seat a ticket's task for a spec that reads the open-findings reading (no task reads as not-read). Test-only:
  // in this E2E harness the dispatch seat finds no usable tracker credential for a seeded LOCAL- ticket
  // ('tracker unavailable: ok'), so it makes no task. A local workspace made through POST /workspace/new does seat
  // one at dispatch (read on 2026-11-21 in a non-test boot: LOCAL-1 got a task, no task-missing-at-dispatch line).
  router.get('/test/seed-ticket-task', async (req, res) => {
    const { urlKey, ticket } = req.query;
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    if (typeof urlKey !== 'string' || typeof ticket !== 'string') return res.status(400).send('urlKey and ticket are required');
    const made = await recordsStore.ensureTask(urlKey, { identifier: ticket, title: ticket, closed: false }, { by: 'Harbour', at: new Date().toISOString() });
    if (made.problem) return res.status(422).json(made);
    res.json({ id: made.id });
  });

  // LIN-4532 (P2b, finding-89c7a7a5): one open question record, asked by the dispatch run `runId` (a run parked on `[blocked]`) to the
  // signed-in person, filed under `ticket`. Written by the checked pipeline, as a stage writes it (lib/records/writes.js).
  // LIN-4549: `long: true` fills what the body leaves out with a question shaped like a real one (several hundred words with
  // lists, three or four long options, the recommended one not first; `variant` picks which, lib/sample-data/question-workload.js),
  // and `title` names the task as the tracker does (else the ticket).
  router.post('/test/seed-question-record', express.json(), async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const body = req.body || {};
    const sample = body.long ? longQuestion(body.variant) : null;
    const { urlKey, ticket, runId = null, to = null, title = null } = body;
    const asks = body.asks ?? sample?.asks;
    const options = body.options ?? sample?.options ?? [];
    const recommended = body.recommended ?? sample?.recommended ?? null;
    const ifUnanswered = body.ifUnanswered ?? sample?.ifUnanswered ?? null;
    const accountId = req.session?.accountId;
    if (typeof urlKey !== 'string' || typeof ticket !== 'string' || typeof asks !== 'string') {
      return res.status(400).send('urlKey, ticket and asks are required (or long: true)');
    }
    if (!to && !accountId) return res.status(400).send('no signed-in account to ask');
    const at = new Date().toISOString();
    // `in` names the task RECORD (the id ensureTask returns): this seam has no tracker to resolve a ticket through.
    const { id: taskId } = await recordsStore.ensureTask(urlKey, { identifier: ticket, title: typeof title === 'string' && title ? title : ticket, closed: false }, { by: 'Harbour', at });
    // The addressee is the signed-in account, the only person this local workspace has in the seed.
    const listPeople = async () => (accountId ? [{ accountId, name: 'Owner' }] : []);
    const writes = createRecordWrites({ recordsStore, isTerminalState, listPeople });
    const out = await writes.add({
      urlKey, kind: 'question', by: 'implementation', pass: runId,
      input: { asks, options, recommended, 'if-unanswered': ifUnanswered, to: to || `person:${accountId}`, in: taskId },
    });
    if (out.problems) return res.status(422).json(out.problems);
    res.json({ id: out.record.id });
  });

  // LIN-4549: the notes a real owner has, for walking the question and notes surfaces: `findings` open findings (default 36)
  // addressed to the signed-in person, spread round-robin over `tasks` ([{ticket, title}]), with notes of real length (some a
  // line, some a paragraph, many naming internal ids: lib/sample-data/question-workload.js). Written through the checked records
  // pipeline, as a stage writes them. Running tasks are made through the dispatch API as a runner makes them
  // (tests/fixtures/question-records.js runningRun), not here: the queue's writers are a closed, censused set. Answers the ids.
  router.post('/test/seed-owner-findings', express.json(), async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const { urlKey, tasks = [], findings = 36 } = req.body || {};
    const accountId = req.session?.accountId;
    if (typeof urlKey !== 'string' || !Array.isArray(tasks) || tasks.length === 0) {
      return res.status(400).send('urlKey and tasks ([{ticket, title}]) are required');
    }
    if (!accountId) return res.status(400).send('no signed-in account to address');
    const count = Math.max(0, Math.min(200, Number(findings) || 0));
    const listPeople = async () => [{ accountId, name: 'Owner' }];
    const writes = createRecordWrites({ recordsStore, isTerminalState, listPeople });
    const taskIds = [];
    for (const t of tasks) {
      if (typeof t?.ticket !== 'string') return res.status(400).send('each task needs a ticket');
      const made = await recordsStore.ensureTask(urlKey, { identifier: t.ticket, title: typeof t.title === 'string' && t.title ? t.title : t.ticket, closed: false }, { by: 'Harbour', at: new Date().toISOString() });
      taskIds.push(made.id);
    }
    const ids = [];
    for (const [n, says] of findingNotes(count).entries()) {
      const out = await writes.add({
        urlKey, kind: 'finding', by: n % 3 === 0 ? 'review' : 'implementation',
        input: { says, to: `person:${accountId}`, in: taskIds[n % taskIds.length] },
      });
      if (out.problems) return res.status(422).json(out.problems);
      ids.push(out.record.id);
    }
    res.json({ findings: ids });
  });

  // LIN-4554: a task's Records trail shaped like a real one, for walking the task page: findings, questions ended every way (a
  // person's dismissal in the LIN-4550 form and, as rows from before it were stored, `withdrawn` "dismissed" by a person; an agent's
  // own withdrawal; one handed on; one answered with its decision), lessons, a stale decision, a plan, child tasks, and writers
  // of every sort (stages, Harbour, the signed-in person, a named member, an id the workspace cannot name). Written through the
  // checked pipeline, as a stage or a person writes them (the old dismissal form is a person's `withdrawn` "dismissed", which the
  // pipeline still takes; the task page's form no longer offers it). The signed-in account is given a name on the workspace's tracker identity, and a named
  // member is added, as a real tracker's people carry names (lib/workspace-people.js). Answers the record ids by role.
  router.post('/test/seed-task-page-records', express.json(), async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const { urlKey, ticket, ownerName = 'Sam Owner', memberName = 'Mia Member' } = req.body || {};
    const accountId = req.session?.accountId;
    if (typeof urlKey !== 'string' || typeof ticket !== 'string') return res.status(400).send('urlKey and ticket are required');
    if (!accountId) return res.status(400).send('no signed-in account');
    const ws = getWorkspaceByUrlKey(req.session, urlKey);
    if (!ws) return res.status(400).send('workspace not in session');
    const provider = ws.provider || 'local';
    // The workspace registry entry the people reader looks the workspace up by (lib/workspace-people.js): a local session
    // workspace lives in the session only, so without it nobody here could be named.
    if (workspaceStore) await workspaceStore.registerWorkspace({ id: ws.id, urlKey, provider });
    // The signed-in person's name, on their identity for this workspace's tracker.
    const account = await accountStore.getAccount(accountId);
    const identities = (account?.identities || []).map((i) => (i.provider === provider ? { ...i, name: ownerName } : i));
    if (!identities.some((i) => i.provider === provider)) identities.push({ provider, scope: `seed-${accountId}`, name: ownerName });
    await accountStore.collection.updateOne({ _id: accountId }, { $set: { identities } });
    // A named member of the workspace.
    const memberId = `seed-member-${ws.id}`;
    const now = new Date();
    if (!(await accountStore.getAccount(memberId))) {
      await accountStore.collection.insertOne({ _id: memberId, identities: [{ provider, scope: `seed-${memberId}`, name: memberName }], createdAt: now, updatedAt: now });
    }
    if (!(await accountWorkspaceStore.collection.findOne({ accountId: memberId, workspaceId: ws.id }))) {
      await accountWorkspaceStore.collection.insertOne({ _id: crypto.randomUUID(), accountId: memberId, workspaceId: ws.id, createdAt: now, role: null });
    }
    const me = `person:${accountId}`;
    const member = `person:${memberId}`;
    const ghost = 'person:acc-departed-0001';
    const ago = (h) => new Date(now.getTime() - h * 3600_000).toISOString();
    // Every write goes through the checked pipeline (lib/records/writes.js), as a stage or a person writes it. Adds carry their
    // own `at`; ends are written now.
    const listPeople = async () => [{ accountId, name: ownerName }, { accountId: memberId, name: memberName }];
    const writes = createRecordWrites({ recordsStore, isTerminalState, listPeople, stageKinds: Object.keys(STAGE_KINDS) });
    const { id: taskId } = await recordsStore.ensureTask(urlKey, { identifier: ticket, title: ticket, closed: false }, { by: 'harbour', at: ago(72) });
    const failed = (out, what) => { if (out.problems) throw Object.assign(new Error(`${what}: ${out.problems.map((x) => x.message).join('; ')}`), { status: 422 }); return out; };
    const add = async (kind, input, { by = 'review', at = ago(48) } = {}) => failed(await writes.add({ urlKey, kind, input: { in: taskId, ...input }, by, at }), `add ${kind}`).record;
    const end = async (id, state, reason, by, into = null) => failed(await writes.end({ urlKey, id, input: { state, reason, ...(into ? { into } : {}) }, by }), `end ${id} ${state}`);
    const ids = {};
    try {
      // Findings: open ones by stages and Harbour, one by the member, one by someone the workspace cannot name; some ended.
      for (const [n, says] of findingNotes(14).entries()) {
        const r = await add('finding', { says, to: n % 4 === 0 ? me : 'project' }, { by: ['review', 'implementation', 'harbour', BLIND_READ_KIND][n % 4], at: ago(40 - n * 2) });
        if (n === 0) ids.finding = r.id;
        if (n === 5) await end(r.id, 'done', 'fixed in the follow-up', 'implementation');
        if (n === 6) await end(r.id, 'declined', 'not this task', me);
      }
      ids.memberFinding = (await add('finding', { says: 'The footer copy needs a second look before launch.', to: me }, { by: member, at: ago(6) })).id;
      ids.ghostFinding = (await add('finding', { says: 'Left by someone who has since left the workspace.', to: 'project' }, { by: ghost, at: ago(30) })).id;
      // Questions ended every way: a person's dismissal (the LIN-4550 end, and the `withdrawn` "dismissed" form rows from before
      // it carry), an agent's own withdrawal, an answer with its decision, one handed on; one to the project left open.
      const qNew = await add('question', { asks: 'Should the old footer links stay for a release?', options: ['Keep them', 'Drop them'], to: me }, { by: 'review', at: ago(20) });
      await end(qNew.id, 'dismissed', 'dismissed', me);
      ids.dismissed = qNew.id;
      const qOld = await add('question', { asks: 'Is the footer one component or one per page?', options: ['One', 'Per page'], to: me }, { by: 'plan', at: ago(60) });
      await end(qOld.id, 'withdrawn', 'dismissed', me);
      ids.dismissedOld = qOld.id;
      const qAgent = await add('question', { asks: 'Which branch carries the footer work?', options: ['main', 'a feature branch'], to: me }, { by: 'implementation', at: ago(15) });
      await end(qAgent.id, 'withdrawn', 'found it in the plan', 'implementation');
      ids.withdrawn = qAgent.id;
      const qAnswered = await add('question', { asks: 'Ship the footer behind a flag?', options: ['Yes', 'No'], to: me }, { by: 'review', at: ago(26) });
      await add('decision', { answer: 'Yes', words: 'Behind a flag for one release.', answers: qAnswered.id }, { by: me, at: ago(25) });
      await end(qAnswered.id, 'answered', 'answered on the card', me);
      ids.projectQuestion = (await add('question', { asks: 'Who owns the footer after launch?', to: 'project' }, { by: 'implementation', at: ago(8) })).id;
      const qHanded = await add('question', { asks: 'Does design sign off the footer?', to: member }, { by: 'review', at: ago(12) });
      await end(qHanded.id, 'handed-on', 'moved to the design task', me, ids.finding);
      // Lessons and a decision resting on one later disproved; a plan; child tasks, one ended with a finding addressed to it.
      await add('lesson', { says: 'Footers are shared across pages, so change them in one place.' }, { by: 'retro', at: ago(50) });
      const l2 = await add('lesson', { says: 'The footer renders before the fonts load.' }, { by: 'review', at: ago(45) });
      await add('decision', { answer: 'One footer component for every page.', why: 'one place to change', on: [`${l2.id}@1`] }, { by: me, at: ago(44) });
      await end(l2.id, 'disproved', 'it renders after', 'review');
      await add('plan', { says: '# Plan\nOne footer component, then move each page onto it.', to: 'implementation' }, { by: 'plan', at: ago(70) });
      await add('task', { 'done-when': 'every page uses the one footer' }, { by: me, at: ago(40) });
      const childB = await add('task', { 'done-when': 'the old footer CSS is gone' }, { by: me, at: ago(39) });
      await end(childB.id, 'done', 'done', me);
      await add('finding', { says: 'Check nothing still loads the old footer CSS.', to: childB.id }, { by: 'review', at: ago(2) });
    } catch (err) {
      return res.status(err.status || 500).send(err.message);
    }
    res.json({ ids, memberId });
  });

  // LIN-4541: append feedback rows to a taken item's history document exactly as they were stored, for a spec that renders an
  // old row (a DECISION: block, a decision-answer stamp) now that no route writes those kinds. Test-only history: nothing in
  // the app writes them. Each row goes through the store's own after-write step and write notice, as the retired writers did,
  // so the digest and the read-model follow the raw rows.
  router.post('/test/seed-history-feedback', express.json(), async (req, res) => {
    const { urlKey, itemId, entries } = req.body || {};
    if (typeof urlKey !== 'string' || typeof itemId !== 'string' || !Array.isArray(entries)) {
      return res.status(400).send('urlKey, itemId and entries are required');
    }
    const history = dispatchQueueStore?.historyCollection;
    if (!history) return res.status(503).send('no dispatch history collection wired into test routes');
    for (const { kind, message } of entries) {
      const entry = { kind, message, timestamp: new Date() };
      const doc = await history.findOneAndUpdate(
        { _id: itemId, urlKey },
        { $push: { feedback: entry }, $inc: { feedbackVersion: 1 } },
        { returnDocument: 'after' }
      );
      if (!doc) return res.status(404).send('no such history item in that workspace');
      await dispatchQueueStore._afterFeedbackWrite(doc, entry);
      dispatchQueueStore._notifyWriteForDoc(doc, urlKey);
    }
    res.json({ ok: true, appended: entries.length });
  });

  // LIN-4532 (finding-89c7a7a5): the records of one kind in a workspace, as the store reads them (state, addressee, fields, links),
  // so a spec can read what an answer or a dismissal wrote.
  router.get('/test/records-of', async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const { urlKey, kind } = req.query;
    if (typeof urlKey !== 'string' || typeof kind !== 'string') return res.status(400).send('urlKey and kind are required');
    const rows = await recordsStore.find(urlKey, { kind });
    res.json(rows.map((r) => ({ id: r.id, kind: r.kind, state: r.state, to: r.to ?? null, in: r.in ?? null, fields: r.fields || {}, links: r.links || {} })));
  });

  // LIN-4518 step 3: clear one workspace's records (and its ticket claims), so each E2E spec seeds its own trail.
  router.get('/test/clear-ticket-records', async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const urlKey = req.query.urlKey;
    if (typeof urlKey !== 'string') return res.status(400).send('urlKey is required');
    await recordsStore.records.deleteMany({ urlKey });
    await recordsStore.refs.deleteMany({ urlKey });
    res.json({ ok: true });
  });

  // LIN-4518 step 3: seed a ticket's records, the trail the gates read, for an E2E spec whose comments name the same trail.
  // Test-only, and written as the records a stage writes: a PR (`pr`, a change at `head`), a review or a blind read
  // (`review` / `blindRead`, a verdict on the PR URLs in `on`, pinned to the head given), a close-out run (`closeOut`), and
  // a merge (`merged`, the PR's change ends merged). Each event carries its `at`. The seam answers the task and change ids.
  router.post('/test/seed-ticket-records', express.json(), async (req, res) => {
    if (!recordsStore) return res.status(503).send('no records store wired into test routes');
    const { urlKey, ticket, events } = req.body || {};
    if (typeof urlKey !== 'string' || typeof ticket !== 'string' || !Array.isArray(events)) {
      return res.status(400).send('urlKey, ticket and events are required');
    }
    // The checked pipeline and the proxy's own pin answer every write, so the seed is what a stage would write. It knows the
    // stage kinds, so a verdict is held to its judge (LIN-4416) and each is written as its judging stage, not as Harbour.
    const writes = createRecordWrites({ recordsStore, isTerminalState, stageKinds: Object.keys(STAGE_KINDS) });
    const by = 'Harbour';
    const first = events[0]?.at ?? new Date().toISOString();
    const { id: taskId } = await recordsStore.ensureTask(urlKey, { identifier: ticket, title: ticket, closed: false }, { by, at: first });
    const changes = new Map();
    const heads = new Map();
    const minusMinute = (at) => new Date(Date.parse(at) - 60_000).toISOString();
    for (const [n, ev] of events.entries()) {
      if (ev.kind === 'pr') {
        const out = await writes.add({ urlKey, kind: 'change', input: { in: taskId, ref: ev.pr, head: ev.head }, by, pass: null });
        if (out.problems) return res.status(422).json(out.problems);
        changes.set(ev.pr, out.record.id);
        heads.set(ev.pr, ev.head);
      } else if (ev.kind === 'review' || ev.kind === 'blindRead') {
        const prs = [].concat(ev.on);
        if (prs.some((pr) => !changes.has(pr))) return res.status(422).send(`the event names a PR before its change: ${prs.join(', ')}`);
        const ids = prs.map((pr) => changes.get(pr));
        const pin = await pinVerdictToHeads({
          urlKey, on: ids, heads: Object.fromEntries(prs.map((pr) => [changes.get(pr), ev.head ?? heads.get(pr)])), writes, recordsStore,
        });
        if (pin.problems) return res.status(422).json(pin.problems);
        const judgement = ev.kind === 'review' ? REVIEW_JUDGEMENT : BLIND_READ_KIND;
        const outcome = ev.outcome ?? (ev.kind === 'review' ? 'approve' : 'same');
        const out = await writes.add({ urlKey, kind: 'verdict', input: { in: taskId, judgement, outcome, reasoning: 'seeded by an E2E spec', on: pin.on }, by: judgement });
        if (out.problems) return res.status(422).json(out.problems);
      } else if (ev.kind === 'closeOut') {
        const runId = `close-out-seed-${n}-${crypto.randomUUID().slice(0, 8)}`;
        await recordsStore.openRun(urlKey, { id: runId, stage: CLOSE_OUT_STAGE, taskId, lineage: runId, at: minusMinute(ev.at) });
        await recordsStore.endRun(urlKey, runId, { state: 'done', at: ev.at });
      } else if (ev.kind === 'merged') {
        const id = changes.get(ev.pr);
        if (!id) return res.status(422).send(`the event names ${ev.pr} before its change`);
        const out = await writes.end({ urlKey, id, input: { state: 'merged', reason: 'the PR merged' }, by, pass: null });
        if (out.problems) return res.status(422).json(out.problems);
      } else {
        return res.status(422).send(`no seeded event kind ${ev.kind}`);
      }
    }
    res.json({ taskId, changes: Object.fromEntries(changes) });
  });

  // Endpoint to create a dispatch token for testing
  // Optional query parameters: ?label=custom-label (default: 'test-token'),
  //   ?urlKey=<workspace> (default 'test-workspace' for back-compat; LIN-387
  //   lets the pipeline-scenarios suite scope tokens to 'local-workspace').
  router.get('/test/create-dispatch-token', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      const label = req.query.label || 'test-token'
      const { tokenId, token } = await dispatchTokenStore.createToken(
        urlKey,
        label
      )
      res.json({ tokenId, token })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear dispatch queue for testing
  router.get('/test/clear-dispatch-queue', async (req, res) => {
    try {
      await dispatchQueueStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear task share links for a workspace (LIN-3330 e2e).
  router.get('/test/clear-task-shares', async (req, res) => {
    try {
      if (!taskShareCollection) return res.status(500).json({ error: 'taskShareCollection not wired' })
      await taskShareCollection.deleteMany({ urlKey: req.query.urlKey || 'test-workspace' })
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // LIN-3732 e2e: one `kpi-daily-rollup` row, in part A's shape, for the
  // running-total specs. ?urlKey&day=YYYY-MM-DD&done=N.
  router.get('/test/seed-kpi-rollup', async (req, res) => {
    try {
      if (!kpiDailyRollupCollection) return res.status(500).json({ error: 'kpiDailyRollupCollection not wired' })
      const { urlKey, day } = req.query
      const done = Number(req.query.done)
      if (!urlKey || !/^\d{4}-\d{2}-\d{2}$/.test(day || '') || !Number.isInteger(done) || done < 0) {
        return res.status(400).json({ error: 'urlKey, day (YYYY-MM-DD) and done (a count) are required' })
      }
      await kpiDailyRollupCollection.updateOne(
        { urlKey, day },
        { $set: { done, failed: 0, aborted: 0, dispatches: 0 } },
        { upsert: true }
      )
      clearWorkspaceKpis(urlKey)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Clears one workspace's rollup rows only; the part A marker doc and other
  // workspaces' rows stay.
  router.get('/test/clear-kpi-rollup', async (req, res) => {
    try {
      if (!kpiDailyRollupCollection) return res.status(500).json({ error: 'kpiDailyRollupCollection not wired' })
      if (!req.query.urlKey) return res.status(400).json({ error: 'urlKey is required' })
      await kpiDailyRollupCollection.deleteMany({ urlKey: req.query.urlKey })
      clearWorkspaceKpis(req.query.urlKey)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear dispatch tokens for testing
  router.get('/test/clear-dispatch-tokens', async (req, res) => {
    try {
      await dispatchTokenStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear a workspace halt for testing (LIN-2994 Surface 4 /
  // LIN-3026). Halt docs are keyed by the same shared urlKey fixture other
  // spec files reuse, so an unclean halt state could otherwise leak into
  // unrelated specs' poll assertions. `clearWorkspaceHalt` is already
  // idempotent, so this is harmless when nothing is set.
  router.get('/test/clear-workspace-halt', async (req, res) => {
    try {
      await workspaceHaltStore.clearWorkspaceHalt(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear free tier usage for testing
  router.get('/test/clear-free-tier', async (req, res) => {
    try {
      // urlKey-parameterized (default test-workspace) so a migrated local spec
      // can clear/charge its OWN workspace's free-tier counter (LIN-405).
      await freeTierStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Resolve the accountId to clear preferences for: the CURRENT session's
  // account when one is already established, else fall back to the test-token
  // Linear identity's account (LIN-1353 — was a fixed 'test-linear-user-id'
  // string; the store key is now a real minted UUID, so callers that clear
  // BEFORE calling /test/set-session — e.g. dispatch.spec.js's recent/favorite
  // prompts blocks, which pre-clear to purge a prior test's leftovers under the
  // same deterministic Linear identity — must resolve that identity's account
  // through the real seam instead of assuming the old fixed string was the key).
  async function resolveTestPrefsAccountId(req) {
    if (req.session.accountId) return req.session.accountId;
    const account = await accountStore.findAccountByIdentity('linear', 'test-linear-user-id');
    return account?._id || null;
  }

  // Endpoint to clear recent custom prompts for testing.
  // Recents are stored per user (req.session.accountId), so clear the CURRENT
  // session's user when one exists — a local session establishes its own
  // distinct account (LIN-425/LIN-1353). Falls back to the test-token user's
  // account for callers that clear before establishing a session.
  router.get('/test/clear-recent-prompts', async (req, res) => {
    try {
      const accountId = await resolveTestPrefsAccountId(req);
      if (!accountId) return res.send('ok');
      const prefs = await userPreferencesStore.getUserPreferences(accountId);
      await userPreferencesStore.saveUserPreferences(accountId, {
        ...prefs,
        recentCustomPrompts: {}
      });
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to clear favourite custom prompts for testing (LIN-1011).
  // Mirrors /test/clear-recent-prompts: favourites are stored per session user,
  // so clear the CURRENT session's user when one exists, else the test-token user.
  router.get('/test/clear-favorite-prompts', async (req, res) => {
    try {
      const accountId = await resolveTestPrefsAccountId(req);
      if (!accountId) return res.send('ok');
      const prefs = await userPreferencesStore.getUserPreferences(accountId);
      await userPreferencesStore.saveUserPreferences(accountId, {
        ...prefs,
        favoriteCustomPrompts: {}
      });
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to clear custom prompts for testing
  // Optional ?urlKey=<workspace> (default 'test-workspace' for back-compat).
  // The store is partitioned by workspace urlKey and /api/prompts/custom
  // reads/writes the ACTIVE workspace, so local-session specs must pass
  // ?urlKey=local-workspace to clear the partition they actually use.
  router.get('/test/clear-custom-prompts', async (req, res) => {
    try {
      await customPromptsStore.deleteAll(req.query.urlKey || 'test-workspace');
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Clear all Collective characters for a workspace (LIN-1048). Mirrors
  // clear-custom-prompts: the store is partitioned by the anchor workspace urlKey.
  router.get('/test/clear-collective-characters', async (req, res) => {
    try {
      if (collectiveCharactersStore) await collectiveCharactersStore.deleteAll(req.query.urlKey || 'test-workspace');
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Seed one Collective character for a workspace so E2E can exercise the picker
  // without going through the define-new UI (LIN-1048). Body is a character
  // record; ?urlKey=<anchor> selects the partition. Defaults to a `custom` kind.
  router.post('/test/seed-collective-character', async (req, res) => {
    try {
      if (!collectiveCharactersStore) return res.status(503).json({ error: 'no collective characters store' });
      const urlKey = req.query.urlKey || 'test-workspace';
      const created = await collectiveCharactersStore.createCustom(urlKey, req.body || {});
      res.json(created);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Clear all custom Collective presets for a workspace (LIN-1050). Mirrors
  // clear-collective-characters; never touches BUILTIN_PRESETS (not rows here).
  router.get('/test/clear-collective-presets', async (req, res) => {
    try {
      if (collectivePresetsStore) await collectivePresetsStore.deleteAll(req.query.urlKey || 'test-workspace');
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Seed one custom Collective preset for a workspace so E2E can exercise the
  // picker without going through a save flow (LIN-1050). Body is a preset
  // record; ?urlKey=<anchor> selects the partition.
  router.post('/test/seed-collective-preset', async (req, res) => {
    try {
      if (!collectivePresetsStore) return res.status(503).json({ error: 'no collective presets store' });
      const urlKey = req.query.urlKey || 'test-workspace';
      const created = await collectivePresetsStore.createCustom(urlKey, req.body || {});
      res.json(created);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Clear all dispatch presets for a workspace (LIN-1390). Mirrors
  // clear-collective-presets: the store is partitioned by workspace urlKey and
  // has no builtin half, so a full clear leaves nothing behind.
  router.get('/test/clear-dispatch-presets', async (req, res) => {
    try {
      if (dispatchPresetsStore) await dispatchPresetsStore.deleteAll(req.query.urlKey || 'test-workspace');
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Seed one dispatch preset for a workspace so E2E can exercise preset
  // selection without going through a save flow (LIN-1390). Body is
  // { name, config }; ?urlKey=<workspace> selects the partition.
  router.post('/test/seed-dispatch-preset', async (req, res) => {
    try {
      if (!dispatchPresetsStore) return res.status(503).json({ error: 'no dispatch presets store' });
      const urlKey = req.query.urlKey || 'test-workspace';
      const created = await dispatchPresetsStore.createCustom(urlKey, req.body || {});
      res.json(created);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to clear dispatch history for testing
  router.get('/test/clear-dispatch-history', async (req, res) => {
    try {
      await dispatchQueueStore.clearHistory(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Read-back sibling for a single dispatch item's raw feedback[] (LIN-2209):
  // proves a write actually landed in storage, independent of whatever a
  // render layer chooses to do with it.
  router.get('/test/dispatch-item', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      const itemId = req.query.itemId
      if (!itemId) return res.status(400).json({ error: 'itemId is required' })
      const item = await dispatchQueueStore.getItemFeedback(urlKey, itemId)
      // LIN-3833: the stamped routing of the row, so a run-source twin can compare it with what the control showed.
      const rows = await dispatchQueueStore.listItems(urlKey)
      const row = (Array.isArray(rows) ? rows : []).find((r) => String(r._id ?? r.id) === String(itemId))
      res.json({
        ok: true,
        feedback: item?.feedback || [],
        row: row ? { harness: row.harness ?? null, model: row.model ?? null, effort: row.effort ?? null, presetName: row.presetName ?? null } : null
      })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear the materialized Observation sessions read-model for testing
  // (LIN-623). The derived projection and its source dispatch/agent-status logs are
  // a unit: a test that wipes the source logs must wipe the projection too, else a
  // stale derived doc + backfill marker would mask freshly-seeded runs.
  router.get('/test/clear-observation-sessions', async (req, res) => {
    try {
      if (observationSessionsStore) await observationSessionsStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to drop the in-process Observation sessions-feed cache for testing
  // (LIN-799). The LIN-617 feed cache is a process singleton keyed by the
  // connected-workspace set; clearRuns() wipes the source logs + read-model but the
  // cached OUTPUT survived its 5s TTL and served a stale pre-seed feed, racing the
  // first assertion. Resetting state must drop this too. No-op if not wired.
  router.get('/test/clear-sessions-feed-cache', (req, res) => {
    try {
      if (sessionsFeedCache) sessionsFeedCache.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to drop the in-process comment-dedupe cache (LIN-3198). The
  // process-global `commentDedupe` collapses an identical (workspace, issue,
  // body) comment re-post to a 200 instead of a fresh 201, so a spec that
  // re-posts the same body against one server could never pass twice. The
  // clear is global, not urlKey-scoped: `dedupeKey` hashes its parts, so
  // entries cannot be filtered by workspace. No-op if not wired. (Its LIN-2208
  // decision-stamp twin went with answers as comments, LIN-4541.)
  router.get('/test/clear-comment-dedupe', (req, res) => {
    try {
      if (commentDedupe) commentDedupe.clear()
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to create a proxy token for testing
  // Optional ?urlKey=<workspace> (default 'test-workspace' for back-compat).
  router.get('/test/create-proxy-token', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      const label = req.query.label || 'test-proxy-token'
      const scope = req.query.scope || 'read'
      // LIN-376: allow minting a single-use bootstrap for the exchange round-trip spec.
      const kind = req.query.kind === 'bootstrap' ? 'bootstrap' : 'standard'
      const result = await proxyTokenStore.createToken(urlKey, {
        ...personMint(),
        label,
        scope,
        kind,
        singleUse: req.query.singleUse === 'true',
        // LIN-1366: the real mint route (POST .../api/proxy/tokens) stamps
        // createdBy from the authenticated session; most specs in this suite
        // mint a proxy token WITHOUT first calling /test/set-session on the
        // same request, so req.session.accountId is often unset here. Before
        // this fix, resolveWorkspaceAccess was owner-blind, so those tokens
        // coincidentally worked by picking up whichever session (e.g. one
        // established by an earlier, unrelated test on the same worker)
        // referenced the target urlKey. Now that resolution is owner-scoped,
        // this must resolve to the SAME canonical test identity those earlier
        // set-session calls establish, via the existing fallback this file
        // already uses for the identical problem (see resolveTestPrefsAccountId
        // below) — never a fabricated or arbitrary id.
        // LIN-1586: ?ownerless=true mints the pre-LIN-1397 shape (no createdBy)
        // so a spec can drive the `no owner · re-issue` badge. Opt-in only —
        // every existing caller keeps the owner-stamped token above, which is
        // what owner-scoped workspace resolution needs.
        createdBy: req.query.ownerless === 'true' ? null : await resolveTestPrefsAccountId(req)
      })
      res.json({ tokenId: result.tokenId, token: result.token, scope: result.scope, kind: result.kind, expiresAt: result.expiresAt })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear proxy tokens for testing
  router.get('/test/clear-proxy-tokens', async (req, res) => {
    try {
      await proxyTokenStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Age a proxy token's expiresAt into the past (LIN-3131 S2b.5), so the
  // LIN-2394 expiry witness can drive a real 401 `proxyTokenState:"expired"`
  // with `proxyTokenExpiredAt == expiresAt`. A direct collection update, NOT a
  // mint: `#mint`'s opportunistic cleanup would race an already-expired insert.
  router.get('/test/expire-proxy-token', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      const tokenId = req.query.tokenId
      if (!tokenId) return res.status(400).json({ error: 'tokenId is required' })
      const expiredAt = new Date(Date.now() - 60 * 1000)
      await proxyTokenStore.collection.updateOne({ _id: tokenId, urlKey }, { $set: { expiresAt: expiredAt } })
      res.json({ ok: true, expiresAt: expiredAt.toISOString() })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // LIN-1586: seed a proxy-event row directly.
  //
  // The genuine `token_ownerless` row cannot be manufactured through the real
  // proxy in tests — NODE_ENV=test short-circuits resolveWorkspaceAccess and
  // resolveProviderAccess, so the 503 path that writes the note is unreachable.
  // Seeding the audit row is therefore how a spec exercises what the Event Log
  // and the health panel DRAW; it makes no claim about how the row is produced.
  router.get('/test/seed-proxy-event', async (req, res) => {
    try {
      const event = await proxyEventStore.recordEvent({
        urlKey: req.query.urlKey || 'test-workspace',
        tokenId: req.query.tokenId || null,
        tokenLabel: req.query.tokenLabel || null,
        method: req.query.method || 'GET',
        endpoint: req.query.endpoint || '/api/proxy/me',
        status: req.query.status ? parseInt(req.query.status, 10) : 200,
        note: req.query.note || null,
        // LIN-2473: `stage` + `credentialFingerprint` are what distinguish a
        // LIN-2216 transient provider-lane rejection (a credential DID
        // resolve; the provider refused it anyway) from a bare resolution
        // failure. `credential-health`'s occupancy fold now turns on exactly
        // that pair, so a spec has to be able to seed the real shape —
        // NODE_ENV=test short-circuits resolveProviderAccess, which is why the
        // genuine row cannot be produced through the live proxy here.
        stage: req.query.stage || null,
        credentialFingerprint: req.query.credentialFingerprint || null
      })
      res.json({ id: event._id, status: event.status, note: event.note, stage: event.stage, credentialFingerprint: event.credentialFingerprint })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear task-mode events for testing (LIN-2942): the ladder's
  // mode record is append-only, so each spec starts its workspace from none.
  router.get('/test/clear-task-mode-events', async (req, res) => {
    try {
      await taskModeStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear proxy events for testing
  router.get('/test/clear-proxy-events', async (req, res) => {
    try {
      await proxyEventStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // LIN-3002: fault-injection + observation seam for /kpis' aggregation-failure
  // propagation fix, added ahead of the fix (TDD). Scoped to `aggregate()`
  // specifically — the ticket's own grep bounds exactly two call sites in the
  // whole repo (lib/kpi-stats.js loadProxyBins/loadDispatchHistory), so
  // patching it here cannot affect any other route or collection consumer.
  // `find` is left untouched, so today's (pre-fix) silent fallback still runs
  // for real, which is what lets a route-level spec observe the bug directly
  // rather than assert around it.
  const originalConsoleError = console.error
  let lastKpiRefreshError = null

  // Makes the named collection's NEXT aggregate() call reject once, restoring
  // the real aggregate() immediately after that one call. Also installs a
  // one-shot console.error capture for the loader-failure log line the fix
  // adds, restored by /test/last-kpi-refresh-error below (or on the next
  // matching call, whichever comes first) so it never lingers across specs.
  router.get('/test/kpis-fail-next-aggregate', (req, res) => {
    try {
      const target = req.query.collection === 'dispatchHistory' ? dispatchHistoryCollection : proxyEventsCollection
      if (!target) throw new Error(`no collection wired for kpis-fail-next-aggregate (got "${req.query.collection}")`)
      const originalAggregate = target.aggregate.bind(target)
      // Cursor-shaped, like the real driver: loadProxyBins/loadDispatchHistory
      // both `await collection.aggregate([...]).toArray()`, so the rejection
      // must surface at .toArray() — a bare rejected Promise here would make
      // `.toArray` undefined instead (a different, unrealistic failure mode,
      // and one that leaves this Promise's rejection unobserved).
      target.aggregate = (...args) => {
        target.aggregate = originalAggregate
        return { toArray: () => Promise.reject(new Error('LIN-3002 test: injected aggregation failure')) }
      }
      console.error = (...args) => {
        originalConsoleError(...args)
        if (String(args[0]).includes('KPI background refresh failed')) {
          lastKpiRefreshError = args.map(String).join(' ')
          console.error = originalConsoleError
        }
      }
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Reads (and clears) the last captured loader/route KPI-refresh-failure log
  // line, restoring console.error if a spec reads this before any matching
  // call ever landed.
  router.get('/test/last-kpi-refresh-error', (req, res) => {
    const message = lastKpiRefreshError
    lastKpiRefreshError = null
    console.error = originalConsoleError
    res.json({ message })
  })

  // Resets server.js's process-wide KPI cache, so a spec can force either
  // /kpis path on demand: ?mode=stale keeps the current snapshot but backdates
  // its timestamp past KPI_CACHE_MS (warm-but-stale, no 60s real wait needed);
  // the default clears the snapshot entirely (cold boot).
  router.get('/test/clear-kpi-cache', (req, res) => {
    try {
      resetKpiCache(req.query.mode)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear agent status for testing
  router.get('/test/clear-agent-status', async (req, res) => {
    try {
      await agentStatusStore.clear(req.query.urlKey || 'test-workspace')
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to seed one agent-status entry for testing (LIN-818): gives the
  // Ship's Biscuit edition model real narrative feedstock so the front-page/index
  // flow can be exercised end-to-end without a live dispatch.
  router.post('/test/seed-agent-status', async (req, res) => {
    try {
      const body = req.body || {}
      const urlKey = body.urlKey || req.query.urlKey || 'test-workspace'
      await agentStatusStore.recordStatus({
        urlKey,
        taskIdentifier: body.taskIdentifier || 'TEST-1',
        action: body.action || 'implement',
        status: body.status || 'completed',
        summary: body.summary || 'Shipped the change and verified it against CI.',
        // Optional: let tests control the timestamp for deterministic ordering/paging.
        timestamp: body.timestamp,
        // LIN-1588: the credential identity LIN-1587 propagates onto the loop
        // (`agentTokenId`/`agentTokenLabel`). Additive and optional — omitted,
        // recordStatus receives undefined and stores null exactly as before, so
        // every existing caller is unchanged. Without this no E2E could produce
        // a loop with a non-null agentTokenId, and the credential surfaces could
        // only ever be exercised in their `unknown` state.
        tokenId: body.tokenId,
        tokenLabel: body.tokenLabel,
        // Also optional, and forwarded for the same reason: `dispatchId` is how a
        // real runner attributes a status entry to its dispatch, and it is the
        // matcher's EXACT branch (lib/pipeline-loops.js `_matchAgentStatusToLoop`).
        // Without it a seeded entry can only window-match, and claiming an item
        // stamps `resolvedAt` — so a row seeded after the take falls outside the
        // window and silently fails to decorate the loop.
        dispatchId: body.dispatchId
      })
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear Ship's Biscuit editions for testing (LIN-818)
  router.get('/test/clear-ship-biscuit', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      if (shipBiscuitHistoryStore) await shipBiscuitHistoryStore.clear(urlKey)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear report history for testing
  router.get('/test/clear-report-history', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      if (reportHistoryStore) await reportHistoryStore.clear(urlKey)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to seed multiple report-history runs for testing (LIN-1675 P3).
  // `/test/clear-report-history` above is clear-only — there is no existing
  // seam to seed several runs with varied `orientation`/`northStar` (needed to
  // exercise the Ship Journey playback: waypoints, coverage, and north-star
  // change markers all derive from MULTIPLE retained runs). This bypasses the
  // LLM-generation save path (`POST /api/roadmap/reports`, which always stamps
  // `generatedAt: new Date()` — see ReportHistoryStore.save) and writes
  // directly via the store's own collection so each record's `generatedAt` can
  // be set explicitly, exactly as deriveJourney's chronological walk needs.
  router.post('/test/seed-report-history', async (req, res) => {
    try {
      if (!reportHistoryStore) return res.status(503).json({ error: 'Report history not configured' })
      const urlKey = req.query.urlKey || req.body?.urlKey || 'test-workspace'
      const records = Array.isArray(req.body?.records) ? req.body.records : []
      const inserted = []
      for (const record of records) {
        const doc = {
          _id: crypto.randomUUID(),
          urlKey,
          generatedAt: new Date(record.generatedAt || Date.now()),
          model: 'test-seed',
          northStar: typeof record.northStar === 'string' ? record.northStar : '',
          narrative: { digest: 'seeded', technical: null, product: null, trajectory: null, northStarReading: null, gap: null },
          orientation: Array.isArray(record.orientation) ? record.orientation : []
        }
        await reportHistoryStore.collection.insertOne(doc)
        inserted.push(doc._id)
      }
      await reportHistoryStore._pruneToCapacity(urlKey)
      res.status(201).json({ inserted })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear saved chats for testing (LIN-1008)
  router.get('/test/clear-saved-chats', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace'
      if (savedChatStore) await savedChatStore.clear(urlKey)
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to add free tier usage for testing
  router.get('/test/add-free-tier-usage', async (req, res) => {
    try {
      const count = parseInt(req.query.count, 10) || 1
      const urlKey = req.query.urlKey || 'test-workspace'
      for (let i = 0; i < count; i++) {
        await freeTierStore.recordUsage(urlKey)
      }
      res.send('ok')
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })

  // Endpoint to clear a specific run-summary cache entry for tests (LIN-509).
  // Query params: ?urlKey=...&loopId=...
  router.get('/test/clear-run-summary-cache', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace';
      const loopId = req.query.loopId;
      if (!loopId) {
        return res.status(400).json({ error: 'loopId required' });
      }
      if (runSummaryCacheStore) await runSummaryCacheStore.delete(urlKey, loopId);
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to clear a specific session-summary cache entry for tests (LIN-592).
  // Query params: ?urlKey=...&sessionId=...
  router.get('/test/clear-session-summary-cache', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace';
      const sessionId = req.query.sessionId;
      if (!sessionId) {
        return res.status(400).json({ error: 'sessionId required' });
      }
      if (sessionSummaryCacheStore) await sessionSummaryCacheStore.delete(urlKey, sessionId);
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // LIN-3855: seed model-routing changes through the store, as one logged change (the Models page's own
  // write path, minus the form). Body: { urlKey, reason, changes: [{ scope, surface, key, field, to }] }.
  router.post('/test/model-routing', express.json(), async (req, res) => {
    try {
      const { urlKey = 'test-workspace', reason = 'Seeded by /test/model-routing', changes = [] } = req.body || {};
      await modelRoutingStore.applyChanges(changes, { urlKey, reason, actor: { via: 'page' } });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to seed/clear the workspace model preference for tests.
  // Query params: ?modelId=<id>  → save, or omit/empty → delete
  //
  // LIN-3853: the model lives in the model-routing store, so this writes and resets
  // through it. Seeding sets the Harbour default and every Harbour group (what
  // `prefs.modelId` meant); the reset also removes the store's table, log and presets, so
  // the next access re-migrates from the now-empty preferences and a spec never inherits
  // the last one's routing. Nothing is cached in-process, so the next resolve sees it.
  router.get('/test/set-workspace-model', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace';
      const modelId = req.query.modelId || '';
      if (modelId) {
        await modelRoutingStore.applyChanges(harbourModelChanges(modelId), { urlKey, reason: 'Seeded by /test/set-workspace-model', actor: { via: 'page' } });
      } else {
        await workspacePreferencesStore.deleteWorkspacePreferences(urlKey);
        await modelRoutingStore.deleteWorkspace(urlKey);
      }
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to toggle a workspace feature flag for tests (LIN-341).
  // Query params: ?key=periodicals&value=true|false  (urlKey defaults to test-workspace)
  router.get('/test/set-workspace-feature', async (req, res) => {
    try {
      const urlKey = req.query.urlKey || 'test-workspace';
      const featureKey = req.query.key;
      if (!isValidWorkspaceFeatureKey(featureKey)) {
        return res.status(400).json({ error: `invalid workspace feature key: ${featureKey}` });
      }
      const enabled = req.query.value === 'true';
      await setWorkspaceFeature({ urlKey, featureKey, enabled, store: workspacePreferencesStore });
      res.send('ok');
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Endpoint to test workspace access token lookup from sessions
  // Uses a non-test-workspace urlKey to bypass the test-mode shortcut
  // and exercise the real session-scanning code path.
  router.get('/test/workspace-token/:urlKey', async (req, res) => {
    try {
      const token = await getWorkspaceAccessToken(req.params.urlKey);
      res.json({ found: !!token });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })

  // ---------------------------------------------------------------------------
  // Local provider harness (LIN-356) — a GENUINE second provider with no
  // `test-token` mock short-circuit. The local workspace's token is its own
  // urlKey (the store partition key), so `accessToken === 'test-token'` is
  // false everywhere and the dashboard renders from the seeded LocalStore via
  // the real getProviderForWorkspace + getWorkspaceToken read seam (#382).
  // ---------------------------------------------------------------------------
  const LOCAL_WS_URL_KEY = LOCAL_WORKSPACE_URL_KEY;
  const LOCAL_WS_UUID = '33333333-3333-3333-3333-333333333333';

  // Seed the local store and establish a `provider: 'local'` session.
  //
  // GET  → seeds the shared defaultLocalSeed (back-compat / no body).
  // POST → seeds a custom `{ projects, issues }` body, letting specs seed
  //        exactly the data they assert on (LIN-378 reusable harness). Falls
  //        back to defaultLocalSeed when the body carries no projects/issues.
  //        An optional `features` object sets session feature flags, validated
  //        against the same whitelist as /test/set-session.
  const setLocalSession = async (req, res) => {
    try {
      if (!localStore) throw new Error('localStore not wired into test routes');

      const body = req.body || {};
      // Per-worker key (LIN-625 S1): accept via query or body, seed/clear against
      // the *passed* key, and default to the fixed local key for un-swept callers.
      const urlKey = req.query.urlKey || body.urlKey || LOCAL_WS_URL_KEY;
      const seed = (Array.isArray(body.projects) || Array.isArray(body.issues))
        ? { projects: body.projects || [], issues: body.issues || [] }
        : defaultLocalSeed(urlKey);

      if (body.features && typeof body.features === 'object') {
        const validated = {}
        for (const [key, value] of Object.entries(body.features)) {
          if (isValidFeatureKey(key)) validated[key] = value
        }
        req.session.features = validated
      }

      await localStore.clear(urlKey);
      await localStore.seed(urlKey, seed);
      // LIN-2226: a second local workspace in the SAME session (cross-workspace
      // task-bound coverage, mirroring LIN-1728 F1's two-Linear-workspace
      // `multiWorkspace` shape) — `append: true` adds this workspace to the
      // existing `session.workspaces` instead of replacing it. Every OTHER
      // caller is byte-identical: append is opt-in and false by default. A
      // fresh id (not the shared LOCAL_WS_UUID every single-workspace local
      // session reuses) avoids two simultaneous entries colliding on `id`.
      const append = body.append === true || req.query.append === 'true';
      //
      // LIN-3383: the workspace id is also the owner edge's key, and the owner-only
      // runner enqueue gate makes every enqueueing spec depend on it. A per-worker
      // urlKey therefore gets its OWN deterministic id (same urlKey, same id, so a
      // re-seed is stable): a single shared id let parallel workers, each a
      // different account (identity scope = urlKey), flip each other's owner edge
      // and 403 one another's dispatches. The fixed default key keeps the shared id.
      const wsId = append
        ? crypto.randomUUID()
        : (urlKey === LOCAL_WS_URL_KEY ? LOCAL_WS_UUID : uuidForUrlKey(urlKey));

      // Token === urlKey: carries no auth, only selects the store partition.
      // No `accessToken: 'test-token'`, so the mock short-circuit never fires.
      const localWorkspace = {
        id: wsId,
        name: 'Local Workspace',
        urlKey,
        provider: 'local',
        credentials: { token: urlKey },
        accessToken: urlKey,
        tokenExpiresAt: Number.MAX_SAFE_INTEGER,
        addedAt: Date.now(),
      };
      // Optional multi-binding shape (LIN-717): when extra bindings are supplied,
      // materialize an explicit bindings[] with the local binding ACTIVE first,
      // so the providers settings switch can be exercised end-to-end. The local
      // binding stays the scalar-mirrored active one; extras are non-active.
      // LIN-3124 PR3 (T27): an extra binding may carry `connectionBacked: true`;
      // the marker is stripped here and the binding converted after
      // establishAccount below. Without it the extras are stored verbatim.
      const connectionBackedExtras = [];
      if (Array.isArray(body.extraBindings) && body.extraBindings.length) {
        localWorkspace.bindings = [
          { provider: 'local', scope: urlKey, credentials: { token: urlKey, tokenExpiresAt: Number.MAX_SAFE_INTEGER } },
          ...body.extraBindings.map(b => {
            // LIN-4663: a Jira Basic extra is always connection-backed (see convertJiraBasicFixture).
            const basic = !!b && isJiraBasicCredential(b.provider, b.credentials);
            if (!b || (b.connectionBacked !== true && !basic)) return b;
            const { connectionBacked, refreshToken, ...binding } = b;
            connectionBackedExtras.push({ binding, refreshToken, basic });
            return binding;
          }),
        ];
      }
      // Optional session flash seam (LIN-2803): Local has no live add-source
      // POST (no `addProvider`/`entryCta`), so the notice->activate->drill-down
      // e2e chain has no real bind flow to produce `req.session.providerAdded`
      // from — this lets a spec set it directly, exactly as every real
      // add-source arm would (`{provider, scope}`).
      if (body.providerAdded && typeof body.providerAdded === 'object') {
        req.session.providerAdded = { provider: body.providerAdded.provider, scope: body.providerAdded.scope }
      }

      if (append && Array.isArray(req.session.workspaces) && req.session.workspaces.length) {
        // Additive: keep the first (already-established) workspace active —
        // this call only needs the new one to exist in the session so the
        // Rulings feed's cross-workspace merge (`req.session.workspaces`) sees
        // it, not to switch what the page defaults to.
        req.session.workspaces = [...req.session.workspaces, localWorkspace];
      } else {
        req.session.workspaces = [localWorkspace];
        req.session.activeWorkspaceId = wsId;
      }

      // LIN-1329 fixture re-point (Q4): local's identity scope is the urlKey
      // itself (Q6 — freshly-unique per real create, never a false-conflict
      // risk), mirroring routes/workspace.js's POST /workspace/new.
      await establishAccount(req.session, accountStore, accountWorkspaceStore, 'local', urlKey, {}, wsId);
      // A fresh seed starts with no remembered team for this workspace. A `?team=` load stores its team per account and
      // workspace (resolveTeamSelection), and a later load with no team param reuses it: a team the seed never had then
      // refuses every task-facts write for the key (lib/task-facts-holder.js gate), so `/state` cannot see a new task.
      // LIN-4643: the remembered assignee is cleared the same way, so one spec's choice never filters the next one's Home.
      // Both clear AFTER establishAccount: a spec's fresh browser context has no account until this call, and the account
      // is the same on every seed of this key (identity scope = urlKey), so a clear before it never reached the prior choice.
      if (userPreferencesStore && req.session?.accountId) {
        await userPreferencesStore.setSelectedTeam(req.session.accountId, urlKey, null).catch(() => {});
        await userPreferencesStore.setSelectedAssignee(req.session.accountId, urlKey, null).catch(() => {});
      }
      if (typeof body.runnerKey === 'boolean') {
        await seedRunnerKey({ urlKey, workspaceId: wsId, ownerAccountId: req.session.accountId, want: body.runnerKey, claimOwner: true, queueToken: body.queueToken === true, keepQueueTokens: body.keepQueueTokens === true });
      }
      for (const { binding, refreshToken, basic } of connectionBackedExtras) {
        if (basic) {
          await convertJiraBasicFixture(req, wsId, urlKey, binding);
          continue;
        }
        const conversion = await convertFixtureBinding(req, wsId, binding, refreshToken);
        if (!conversion.connectionBacked) throw new Error(`connection-backed extra binding ${binding.provider} did not convert`);
      }
      // LIN-4110: the server holds each workspace's issue set (lib/task-facts-holder.js) and refreshes it at most once a
      // minute. The key is per worker, so the set a previous spec left would answer `task-missing` for this seed's tasks
      // until that floor passed. A reseed starts the held set over from the new seed, before any page reads it.
      // LIN-4168: the one per-key reset, after the converted extras. The refill reads the session's workspace, so it sees a
      // converted binding. It covers the task facts (LIN-4110) and the workspace issues memo for this key.
      if (resetKeyState) {
        const sessionWorkspace = (req.session.workspaces || []).find((w) => w.urlKey === urlKey) || localWorkspace;
        await resetKeyState({ urlKey, workspace: sessionWorkspace, accountId: req.session.accountId ?? null });
      }

      // Optionally provision a mock OpenRouter key, mirroring /test/set-session
      // (L93-97). Honored from query (GET) or body (POST). Superset/no-op by
      // default: absent → delete, so existing local specs are unchanged. This is
      // how a local session can clear resolveRoadmapLLM's apiKey 503 gate without
      // exempting the gate itself.
      const openRouterConnected = req.query.openRouterConnected || (req.body && req.body.openRouterConnected);
      if (openRouterConnected) {
        req.session.openRouterApiKey = TEST_OPENROUTER_KEY;
      } else {
        delete req.session.openRouterApiKey;
      }

      // Optionally simulate free-tier mode (no key, session flag), mirroring
      // /test/set-session (L100-103). Needed for the recommend free-tier block,
      // which charges via the session flag — CI sets no OPENROUTER_FREE_TIER_KEY,
      // so the env-key gate never fires (LIN-405). Superset/no-op by default.
      const freeTierEnabled = req.query.freeTierEnabled || (req.body && req.body.freeTierEnabled);
      if (freeTierEnabled) {
        req.session.freeTierEnabled = true;
      } else {
        delete req.session.freeTierEnabled;
      }

      // LIN-2944 P3: optional +proxy default for this local session (unset →
      // server renders active). Mirrors /test/set-session's `?proxyDefault=`.
      const proxyDefault = req.query.proxyDefault ?? (req.body && req.body.proxyDefault);
      if (proxyDefault !== undefined) {
        req.session.proxyDefault = proxyDefault === 'true' || proxyDefault === true;
      } else {
        delete req.session.proxyDefault;
      }

      req.session.save(() => res.json({ ok: true, urlKey }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
  router.get('/test/set-local-session', setLocalSession);
  // LIN-3849: add (default) or remove (`?state=none`) the session workspace's
  // runner key after the session exists, e.g. to flip a spec from "no key" to
  // "has a key". Mints on the calling worker's own urlKey through the session
  // account, which owns it unless /test/set-workspace-ownership says otherwise.
  router.post('/test/create-runner-key', async (req, res) => {
    try {
      const ws = getWorkspaceByUrlKey(req.session, req.query.urlKey);
      if (!ws) return res.status(400).json({ error: 'workspace not in session' });
      const want = req.query.state !== 'none';
      const key = await seedRunnerKey({ urlKey: ws.urlKey, workspaceId: ws.id, ownerAccountId: req.session.accountId, want });
      res.json({ ok: true, key });
    } catch (err) {
      res.status(500).json({ error: err.message, code: err.code });
    }
  });
  router.post('/test/set-local-session', setLocalSession);

  // Exercise the provider WRITE path directly (the gap this provider exists to
  // close): create an issue through the registered Local provider — not the
  // proxy — so a subsequent dashboard load proves the no-proxy write round-trip.
  router.get('/test/local-create-issue', async (req, res) => {
    try {
      const provider = getProvider('local');
      if (!provider) throw new Error('local provider not registered');
      const created = await provider.createIssue(req.query.urlKey || LOCAL_WS_URL_KEY, {
        title: req.query.title || 'Created via provider',
        projectId: 'local-proj-1',
        state: { name: 'Todo', type: 'unstarted' },
      });
      res.json({ ok: true, issue: { id: created.id, identifier: created.identifier, title: created.title } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })

  // Clear the local store partition (test teardown / isolation).
  router.get('/test/clear-local-store', async (req, res) => {
    try {
      const removed = localStore ? await localStore.clear(req.query.urlKey || LOCAL_WS_URL_KEY) : 0;
      res.json({ ok: true, removed });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })

  // Clear server.js's fetchWorkspaceIssues memo (LIN-2065): every local-provider
  // test session shares one hardcoded workspace id, so a spec reseeding a
  // materially different issue set within the 30s TTL of a prior local-provider
  // fetch needs an explicit reset to avoid reading stale data.
  router.get('/test/clear-workspace-issues-memo', (req, res) => {
    if (clearWorkspaceIssuesMemo) clearWorkspaceIssuesMemo();
    res.send('ok');
  })

  // ---------------------------------------------------------------------------
  // GitHub provider harness (LIN-178) — the abstraction's first FOREIGN backend.
  // Configures the registered `github` singleton with an in-memory fake GitHub
  // client (no network, no auth) and establishes a `provider: 'github'` session
  // whose credential is the REPO SLUG. The dashboard then renders from the fake
  // backend via the real getProviderForWorkspace + getWorkspaceToken read seam —
  // proving the canonical model survives GitHub's hostile schema end-to-end.
  // ---------------------------------------------------------------------------
  const GITHUB_WS_UUID = '44444444-4444-4444-4444-444444444444';
  // LIN-3125 Phase 3 (D-F7): server-side counters for the held-connection e2e
  // twin. The fake's installation enumeration and the singleton's auth/install
  // methods are wrapped, so `/test/github-fake-counters` can prove a held add
  // causes no auth/install round trip — the browser's `page.route` only sees
  // BROWSER traffic and cannot (see the twin's comment).
  const githubFakeCounters = { listUserInstallations: 0, beginAuth: 0, beginInstall: 0, completeAuth: 0, completeInstallation: 0 };
  let githubCountersWired = false;
  const wrapGithubMethodCounters = (provider) => {
    if (githubCountersWired) return;
    githubCountersWired = true;
    for (const m of ['beginAuth', 'beginInstall', 'completeAuth', 'completeInstallation']) {
      if (typeof provider[m] !== 'function') continue;
      const orig = provider[m].bind(provider);
      provider[m] = (...a) => { githubFakeCounters[m] += 1; return orig(...a); };
    }
  };
  // Stand-in installation access token (LIN-711/LIN-713): the binding credential
  // is the installation token, NOT the repo slug. The clientFactory seam ignores
  // it (returns the fake), but it travels through the real read/write call scope.
  const GITHUB_INSTALL_TOKEN = 'ghs_fake_installation_token';

  // POST → seeds a custom GitHub-REST-shaped `{ issues, milestones, labels }`
  //        body (falls back to defaultGitHubSeed). GET → seeds the default.
  const setGitHubSession = async (req, res) => {
    try {
      const body = req.body || {};
      const seed = (Array.isArray(body.issues) || Array.isArray(body.milestones))
        ? { issues: body.issues || [], milestones: body.milestones || [], labels: body.labels || [] }
        : defaultGitHubSeed;

      if (body.features && typeof body.features === 'object') {
        const validated = {}
        for (const [key, value] of Object.entries(body.features)) {
          if (isValidFeatureKey(key)) validated[key] = value
        }
        req.session.features = validated
      }

      // Inject a fresh fake backend for this repo. Under the GitHub App model
      // (LIN-711/LIN-713) production authenticates per-request from the binding's
      // installation token, so we wire the `clientFactory` test seam: the
      // request-time client (`_clientForToken`) resolves to the SAME fake,
      // proving the per-request read/write path offline. `client` still backs any
      // bare-string boot call, and `repo` is the "+ Add task" deep-link default.
      const provider = getProvider('github');
      if (!provider) throw new Error('github provider not registered');
      wrapGithubMethodCounters(provider);
      // LIN-3125 Phase 3: let a spec seed the held picker's scopes. `repos`
      // defaults to the single bound repo (byte-identical to before); the twin
      // passes three. `_repos` feeds `listRepos` -> `listConnectionScopes`.
      const heldRepos = Array.isArray(body.repos) && body.repos.length ? body.repos : [{ full_name: GITHUB_REPO, private: false }];
      const installations = Array.isArray(body.installations) ? body.installations : [{ id: 4242, account: { login: 'octocat' }, repositories: heldRepos }];
      const fake = createFakeGitHubClient({ [GITHUB_REPO]: seed, _repos: heldRepos, _installations: installations });
      const countingFake = {
        ...fake,
        listUserInstallations: async (...a) => { githubFakeCounters.listUserInstallations += 1; return fake.listUserInstallations(...a); },
      };
      provider.configure({ client: countingFake, clientFactory: () => countingFake, repo: GITHUB_REPO });

      // GitHub App binding shape (LIN-711): the credential is an INSTALLATION
      // TOKEN, and the repo is the binding SCOPE (not the token). The read/write
      // seam threads { token, repo } so the provider builds a request-time client
      // from the installation token. Not 'test-token', so the mock short-circuit
      // never fires.
      req.session.workspaces = [{
        id: GITHUB_WS_UUID,
        name: 'GitHub Workspace',
        urlKey: GITHUB_WORKSPACE_URL_KEY,
        provider: 'github',
        bindings: [{
          provider: 'github',
          scope: GITHUB_REPO,
          credentials: { token: GITHUB_INSTALL_TOKEN, installationId: '4242', tokenExpiresAt: Number.MAX_SAFE_INTEGER },
        }],
        credentials: { token: GITHUB_INSTALL_TOKEN, installationId: '4242' },
        accessToken: GITHUB_INSTALL_TOKEN,
        tokenExpiresAt: Number.MAX_SAFE_INTEGER,
        addedAt: Date.now(),
      }];
      req.session.activeWorkspaceId = GITHUB_WS_UUID;

      // LIN-1329 fixture re-point (Q4): `github` identity scope is the human's
      // GitHub user id (Q1), shared with GitHub Projects (Q3) — this fixture's
      // simulated human is distinct from the Projects fixture's.
      await establishAccount(req.session, accountStore, accountWorkspaceStore, 'github', 'test-github-user-id', {}, GITHUB_WS_UUID);
      const connectionBacked = wantsConnectionBacked(req);
      if (connectionBacked) {
        const conversion = await convertFixtureBinding(req, GITHUB_WS_UUID, req.session.workspaces[0].bindings[0]);
        if (!conversion.connectionBacked) throw new Error('connection-backed github fixture did not convert');
      }

      await resetSessionKeys(req);
      // Zeroed after the reset, so a refill's fetch is not counted; a spec asserts zero right after the seed (lin-3125).
      for (const k of Object.keys(githubFakeCounters)) githubFakeCounters[k] = 0;

      req.session.save(() => res.json({ ok: true, urlKey: GITHUB_WORKSPACE_URL_KEY, repo: GITHUB_REPO, ...(connectionBacked ? { connectionBacked } : {}) }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
  router.get('/test/set-github-session', setGitHubSession);
  router.post('/test/set-github-session', setGitHubSession);

  // LIN-3125 Phase 3 (D-F7): read-only server-side counters for the held e2e
  // twin. Test-only (this whole router is mounted under NODE_ENV=test).
  router.get('/test/github-fake-counters', (req, res) => res.json({ ...githubFakeCounters }));

  // Exercise the GitHub provider WRITE path directly (createIssue → fake backend),
  // so a subsequent dashboard load proves the no-proxy write round-trip.
  router.get('/test/github-create-issue', async (req, res) => {
    try {
      const provider = getProvider('github');
      if (!provider) throw new Error('github provider not registered');
      // Exercise the per-request write path: a { repo, token } binding credential
      // (LIN-713), not a bare repo slug — the same scope the proxy/seam threads.
      const created = await provider.createIssue({ repo: GITHUB_REPO, token: GITHUB_INSTALL_TOKEN }, {
        title: req.query.title || 'Created via GitHub provider',
        description: 'created in test',
        labels: [],
      });
      res.json({ ok: true, issue: { id: created.id, identifier: created.identifier, title: created.title } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  })

  // ---------------------------------------------------------------------------
  // GitHub Projects v2 provider harness (LIN-560) — a board-shaped backend.
  // Configures the registered `github-projects` singleton with an in-memory fake
  // GraphQL client (no network, no auth) and establishes a
  // `provider: 'github-projects'` session whose binding is scoped to a board
  // (`org/projectNumber`). The dashboard then renders the board through the real
  // getProviderForWorkspace + getWorkspaceCallScope read seam — proving the
  // canonical model maps a Projects v2 board's Status columns offline.
  // ---------------------------------------------------------------------------
  const GITHUB_PROJECTS_WS_UUID = '55555555-5555-5555-5555-555555555555';
  // Stand-in installation access token (mirrors the Issues harness): the binding
  // credential is the installation token, NOT the board slug. The clientFactory
  // seam ignores it (returns the fake) but it travels through the real read scope.
  const GITHUB_PROJECTS_INSTALL_TOKEN = 'ghs_fake_projects_installation_token';

  // POST → seeds a custom `{ seed }` body (the clean board shape, falls back to
  //        defaultGitHubProjectsSeed). GET → seeds the default.
  const setGitHubProjectsSession = async (req, res) => {
    try {
      const body = req.body || {};
      const seed = (body.seed && typeof body.seed === 'object') ? body.seed : defaultGitHubProjectsSeed;

      if (body.features && typeof body.features === 'object') {
        const validated = {}
        for (const [key, value] of Object.entries(body.features)) {
          if (isValidFeatureKey(key)) validated[key] = value
        }
        req.session.features = validated
      }

      // Wire the request-time path: the `clientFactory` test seam resolves the
      // per-request GraphQL client (`_clientForToken`) to the SAME fake, proving
      // the per-request read path offline. `client` backs any bare-string boot call.
      const provider = getProvider('github-projects');
      if (!provider) throw new Error('github-projects provider not registered');
      const fake = createFakeGitHubProjectsClient({ [GITHUB_PROJECTS_BOARD]: seed });
      provider.configure({ client: fake, clientFactory: () => fake });

      // GitHub App binding shape: the credential is an INSTALLATION TOKEN and the
      // board is the binding SCOPE (not the token). The read seam threads
      // { token, scope } so the provider builds a request-time client from the
      // installation token. Not 'test-token', so the mock short-circuit never fires.
      req.session.workspaces = [{
        id: GITHUB_PROJECTS_WS_UUID,
        name: 'GitHub Projects Workspace',
        urlKey: GITHUB_PROJECTS_WORKSPACE_URL_KEY,
        provider: 'github-projects',
        bindings: [{
          provider: 'github-projects',
          scope: GITHUB_PROJECTS_BOARD,
          credentials: { token: GITHUB_PROJECTS_INSTALL_TOKEN, installationId: '4243', tokenExpiresAt: Number.MAX_SAFE_INTEGER },
        }],
        credentials: { token: GITHUB_PROJECTS_INSTALL_TOKEN, installationId: '4243' },
        accessToken: GITHUB_PROJECTS_INSTALL_TOKEN,
        tokenExpiresAt: Number.MAX_SAFE_INTEGER,
        addedAt: Date.now(),
      }];
      req.session.activeWorkspaceId = GITHUB_PROJECTS_WS_UUID;

      // LIN-1329 fixture re-point (Q4): `github` identity scope is the human's
      // GitHub user id (Q1) — SAME identity provider as GitHub Issues (Q3), but
      // this fixture's simulated human is a distinct one from the Issues fixture.
      await establishAccount(req.session, accountStore, accountWorkspaceStore, 'github', 'test-github-projects-user-id', {}, GITHUB_PROJECTS_WS_UUID);
      const connectionBacked = wantsConnectionBacked(req);
      if (connectionBacked) {
        const conversion = await convertFixtureBinding(req, GITHUB_PROJECTS_WS_UUID, req.session.workspaces[0].bindings[0]);
        if (!conversion.connectionBacked) throw new Error('connection-backed github-projects fixture did not convert');
      }

      await resetSessionKeys(req);
      req.session.save(() => res.json({ ok: true, urlKey: GITHUB_PROJECTS_WORKSPACE_URL_KEY, board: GITHUB_PROJECTS_BOARD, ...(connectionBacked ? { connectionBacked } : {}) }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
  router.get('/test/set-github-projects-session', setGitHubProjectsSession);
  router.post('/test/set-github-projects-session', setGitHubProjectsSession);

  // ---------------------------------------------------------------------------
  // Jira Cloud provider harness (LIN-1885, Phase 1 of LIN-275) — a genuinely
  // hostile third-party schema, mirrors the GitHub Projects harness above.
  // Configures the registered `jira` singleton with an in-memory fake REST
  // client (no network, no Basic auth) and establishes a `provider: 'jira'`
  // session whose binding is scoped to a Jira site. The dashboard then renders
  // the site through the real getProviderForWorkspace + getWorkspaceCallScope
  // read seam — proving the status→canonical mapping (jiraStatusToType) offline.
  // ---------------------------------------------------------------------------
  const JIRA_WS_UUID = '66666666-6666-6666-6666-666666666666';
  // Stand-in Basic-auth credential (mirrors the Projects harness's stand-in
  // installation token): the binding credential is {email, apiToken}, NOT the
  // site — the clientFactory seam below (`jiraFakeFor`, LIN-1890 E6b)
  // ASSERTS this shape rather than ignoring it, but it still travels through
  // the real read scope, and it is deliberately NOT 'test-token' so the mock
  // short-circuit never fires.
  const JIRA_EMAIL = 'test-jira-user@example.com';
  const JIRA_API_TOKEN = 'fake_jira_api_token';
  // The OAuth-shaped stand-ins (LIN-1890 E6b). Same discipline as the Basic
  // pair: deliberately not 'test-token', so no mock short-circuit fires.
  const JIRA_OAUTH_ACCESS_TOKEN = 'fake_jira_oauth_access_token';
  const JIRA_CLOUD_ID = '11111111-2222-3333-4444-555555555555';
  // The connection-keyed owner record's stand-in rotating token (T27 variant only).
  const JIRA_OAUTH_REFRESH_TOKEN = 'fake_jira_oauth_refresh_token';
  // LIN-4648: every call the provider makes to the seeded default fake Jira, counted, so a spec can show a page load made
  // no Jira request (GET /test/jira-requests). Reset by each default seed; an `own: true` seed counts its own (LIN-4658).
  let jiraRequestCount = 0;
  // `onCall` is where the count lives: the default count unless an own entry passes its own.
  const countJiraRequests = (client, onCall = () => { jiraRequestCount += 1; }) => new Proxy(client, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => { onCall(); return value.apply(target, args); };
    },
  });

  // The fakes the Jira provider's request-time client resolves to (its `clientFactory` seam). `jiraDefaultFake` is the
  // last seed's: every /test/set-jira-session replaces it. LIN-4637: `jiraSignInFake` is the one the in-process
  // Atlassian sign-in reads (cloud `JIRA_OAUTH_TEST_CLOUD_ID`, where the callback above lands), set by
  // /test/seed-jira-sign-in and by nothing else; no other seed's credential is on that cloud. Playwright runs spec files
  // in parallel on one server, so before this a default reseed from another file could swap the data under a signed-in
  // walk mid-flight (finding-915f5fe5).
  let jiraDefaultFake = null;
  let jiraSignInFake = null;
  // LIN-4658: fakes a seed asked to own (`own: true` on /test/set-jira-session), by the Basic credential's email, each with
  // its own request count. Its workspace, urlKey, account and credential are its own too, so no other spec's reseed swaps
  // its data and its seed (a site past the in-progress cap) never reaches another spec. The oldest go first.
  const jiraOwnFakes = new Map();
  const JIRA_OWN_FAKES_KEPT = 16;

  // LIN-1890 E6b — the seam ASSERTS the credential it is handed.
  //
  // `clientFactory: () => fake` discarded its argument, which made the
  // fixture blind to the whole credential projection: an OAuth binding and a
  // Basic one produced identical observable behaviour, so `?authType=oauth`
  // would have changed nothing a test could see. Checking the shape here
  // turns the fixture into a real assertion about what
  // `getWorkspaceCallScope`/`getBindingCallScope` actually projected, and
  // fails LOUDLY rather than silently serving the fake to a wrong-shaped
  // credential.
  //
  // The check is on the credential's INTERNAL CONSISTENCY, deliberately not
  // against the seeding request's `authType`. `provider.configure` is a
  // PROCESS-LEVEL side effect that outlives the seeding call (the
  // detail-nonactive-binding spec depends on exactly that), so a factory
  // pinned to the last seed's auth shape becomes order-dependent: an OAuth
  // seed in one spec would make a Basic-seeded spec throw. Consistency is
  // the property actually worth asserting anyway — a projection that mixed
  // the two shapes (an OAuth token arriving in `apiToken` with no `email`,
  // which is what a regressed Basic branch produces for an OAuth binding)
  // fails this check regardless of which spec seeded last.
  //
  // LIN-4637: the fakes are read at call time, so the one factory serves whatever the latest seeds put there.
  const jiraFakeFor = (credential) => {
    if (credential?.authType === 'oauth') {
      if (!credential.accessToken || !credential.cloudId) {
        throw new Error(`jira fixture: an OAuth call scope must carry accessToken + cloudId, got ${JSON.stringify(credential)}`);
      }
      if (credential.email || credential.apiToken) {
        throw new Error(`jira fixture: an OAuth call scope must NOT carry Basic fields, got ${JSON.stringify(credential)}`);
      }
      if (credential.cloudId === JIRA_OAUTH_TEST_CLOUD_ID && jiraSignInFake) return jiraSignInFake;
    } else {
      if (!credential?.email || !credential?.apiToken) {
        throw new Error(`jira fixture: a Basic call scope must carry email + apiToken, got ${JSON.stringify(credential)}`);
      }
      if (credential.accessToken || credential.cloudId) {
        throw new Error(`jira fixture: a Basic call scope must NOT carry OAuth fields, got ${JSON.stringify(credential)}`);
      }
      const own = jiraOwnFakes.get(credential.email);
      if (own) return own.client;
    }
    return jiraDefaultFake;
  };
  // Wire the request-time path: the `clientFactory` seam resolves the per-request REST client (`_clientForCredential`)
  // to the fakes above, proving the per-request read path offline. `client` backs any boot-configured call; `site`
  // backs getCreateTaskUrl's fallback.
  const installJiraFakes = () => {
    const provider = getProvider('jira');
    if (!provider) throw new Error('jira provider not registered');
    provider.configure({ client: jiraDefaultFake, clientFactory: jiraFakeFor, site: JIRA_SITE });
  };

  // POST → seeds a custom `{ seed }` body (the clean {projects,issues} shape,
  //        falls back to defaultJiraSeed). GET → seeds the default.
  const setJiraSession = async (req, res) => {
    try {
      const body = req.body || {};
      const seed = (body.seed && typeof body.seed === 'object') ? body.seed : defaultJiraSeed;
      // LIN-1890 E6b: `?authType=oauth` seeds the OAUTH binding shape LIN-1887
      // writes (Bearer access token + cloudId), not Phase 1's Basic
      // {email, apiToken}. Default stays Basic so every existing caller — and
      // the production-validated Phase 1 shape — is byte-identical.
      const authType = (body.authType || req.query.authType) === 'oauth' ? 'oauth' : 'basic';

      if (body.features && typeof body.features === 'object') {
        const validated = {}
        for (const [key, value] of Object.entries(body.features)) {
          if (isValidFeatureKey(key)) validated[key] = value
        }
        req.session.features = validated
      }

      // LIN-4658: `own: true` seeds a fake no other seed replaces, behind its own workspace, urlKey, account and email.
      const own = body.own === true;
      const ownTag = own ? crypto.randomBytes(4).toString('hex') : null;
      if (own && authType === 'oauth') throw new Error('an own jira fixture is Basic only');
      const wsId = own ? crypto.randomUUID() : JIRA_WS_UUID;
      const urlKey = own ? `${JIRA_WORKSPACE_URL_KEY}-${ownTag}` : JIRA_WORKSPACE_URL_KEY;
      const email = own ? `own-${ownTag}@example.com` : JIRA_EMAIL;
      if (own) {
        const entry = { urlKey, count: 0, client: null };
        entry.client = countJiraRequests(createFakeJiraClient(seed), () => { entry.count += 1; });
        jiraOwnFakes.set(email, entry);
        while (jiraOwnFakes.size > JIRA_OWN_FAKES_KEPT) jiraOwnFakes.delete(jiraOwnFakes.keys().next().value);
        if (!jiraDefaultFake) jiraDefaultFake = countJiraRequests(createFakeJiraClient(defaultJiraSeed));
      } else {
        // LIN-4648 counts the seeded fake's calls (GET /test/jira-requests); each seed restarts the count.
        jiraDefaultFake = countJiraRequests(createFakeJiraClient(seed));
        jiraRequestCount = 0;
      }
      installJiraFakes();

      // Jira Basic-auth binding shape (LIN-1885 beat 2): the credential is
      // {email, apiToken} and the SITE is the binding SCOPE (not the token).
      // The read seam threads {email, apiToken, site} so the provider builds a
      // request-time client from the credential. tokenExpiresAt:MAX_SAFE_INTEGER
      // mirrors what routes/jira-auth.js's real link handler writes.
      //
      // The OAuth arm (LIN-1890 E6b) mirrors what `completeJiraNewLogin` writes:
      // `authType: 'oauth'` + `cloudId` in the binding credentials, a REAL finite
      // expiry (never the Basic path's MAX_SAFE_INTEGER sentinel, which on an
      // OAuth binding is the lie LIN-1887 removed), and no `email`.
      const credentials = authType === 'oauth'
        ? { token: JIRA_OAUTH_ACCESS_TOKEN, authType: 'oauth', cloudId: JIRA_CLOUD_ID, tokenExpiresAt: Date.now() + 3600_000 }
        : { token: JIRA_API_TOKEN, email, tokenExpiresAt: Number.MAX_SAFE_INTEGER };
      req.session.workspaces = [{
        id: wsId,
        name: 'Jira Workspace',
        urlKey,
        provider: 'jira',
        bindings: [{
          provider: 'jira',
          scope: JIRA_SITE,
          credentials,
        }],
        credentials: { ...credentials },
        accessToken: credentials.token,
        tokenExpiresAt: credentials.tokenExpiresAt,
        addedAt: Date.now(),
      }];
      req.session.activeWorkspaceId = wsId;

      // LIN-1329 fixture re-point: `jira` identity scope is the human's Jira
      // accountId (mirrors routes/jira-auth.js's real establishAccount call).
      await establishAccount(req.session, accountStore, accountWorkspaceStore, 'jira', own ? `test-jira-account-${ownTag}` : 'test-jira-account-id', {}, wsId);
      // LIN-4663 (decision-15b9423e, reversing ruling lin3127-jira-basic-retention): a Basic seed is ALWAYS
      // connection-backed, own seeds included, as the real Basic link seam now writes it; the API token lives in the
      // Connection row, not the session. An OAuth seed keeps the opt-in `connectionBacked` variant.
      const connectionBacked = authType !== 'oauth' || wantsConnectionBacked(req);
      if (authType !== 'oauth') {
        if (wantsUnreadable(req)) throw new Error('credentialUnreadable needs connectionBacked: the unreadable jira fixture is the connection-backed OAuth one');
        await convertJiraBasicFixture(req, wsId, urlKey, req.session.workspaces[0].bindings[0]);
      } else if (connectionBacked) {
        const conversion = await convertFixtureBinding(req, wsId, req.session.workspaces[0].bindings[0], JIRA_OAUTH_REFRESH_TOKEN);
        if (!conversion.connectionBacked) throw new Error('connection-backed jira fixture did not convert');
        // LIN-4672: leave the stored credential as a key or storage fault would (see `plantUnreadableCredentials`).
        if (wantsUnreadable(req)) {
          await plantUnreadableCredentials({ ownerAccountId: req.session.accountId, urlKey, provider: 'jira', connectionId: conversion.connectionId, credentials });
        }
      } else if (wantsUnreadable(req)) {
        throw new Error('credentialUnreadable needs connectionBacked: the unreadable jira fixture is the connection-backed OAuth one');
      }

      // LIN-4688: `registry: true` writes the urlKey registry row the real Jira link seams write (routes/jira-auth.js,
      // through lib/workspace-registry.js), so a signed-out Copy token can find the workspace's provider. Written straight
      // to the store, as /test/seed-task-page-records does: this file stays off the bind-site helper (LIN-3700 census).
      // Opt-in: every other caller's fixture stays as it was.
      if (body.registry === true && workspaceStore) await workspaceStore.registerWorkspace({ id: wsId, urlKey, provider: 'jira' });

      await resetSessionKeys(req);
      req.session.save(() => res.json({ ok: true, urlKey, site: JIRA_SITE, ...(connectionBacked ? { connectionBacked } : {}) }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
  router.get('/test/set-jira-session', setJiraSession);
  router.post('/test/set-jira-session', setJiraSession);
  // LIN-4648: how many calls the provider has made to the seeded fake Jira since the last seed.
  // LIN-4658: `?urlKey=` answers an own seed's count (by its workspace's urlKey) instead of the default fake's.
  router.get('/test/jira-requests', (req, res) => {
    const urlKey = typeof req.query.urlKey === 'string' ? req.query.urlKey : null;
    const own = urlKey ? [...jiraOwnFakes.values()].find((entry) => entry.urlKey === urlKey) : null;
    if (urlKey && !own) return res.status(404).json({ error: `no own jira seed for ${urlKey}` });
    res.json({ count: own ? own.count : jiraRequestCount });
  });

  // LIN-4637: seed the fake the real Jira OAuth sign-in reads (POST `{ seed }`, else defaultJiraSeed), and nothing else:
  // no session, no workspace, no per-key reset, and every other spec's default fake left as it is. A spec that drives
  // the begin and callback legs seeds here first. Before any default seed exists one is made, so the factory is installed
  // (without it the callback's identity probe would build a real client and reach Atlassian).
  // The callback puts the workspace in the session; the spec then calls /test/reset-session-keys for it (below).
  router.post('/test/seed-jira-sign-in', (req, res) => {
    try {
      const seed = (req.body?.seed && typeof req.body.seed === 'object') ? req.body.seed : defaultJiraSeed;
      jiraSignInFake = createFakeJiraClient(seed);
      if (!jiraDefaultFake) jiraDefaultFake = countJiraRequests(createFakeJiraClient(defaultJiraSeed));
      installJiraFakes();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // LIN-4637 (finding-7515d097): the per-key reset for the workspaces the CURRENT session holds, and nothing else. The
  // sign-in seed above runs before any workspace exists, so it cannot reset one; the callback is what puts the workspace
  // in the session. Every spec that signs in through the real callback calls this straight after it, so the workspace's
  // held state (LIN-4648's page copies among it) is dropped and refilled from this seed: two sign-in specs land on the
  // same urlKey and account, and without it the second is served the first one's Home.
  router.post('/test/reset-session-keys', async (req, res) => {
    try {
      if (!req.session.workspaces?.length) return res.status(400).json({ error: 'no workspace in this session: sign in first' });
      await resetSessionKeys(req);
      res.json({ ok: true, urlKeys: req.session.workspaces.map((ws) => ws.urlKey) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // LIN-4637: a stand-in OpenRouter key on the CURRENT session, and nothing else. A spec that signs in through a real
  // callback (which regenerates the session) cannot use the seeding seams' `openRouterConnected`, since each of them
  // replaces the session's workspaces. The key only lets the ✦ action render enabled: the spec stubs the recommend
  // stream in the browser, so no request ever reaches OpenRouter with it.
  router.post('/test/set-openrouter-key', (req, res) => {
    req.session.openRouterApiKey = TEST_OPENROUTER_KEY;
    req.session.save(() => res.json({ ok: true }));
  });

  // LIN-2625: e2e-only seeding for the Flight Companion playbook (the
  // `companion:v1:<urlKey>` record's `notes` field), so a spec can prove the
  // page's empty state renders a fixture playbook's open promises without
  // driving a real chat turn. Writes ONLY this test-only fixture path — never
  // a stand-in for the real `remember` tool / turn-core write, which stays
  // exercised by the unit suite (tests/unit/agent-turn-core.test.js).
  router.post('/test/set-flight-companion-playbook', async (req, res) => {
    try {
      if (!observerStateStore) throw new Error('observerStateStore not configured');
      const urlKey = (req.body && req.body.urlKey) || '';
      const playbook = (req.body && req.body.playbook) || '';
      if (!urlKey) return res.status(400).json({ error: 'urlKey is required' });
      const instanceKey = `companion:v1:${urlKey}`;
      const envelope = await observerStateStore.ensureSeeded(instanceKey, {
        v: 1, lastCensusStateHash: null, lastCensusSnapshot: null, lastTurnAt: null,
        turnReservedUntil: null, reservationId: null, notes: '',
      });
      await observerStateStore.advance(
        instanceKey, envelope.rev, { ...envelope.state, notes: playbook },
        { reason: 'test-fixture' }
      );
      res.json({ ok: true, urlKey, playbook });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // LIN-3247: prime the run-evidence fail-open PR-status cache so the session
  // page can be exercised hermetically (no live GitHub read). Body:
  // `{ repo, number, readable, state?, merged?, headSha?, checks?, reason? }`.
  // LIN-3251 (RC2): the SAME value also primes the pr-state route's own
  // whole-reader cache, so the header PR line is hermetic too.
  router.post('/test/seed-pr-status', (req, res) => {
    const { repo, number, readable, state = null, merged = false, headSha = null, checks = [], reason = 'not checked' } = req.body || {};
    if (!repo || number === undefined) return res.status(400).json({ error: 'repo and number are required' });
    const value = readable
      ? { repo, readable: true, number: Number(number), state, merged: !!merged, head: { ref: null, sha: headSha }, ref: headSha, checks }
      : { repo, readable: false, state: 'unknown', reason };
    primeFailOpenPrStatus({ repo, number, value });
    primePrStateCache({ repo, number, value });
    res.json({ ok: true });
  });

  router.get('/test/clear-pr-status', (req, res) => {
    clearFailOpenPrStatus();
    clearPrStateCache();
    res.json({ ok: true });
  });

  // LIN-3251 (RC2): how many real upstream GitHub fetches the pr-state route has
  // made since the last clear — an e2e asserts 0 when the cache is primed.
  router.get('/test/pr-state-upstream-count', (req, res) => {
    res.json({ count: prStateUpstreamFetchCount() });
  });

  return router;
}
