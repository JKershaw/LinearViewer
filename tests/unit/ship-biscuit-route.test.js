// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Structural guards for routes/ship-biscuit.js — the editor-in-chief LLM call wiring
 * (LIN-1185).
 *
 * The live editor round-trip runs against OpenRouter, not in CI, so these pin the
 * regression-catching invariants CI *can* assert without a network call. The
 * behavioural half (a truncated reply is a failure, not a quiet edition) lives in
 * tests/unit/ship-biscuit-editor.test.js against the pure assessEditorOutcome seam;
 * these confirm the route actually wires that seam and the raised token budget.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createShipBiscuitRoutes } from '../../routes/ship-biscuit.js';
import { formatEditionContext } from '../../lib/ship-biscuit.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROUTE_SRC = readFileSync(join(__dirname, '../../routes/ship-biscuit.js'), 'utf8');

describe('ship-biscuit editor-call budget wiring (LIN-1185)', () => {
  test('routes the editor call through resolveReasoningBudget, not a fixed cap', () => {
    assert.match(ROUTE_SRC, /resolveReasoningBudget\s*\(\s*\{\s*model:\s*modelId/);
    // The old fixed cap that truncated busy weeks must be gone.
    assert.doesNotMatch(ROUTE_SRC, /maxTokens:\s*1600/);
    // The editor call passes the derived reasoning + maxTokens through to streamChat.
    assert.match(ROUTE_SRC, /maxTokens,\s*reasoning/);
  });

  test('captures finishReason from the streamChat done event', () => {
    assert.match(ROUTE_SRC, /type\s*===\s*'done'/);
    assert.match(ROUTE_SRC, /finishReason\s*=\s*data\?\.finishReason/);
  });

  test('surfaces a non-quiet parse failure instead of degrading to a quiet edition', () => {
    // The failure branch asks assessEditorOutcome and THROWS an editorFailure …
    assert.match(ROUTE_SRC, /assessEditorOutcome\s*\(\s*body\s*,\s*finishReason\s*\)/);
    assert.match(ROUTE_SRC, /editorFailure/);
    // … it does NOT reassign body to a quiet edition on that path (the old silent
    // degrade). buildQuietEdition survives only for the genuinely-quiet window.
    const quietCalls = ROUTE_SRC.match(/buildQuietEdition\s*\(/g) || [];
    assert.strictEqual(quietCalls.length, 1, 'buildQuietEdition should only serve the real quiet-window path');
    assert.doesNotMatch(ROUTE_SRC, /empty→quiet/);
  });

  test('the outer handler maps an editorFailure to a clear, retryable error', () => {
    assert.match(ROUTE_SRC, /error\.editorFailure/);
    // Post LIN-1203 the error rides through the keepalive guard, so the 502 is
    // emitted via keepalive.send (works whether or not the guard already flushed)
    // rather than a bare res.status(502).
    assert.match(ROUTE_SRC, /keepaliveError\(\s*keepalive,\s*502/);
  });
});

describe('ship-biscuit H12 keepalive guard (LIN-1203)', () => {
  test('imports and arms the shared http-keepalive guard', () => {
    assert.match(ROUTE_SRC, /import\s*\{\s*armKeepalive\s*\}\s*from\s*'\.\.\/lib\/http-keepalive\.js'/);
    // Armed once, before the slow gather + editor-in-chief call.
    assert.match(ROUTE_SRC, /const keepalive = armKeepalive\(res\)/);
  });

  test('every terminal response inside the guarded path rides through keepalive.send', () => {
    // Success edition, the free-tier 429, and both error branches must all use
    // keepalive.send so they stay valid after the guard flushes HTTP 200 past H12.
    assert.match(ROUTE_SRC, /keepalive\.send\(200,\s*\{\s*edition:\s*saved\s*\}\)/);
    assert.match(ROUTE_SRC, /keepaliveError\(keepalive,\s*429/);
    assert.match(ROUTE_SRC, /keepaliveError\(keepalive,\s*401/);
    // Guard is torn down before every send (no dangling heartbeat interval).
    assert.match(ROUTE_SRC, /keepalive\.stop\(\)/);
    // The old unguarded success/error response shapes must be gone from the handler.
    assert.doesNotMatch(ROUTE_SRC, /res\.json\(\{\s*edition:\s*saved\s*\}\)/);
  });
});

// ─── Behavioural coverage of the flushed branch (LIN-1203 close-out) ───────────
// The structural guards above pin that the handler WIRES keepalive.send; this
// drives the flushed branch itself — the flush-HTTP-200 → heartbeat → post-flush
// keepalive.send path that is the entire point of the fix and that the review
// ledger flagged as not exercised end-to-end (mocked AI never trips the 25s
// delayMs in CI). Rather than a real Heroku >30s generation, this forces the
// timers so the guard flushes, then asserts the edition still rides through
// res.end on the committed-200 path — the reviewer's stated alternative discharge,
// mirroring the LIN-615 dashboard keepalive test.

// A res that records both the flushed-heartbeat path (status/setHeader/flushHeaders/
// write/end) and the fast json() path.
function makeFlushRes() {
  return {
    statusCode: 200,
    headers: {},
    flushedHeaders: false,
    writes: [],
    endedWith: undefined,
    jsonBody: null,
    writableEnded: false,
    destroyed: false,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; },
    flushHeaders() { this.flushedHeaders = true; return this; },
    write(chunk) { this.writes.push(chunk); return true; },
    json(b) { this.jsonBody = b; return this; },
    end(b) { this.endedWith = b; this.writableEnded = true; return this; }
  };
}

// Grab the actual route handler (last in the route stack, after workspaceFromUrl).
function getRouteHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

describe('ship-biscuit generate survives H12 via the flushed keepalive branch (LIN-1203 close-out)', () => {
  test('a >25s generation flushes 200 + a heartbeat, then delivers the edition via res.end', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

    // Stall the first gather read so the handler stays pending past the 25s flush
    // threshold — the same stall-then-release technique as the LIN-615 test.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });

    const router = createShipBiscuitRoutes({
      workspaceFromUrl: (req, res, next) => next(),
      freeTierStore: { async tryUse() { return { allowed: true }; } },
      workspacePreferencesStore: null,
      getOpenRouterSource: () => 'oauth',
      getDeployInfo: () => ({}),
      observationSessionsStore: { async findByWorkspace() { await gate; return { runs: [] }; } },
      agentStatusStore: { async listStatus() { return { items: [] }; } },
      llmCallLogStore: { async listInHorizon() { return []; } },
      fetchWorkspaceIssues: async () => [],
      shipBiscuitHistoryStore: { async save(_urlKey, edition) { return { id: 'ed-1', ...edition }; } }
    });

    const handler = getRouteHandler(router, 'post', '/workspace/:urlKey/api/ship-biscuit/generate');
    // shipBiscuit flag on + a session OpenRouter key so we clear the pre-guard
    // 503; empty sources make the window quiet, so no real LLM call is made.
    const req = {
      workspace: { urlKey: 'ws-a', name: 'Alpha' },
      session: { features: { shipBiscuit: true }, openRouterApiKey: 'sk-test' },
      body: {}
    };
    const res = makeFlushRes();

    const done = handler(req, res);

    // Past the 25s flush threshold: HTTP 200 + JSON committed, no body yet.
    t.mock.timers.tick(25_000);
    assert.equal(res.flushedHeaders, true, 'keepalive flushed headers before the slow gather finished');
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['Content-Type'], /application\/json/);
    assert.equal(res.endedWith, undefined, 'no body committed yet — still gathering past H12');

    // One heartbeat interval later: a single JSON-safe whitespace byte.
    t.mock.timers.tick(15_000);
    assert.ok(res.writes.includes(' '), 'a keepalive heartbeat space was written past the H12 cap');

    // Release the stalled gather; the edition now rides the *flushed* send path.
    release();
    await done;

    // The client receives the edition via res.end (committed-200), NOT an H12/timeout error.
    assert.ok(res.endedWith, 'final edition delivered via res.end on the committed-200 path');
    const body = JSON.parse(res.endedWith);
    assert.ok(body.edition, 'the client receives the edition instead of a timeout/network error');
    assert.equal(res.statusCode, 200);
    assert.ok(body.edition.frontPage && Array.isArray(body.edition.index), 'a well-formed edition body');
    // The fast json() path must NOT have been used — the whole point is the flushed branch.
    assert.equal(res.jsonBody, null, 'edition rode the flushed res.end path, not the fast res.json path');
  });
});

// ─── LIN-1212: roadmap report-history source wiring ────────────────────────────

describe('ship-biscuit roadmap report-history source wiring (LIN-1212)', () => {
  test('destructures reportHistoryStore and window-filters getLatest into the model', () => {
    // The factory accepts the store …
    assert.match(ROUTE_SRC, /reportHistoryStore/);
    // … and the gather guards the read + degrades to null exactly like the others,
    // so a store miss/error never errors the generate path.
    assert.match(ROUTE_SRC, /reportHistoryStore\s*\?\s*reportHistoryStore\.getLatest\([^)]*\)\.catch\(\(\)\s*=>\s*null\)/);
    // … and the result is threaded into the deterministic model.
    assert.match(ROUTE_SRC, /roadmapReport,/);
  });
});

describe('ship-biscuit generate threads the latest roadmap report into the edition (LIN-1212)', () => {
  // provider:'local' + NODE_ENV=test ⇒ shouldMockAi is true, so a non-quiet edition
  // is built deterministically (buildMockEdition) with NO OpenRouter call.
  const baseStores = () => ({
    workspaceFromUrl: (req, res, next) => next(),
    freeTierStore: { async tryUse() { return { allowed: true }; } },
    workspacePreferencesStore: null,
    getOpenRouterSource: () => 'oauth',
    getDeployInfo: () => ({}),
    observationSessionsStore: { async findByWorkspace() { return { runs: [] }; } },
    agentStatusStore: { async listStatus() { return { items: [] }; } },
    llmCallLogStore: { async listInHorizon() { return []; } },
    fetchWorkspaceIssues: async () => [],
    shipBiscuitHistoryStore: { async save(_urlKey, edition) { return { id: 'ed-1', ...edition }; } },
  });

  async function generate(stores) {
    const router = createShipBiscuitRoutes(stores);
    const handler = getRouteHandler(router, 'post', '/workspace/:urlKey/api/ship-biscuit/generate');
    const req = {
      workspace: { urlKey: 'ws-a', name: 'Alpha', provider: 'local' },
      session: { features: { shipBiscuit: true } },
      body: {},
    };
    const res = makeFlushRes();
    await handler(req, res);
    return res;
  }

  test('an in-window roadmap report becomes a grounded, non-quiet edition', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const report = {
        id: 'rep-1',
        generatedAt: new Date().toISOString(), // now → inside every window
        northStar: 'Ship faster',
        narrative: { digest: 'Steady progress.', technical: null, product: null },
        orientation: [{ identifier: 'LIN-9', bearing: 'toward', reason: 'core path', archived: false }],
      };
      const res = await generate({ ...baseStores(), reportHistoryStore: { async getLatest() { return report; } } });
      const edition = res.jsonBody?.edition;
      assert.ok(edition, 'an edition was returned');
      assert.equal(edition.isQuiet, false, 'the in-window roadmap report makes the edition non-quiet');
      assert.equal(edition.model, 'mock');
      const refIds = edition.index.flatMap(s => s.sourceRefs.map(r => r.id));
      assert.ok(refIds.includes('roadmap:rep-1'), 'the roadmap source is grounded into the edition');
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  test('a report-history store miss degrades to no roadmap source without erroring', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const res = await generate({ ...baseStores(), reportHistoryStore: { async getLatest() { throw new Error('boom'); } } });
      const edition = res.jsonBody?.edition;
      assert.ok(edition, 'the generate path still returns an edition');
      assert.equal(res.statusCode, 200, 'the store error does not surface as an HTTP error');
      // No sources at all → an honest quiet edition, never a crash.
      assert.equal(edition.isQuiet, true);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  test('a STALE (out-of-window) roadmap report leaves the edition quiet', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const stale = {
        id: 'rep-old',
        generatedAt: new Date(Date.now() - 60 * 86400000).toISOString(), // 60 days ago, past the month ceiling
        northStar: 'Ship faster',
        narrative: { digest: 'Old news.', technical: null, product: null },
        orientation: [],
      };
      const res = await generate({ ...baseStores(), reportHistoryStore: { async getLatest() { return stale; } } });
      const edition = res.jsonBody?.edition;
      assert.ok(edition);
      assert.equal(edition.isQuiet, true, 'a stale report must not force a loud edition (quiet-window honesty)');
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

// ─── LIN-3658: the free-tier refusal body on the keepalive transport ───────────

describe('ship-biscuit generate 429s a free-tier denial with the exact error + freeTier body (LIN-3658)', () => {
  test('a free-tier session denied by the store gets {error, freeTier:{used,remaining,limit,resetsAt}} in that order', async () => {
    const keys = ['NODE_ENV', 'OPENROUTER_API_KEY', 'OPENROUTER_FREE_TIER_KEY'];
    const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    // NODE_ENV stays off 'test': the real editor path (not the offline mock) is
    // the one that charges the free tier.
    process.env.NODE_ENV = 'production';
    delete process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_FREE_TIER_KEY = 'free-tier-test-key';
    try {
      const tryUseCalls = [];
      const router = createShipBiscuitRoutes({
        workspaceFromUrl: (req, res, next) => next(),
        freeTierStore: {
          async tryUse(urlKey) {
            tryUseCalls.push(urlKey);
            return { allowed: false, reason: 'Free tier limit reached', remaining: 0, limit: 10, resetsAt: '2026-09-01T00:00:00.000Z' };
          },
        },
        workspacePreferencesStore: null,
        getOpenRouterSource: () => 'free',
        getDeployInfo: () => ({}),
        observationSessionsStore: { async findByWorkspace() { return { runs: [] }; } },
        agentStatusStore: { async listStatus() { return { items: [] }; } },
        llmCallLogStore: { async listInHorizon() { return []; } },
        fetchWorkspaceIssues: async () => [],
        // An in-window roadmap report makes the window non-quiet, so the handler
        // reaches the one paid call (and its free-tier gate).
        reportHistoryStore: {
          async getLatest() {
            return {
              id: 'rep-1', generatedAt: new Date().toISOString(), northStar: 'Ship faster',
              narrative: { digest: 'Steady progress.', technical: null, product: null },
              orientation: [{ identifier: 'LIN-9', bearing: 'toward', reason: 'core path', archived: false }],
            };
          },
        },
        shipBiscuitHistoryStore: { async save(_urlKey, edition) { return { id: 'ed-1', ...edition }; } },
      });
      const handler = getRouteHandler(router, 'post', '/workspace/:urlKey/api/ship-biscuit/generate');
      const req = {
        workspace: { urlKey: 'ws-a', name: 'Alpha' },
        session: { features: { shipBiscuit: true } },
        body: {},
      };
      const res = makeFlushRes();
      await handler(req, res);

      assert.equal(res.statusCode, 429);
      assert.equal(
        JSON.stringify(res.jsonBody),
        '{"error":"Free tier limit reached","freeTier":{"used":true,"remaining":0,"limit":10,"resetsAt":"2026-09-01T00:00:00.000Z"}}'
      );
      assert.deepEqual(tryUseCalls, ['ws-a'], 'the gate charged the store once');
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
      }
    }
  });
});

describe('ship-biscuit Weather reads the calls through cost-read (LIN-4179, change d)', () => {
  test('a null call cost is counted as not priced, never as $0, and the 30-day horizon is passed', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    try {
      const reads = [];
      const saved = [];
      const report = {
        id: 'rep-1', generatedAt: new Date().toISOString(), northStar: 'Ship faster',
        narrative: { digest: 'Steady progress.', technical: null, product: null },
        orientation: [{ identifier: 'LIN-9', bearing: 'toward', reason: 'core path', archived: false }],
      };
      const router = createShipBiscuitRoutes({
        workspaceFromUrl: (req, res, next) => next(),
        freeTierStore: { async tryUse() { return { allowed: true }; } },
        workspacePreferencesStore: null,
        getOpenRouterSource: () => 'oauth',
        getDeployInfo: () => ({}),
        observationSessionsStore: { async findByWorkspace() { return { runs: [] }; } },
        agentStatusStore: { async listStatus() { return { items: [] }; } },
        llmCallLogStore: {
          async listInHorizon(urlKey, opts) {
            reads.push({ urlKey, opts });
            return [
              { feature: 'review', cost: 0.33, timestamp: new Date(), totalTokens: 10 },
              { feature: 'scan', cost: null, timestamp: new Date(), totalTokens: 5 },
            ];
          },
        },
        fetchWorkspaceIssues: async () => [],
        reportHistoryStore: { async getLatest() { return report; } },
        shipBiscuitHistoryStore: { async save(_urlKey, edition) { saved.push(edition); return { id: 'ed-1', ...edition }; } },
      });
      const handler = getRouteHandler(router, 'post', '/workspace/:urlKey/api/ship-biscuit/generate');
      const res = makeFlushRes();
      await handler({
        workspace: { urlKey: 'ws-a', name: 'Alpha', provider: 'local' },
        session: { features: { shipBiscuit: true } },
        body: {},
      }, res);

      assert.equal(res.statusCode, 200);
      assert.equal(reads.length, 1, 'the route read the calls once');
      assert.equal(reads[0].urlKey, 'ws-a');
      assert.ok(reads[0].opts?.since instanceof Date, 'the read is bounded by a `since` horizon');
      const weather = saved[0]?.weather;
      assert.ok(weather, 'the edition carries the Weather figure');
      assert.equal(weather.totalCalls, 2);
      assert.equal(weather.unpricedCalls, 1, 'the null-cost call is counted as not priced');
      assert.equal(weather.pricedUsd, 0.33, 'the null cost adds nothing to the priced sum');
      // The editor context line the model is given (formatEditionContext is what buildEditorMessages sends).
      assert.match(formatEditionContext({ ...saved[0], counts: { runs: 0, status: 0, tasks: 0, roadmap: 0, total: 0 }, sources: [], isQuiet: false, windowDays: 7, generatedAt: saved[0].since }),
        /By the numbers: 2 AI call\(s\), \$0\.3300, 1 not priced, 15 token\(s\)\./);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

// ─── LIN-4500: landed work from merges and the tracker ─────────────────────────

async function inTestEnv(fn) {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
  }
}

// Stores for a generate call. Every read is an empty, successful one unless overridden.
// `saved` and `tryUses` record writes and free-tier charges, so a test can assert none happened.
function landedStores(overrides = {}) {
  const saved = [];
  const tryUses = [];
  const merges = [];
  return {
    saved, tryUses, merges,
    deps: {
      workspaceFromUrl: (req, res, next) => next(),
      freeTierStore: { async tryUse(urlKey) { tryUses.push(urlKey); return { allowed: true }; } },
      workspacePreferencesStore: null,
      getOpenRouterSource: () => 'oauth',
      getDeployInfo: () => ({}),
      observationSessionsStore: { async findByWorkspace() { return { runs: [] }; } },
      agentStatusStore: { async listStatus() { return { items: [] }; } },
      llmCallLogStore: { async listInHorizon() { return []; } },
      closeOutEventsStore: { async listMergedSince(args) { merges.push(args); return []; } },
      fetchWorkspaceIssues: async () => [],
      reportHistoryStore: { async getLatest() { return null; } },
      shipBiscuitHistoryStore: { async save(_urlKey, edition) { saved.push(edition); return { id: `ed-${saved.length}`, ...edition }; } },
      ...overrides,
    },
  };
}

async function generateWith(deps) {
  const router = createShipBiscuitRoutes(deps);
  const handler = getRouteHandler(router, 'post', '/workspace/:urlKey/api/ship-biscuit/generate');
  const req = {
    workspace: { urlKey: 'ws-a', name: 'Alpha', provider: 'local' },
    session: { features: { shipBiscuit: true } },
    body: {},
  };
  const res = makeFlushRes();
  await handler(req, res);
  return res;
}

const RECENT = () => new Date(Date.now() - 86400000).toISOString();

describe('ship-biscuit reads landed work from merges and the tracker (LIN-4500)', () => {
  test('the route no longer reads task snapshots at all', () => {
    assert.doesNotMatch(ROUTE_SRC, /taskSnapshotStore|listByWorkspace/);
    assert.match(ROUTE_SRC, /closeOutEventsStore\.listMergedSince\(\{\s*urlKey:\s*workspace\.urlKey,\s*since:\s*range\.since\s*\}\)/);
  });

  test('a merged PR and a tracker completion lead the edition, as one landed slice', () => {
    return inTestEnv(async () => {
      const at = RECENT();
      const { deps, merges } = landedStores({
        closeOutEventsStore: { async listMergedSince(args) { merges.push(args); return [{ prUrl: 'https://github.com/acme/app/pull/7', issueIdentifier: 'LIN-7', mergedAt: at }]; } },
        fetchWorkspaceIssues: async () => [{ identifier: 'LIN-7', title: 'Seal the hatch', state: { type: 'completed' }, completedAt: at }],
      });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 200);
      const edition = res.jsonBody.edition;
      assert.equal(edition.isQuiet, false);
      assert.equal(edition.index[0].sourceRefs[0].id, 'landed:LIN-7');
      assert.equal(edition.frontPage.headline, 'Seal the hatch — finished, and its PR merged');
      assert.equal(merges.length, 1);
      assert.equal(merges[0].urlKey, 'ws-a');
      assert.ok(merges[0].since instanceof Date, 'the merge read is bounded by the window start');
    });
  });

  test('a rejected tracker read with nothing else to report is a retryable 502: nothing saved, nothing charged', () => {
    return inTestEnv(async () => {
      const { deps, saved, tryUses } = landedStores({ fetchWorkspaceIssues: async () => { throw new Error('expired token'); } });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 502);
      assert.match(res.jsonBody.error, /Couldn't read the tracker, try again\./);
      assert.deepEqual(saved, [], 'a "couldn\'t read" edition is never saved over the last good one');
      assert.deepEqual(tryUses, [], 'no free-tier charge for a read that failed');
    });
  });

  test('an absent tracker dependency counts as unread, not as an empty success', () => {
    return inTestEnv(async () => {
      const { deps, saved } = landedStores({ fetchWorkspaceIssues: undefined });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 502);
      assert.deepEqual(saved, []);
    });
  });

  test('a tracker read that returns something other than a list counts as unread', () => {
    return inTestEnv(async () => {
      const { deps, saved } = landedStores({ fetchWorkspaceIssues: async () => null });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 502);
      assert.deepEqual(saved, []);
    });
  });

  test('a failed tracker read beside a merge builds the edition from the merge, not a quiet edition', () => {
    return inTestEnv(async () => {
      const at = RECENT();
      const { deps, saved } = landedStores({
        closeOutEventsStore: { async listMergedSince() { return [{ prUrl: 'https://github.com/acme/app/pull/8', issueIdentifier: 'LIN-8', mergedAt: at }]; } },
        fetchWorkspaceIssues: async () => { throw new Error('rate limited'); },
      });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 200);
      const edition = res.jsonBody.edition;
      assert.equal(edition.isQuiet, false, 'an unread tracker is never a quiet edition');
      assert.equal(edition.index[0].sourceRefs[0].id, 'landed:LIN-8');
      assert.equal(saved.length, 1);
    });
  });

  test('a failed tracker read beside a roadmap report builds the edition, not a 502', () => {
    return inTestEnv(async () => {
      const { deps } = landedStores({
        fetchWorkspaceIssues: async () => { throw new Error('rate limited'); },
        reportHistoryStore: { async getLatest() { return { id: 'rep-u', generatedAt: RECENT(), northStar: 'Ship', narrative: { digest: 'Steady.' }, orientation: [] }; } },
      });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 200, 'background sources are still reported');
      assert.equal(res.jsonBody.edition.isQuiet, false);
    });
  });

  test('a tracker read that succeeds and is empty is the honest quiet edition, not a 502', () => {
    return inTestEnv(async () => {
      const { deps, saved } = landedStores({ fetchWorkspaceIssues: async () => [] });
      const res = await generateWith(deps);
      assert.equal(res.statusCode, 200);
      assert.equal(res.jsonBody.edition.isQuiet, true);
      assert.equal(res.jsonBody.edition.model, 'quiet');
      assert.equal(saved.length, 1);
    });
  });
});
