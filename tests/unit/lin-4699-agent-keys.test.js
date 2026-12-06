// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4699: agent keys you can tell apart. Settings › Agent access groups every agent key by who made
 * it (by hand, a copied prompt, a run), names each in plain words with what it can do, states lifetimes
 * that are true for every key in a group, and the sidebar counts exactly the by-hand group.
 *
 * Driven end to end on a REAL MangoDB engine (tests/fixtures/mango-tmpdir.js): every kind of key is minted
 * through the path that really mints it (the Settings / Copy route, the purpose copies, the dispatch
 * preamble's provisionBootstrapToken, a refire-broker-shaped dispatch mint), picked up through the real
 * exchange, and read back through the real Settings router.
 *
 * Witnesses (the plan's):
 *  1. Every kind lands in its group, and the sidebar count equals the by-hand group. Fails before LIN-4699
 *     for the three "Can start runs" kinds (driver copy, read-write + dispatch copy, a run with grants),
 *     which were listed and counted as keys a person made.
 *  2. Lifetime words: each group's note states hours that equal the real expiresAt deltas of its keys.
 *  3. No raw label reaches the page, and every label a mint site in lib/ or routes/ uses has words.
 *  4. The list route gains `origin` and `writesTarget`, and still no secret, hash or owner account id.
 */
process.env.NODE_ENV = 'test';

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { createSettingsRouter } from '../../routes/settings.js';
import { createTokensAdminRoutes } from '../../routes/proxy-tokens-admin.js';
import { createTokenExchangeRoutes } from '../../routes/proxy-token-exchange.js';
import { ProxyTokenStore, PROMPT_PROXY_LABEL } from '../../lib/proxy-tokens.js';
import { ProxyEventStore } from '../../lib/proxy-events.js';
import { provisionBootstrapToken } from '../../lib/proxy-preamble.js';
import { dispatchMintOptions } from '../../lib/stage-writes.js';
import { hashHarbourToken } from '../../lib/harbour-token-format.js';
import { buildKeyList, madeByOf, isHandAgentKey } from '../../lib/settings-keys.js';
import { KEY_NAMES, FALLBACK_NAMES, GROUP_NOTES, keyNameOf } from '../../lib/key-words.js';
import { WorkspaceChangeLogStore } from '../../lib/workspace-change-log.js';
import { WorkspaceHaltStore } from '../../lib/workspace-halt.js';
import { getWorkspaceFeatures, setWorkspaceFeature, resolveWorkspaceModel } from '../../lib/workspace-preferences.js';
import { projectLegacy } from '../../lib/model-routing.js';
import { getProvider, getProviderForWorkspace } from '../../lib/providers/registry.js';
import '../../lib/providers/index.js';
import { memoryCollection, routingFixture } from './helpers/routing-fakes.js';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OWNER = 'acct-owner';
const WS = { urlKey: 'alpha', id: 'ws-alpha', name: 'Alpha', provider: 'local', bindings: [] };
const REJECTED_EXTRA = { code: 'PROXY_TOKEN_INVALID', category: 'auth', retryable: false, stage: 'proxy-token' };
const TOKENS = `/workspace/${WS.urlKey}/api/proxy/tokens`;
const BASE_URL = 'http://127.0.0.1:1';

const harness = createMangoTmpdir('lin-4699-');
before(() => harness.connect());
after(() => harness.close());

function newCtx() {
  const db = harness.freshDb();
  const tokens = db.collection('proxy-tokens');
  const proxyTokenStore = new ProxyTokenStore({ collection: tokens });
  proxyTokenStore.setOwnerCheck(async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' }));
  const proxyEventStore = new ProxyEventStore({ collection: db.collection('proxy-events') });
  const fx = routingFixture();
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => next();
  const workspaceFromUrl = (req, _res, next) => {
    req.workspace = WS;
    req.session = { accountId: OWNER, workspaces: [] };
    next();
  };
  app.use(createTokensAdminRoutes({
    proxyTokenStore, proxyEventStore, workspaceFromUrl,
    proxyTokenCreationLimiter: pass, defaultCopyTokenCreationLimiter: pass
  }));
  app.use(createTokenExchangeRoutes({
    proxyTokenStore, proxyEventStore, proxyLimiter: pass,
    PROXY_TOKEN_REJECTED_EXTRA: REJECTED_EXTRA,
    PROXY_TOKEN_STORE_UNAVAILABLE_EXTRA: { code: 'PROXY_TOKEN_STORE_UNAVAILABLE', retryable: true }
  }));
  app.use(createSettingsRouter({
    workspaceFromUrl,
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({}),
    userPreferencesStore: { getOpenRouterConsent: async () => null },
    workspacePreferencesStore: fx.preferencesStore,
    llmCallLogStore: { listInHorizon: async () => [] },
    promptTraceStore: { summarizeProviderContext: async () => ({}) },
    accountStore: { listEmailIdentities: async () => [] },
    requestFeatureFlags: async () => ({}),
    resolveWorkspaceModel, getWorkspaceFeatures, setWorkspaceFeature, projectLegacy,
    getModelCatalog: async () => [],
    shouldMockAi: () => true,
    suggestedModels: () => [],
    getProvider, getProviderForWorkspace,
    getBindingsForWorkspace: () => [],
    getBindingCredentials: () => ({}),
    isActiveBinding: () => false,
    dispatchPresetsStore: null,
    proxyTokenStore,
    dispatchTokenStore: { listTokens: async () => [] },
    proxyEventStore,
    workspaceHaltStore: new WorkspaceHaltStore({ collection: memoryCollection() }),
    workspaceChangeLogStore: new WorkspaceChangeLogStore({ collection: memoryCollection(), resolveActorName: async () => null }),
    modelRoutingStore: fx.routingStore,
    workspaceOwnerCheck: async ({ accountId }) => ({ status: accountId === OWNER ? 'owner' : 'not-owner' })
  }));
  return { app, tokens, proxyTokenStore };
}

async function call(app, method, path, { bearer, body } = {}) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const headers = { 'content-type': 'application/json' };
    if (bearer !== undefined) headers.Authorization = `Bearer ${bearer}`;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, text };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function mintByRoute(ctx, body) {
  const res = await call(ctx.app, 'POST', TOKENS, { body });
  assert.equal(res.status, 201, `mint failed: ${res.text}`);
  return res.body.token;
}

async function pickUp(ctx, bootstrap) {
  const res = await call(ctx.app, 'POST', '/api/proxy/token', { bearer: bootstrap });
  assert.equal(res.status, 200, `exchange failed: ${res.text}`);
  return res.body.token;
}

async function rowOf(ctx, token) {
  const doc = await ctx.tokens.findOne({ tokenHash: hashHarbourToken(token) });
  assert.ok(doc, 'minted row');
  return doc;
}

/**
 * Every kind of agent key in the design table, minted the way it really is, each with the group it must land
 * in. `pickUp` exchanges the copy, as an agent does; the list then shows the working key for that lineage.
 */
const KINDS = [
  { name: 'Settings › New key (read)', madeBy: 'hand', mint: (ctx) => mintByRoute(ctx, { label: 'laptop', scope: 'read' }) },
  { name: 'Settings › New key (read and update)', madeBy: 'hand', mint: (ctx) => mintByRoute(ctx, { label: 'ci', scope: 'readWrite' }) },
  { name: 'task Copy (+proxy, prompt-proxy)', madeBy: 'copy', pickUp: true, words: KEY_NAMES.copy['prompt-proxy'],
    mint: (ctx) => mintByRoute(ctx, { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true }) },
  { name: 'task Copy held to its ticket', madeBy: 'copy', words: KEY_NAMES.copy['prompt-proxy'], ticket: 'LIN-1',
    mint: (ctx) => mintByRoute(ctx, { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true, ticket: 'LIN-1', kind: 'implementation' }) },
  { name: 'Connect an agent, read-only', madeBy: 'copy', pickUp: true, words: KEY_NAMES.copy['agent-prompt'],
    mint: (ctx) => mintByRoute(ctx, { label: 'agent-prompt', scope: 'read', bootstrap: true }) },
  { name: 'Connect an agent, read-write', madeBy: 'copy', words: KEY_NAMES.copy['agent-prompt'],
    mint: (ctx) => mintByRoute(ctx, { label: 'agent-prompt', scope: 'readWrite', bootstrap: true }) },
  // A person's mint carrying the dispatch grant: a copy, never a run, and never by hand.
  { name: 'Connect an agent, read-write + dispatch', madeBy: 'copy', pickUp: true, words: KEY_NAMES.copy['agent-prompt-dispatch'],
    mint: (ctx) => mintByRoute(ctx, { purpose: 'agent' }) },
  { name: 'Autopilot driver copy (prompt-driver)', madeBy: 'copy', words: KEY_NAMES.copy['prompt-driver'],
    mint: (ctx) => mintByRoute(ctx, { purpose: 'driver' }) },
  // A dispatch-origin key with an owner (createdBy) is a run, whoever owns it.
  { name: 'dispatch bootstrap, no grants', madeBy: 'run', pickUp: true, words: KEY_NAMES.run['dispatch-bootstrap'],
    mint: (ctx) => provisionBootstrapToken({ proxyTokenStore: ctx.proxyTokenStore, urlKey: WS.urlKey, baseUrl: BASE_URL, createdBy: OWNER, passId: 'pass-1' }) },
  { name: 'Autopilot kickoff bootstrap, with the dispatch grant', madeBy: 'run', pickUp: true, words: KEY_NAMES.run['kickoff-bootstrap'],
    mint: async (ctx) => (await provisionBootstrapToken({
      proxyTokenStore: ctx.proxyTokenStore, urlKey: WS.urlKey, baseUrl: BASE_URL, label: 'kickoff-bootstrap', createdBy: OWNER,
      declaredGrants: ['dispatch'], grantOwnerAccountId: OWNER, workspaceId: WS.id, declaredSite: 'kickoff', passId: 'pass-2'
    })).token },
  // routes/dispatch.js's refire broker mints through createToken with dispatchMintOptions.
  { name: 'runner refire broker', madeBy: 'run', words: KEY_NAMES.run['refire-broker'],
    mint: async (ctx) => (await ctx.proxyTokenStore.createToken(WS.urlKey, {
      label: 'refire-broker', scope: 'readWrite', kind: 'bootstrap', ttl: 48 * 3600, createdBy: OWNER, ...dispatchMintOptions({})
    })).token }
];

async function mintAll(ctx) {
  const out = [];
  for (const k of KINDS) {
    const token = await k.mint(ctx);
    assert.ok(token, `${k.name}: minted`);
    const minted = await rowOf(ctx, token);
    const working = k.pickUp ? await rowOf(ctx, await pickUp(ctx, token)) : null;
    out.push({ ...k, minted, listed: working || minted });
  }
  return out;
}

const pageOf = async (ctx) => (await call(ctx.app, 'GET', `/workspace/${WS.urlKey}/settings/agent-access`)).text;
const sidebarState = (html) => (/data-testid="settings-state-agent-access">(?:<span[^>]*><\/span>)?([^<]*)</.exec(html) || [])[1];
const sectionOf = (html, testid) => {
  const start = html.indexOf(`data-testid="${testid}"`);
  assert.ok(start > -1, `${testid} is on the page`);
  const open = html.lastIndexOf('<section', start);
  return html.slice(open, html.indexOf('</section>', start));
};

describe('LIN-4699 — every agent key lands in the group of who made it, and the count is the by-hand group', () => {
  let ctx;
  let minted;
  let html;
  let keys;
  before(async () => {
    ctx = newCtx();
    minted = await mintAll(ctx);
    html = await pageOf(ctx);
    keys = buildKeyList({ proxyRows: await ctx.proxyTokenStore.listTokens(WS.urlKey), dispatchRows: [], isOwner: true, urlKey: WS.urlKey });
  });

  test('madeByOf, read from the stored row, matches the design table for every kind', () => {
    for (const k of minted) {
      const listed = keys.find(r => r.id === k.listed._id);
      assert.ok(listed, `${k.name}: listed`);
      assert.equal(listed.madeBy, k.madeBy, k.name);
    }
  });

  test('each key renders inside its group, and in no other', () => {
    const groups = {
      hand: sectionOf(html, 'settings-section-keys'),
      copy: sectionOf(html, 'settings-section-copy-keys'),
      run: sectionOf(html, 'settings-section-run-keys')
    };
    for (const k of minted) {
      for (const [madeBy, section] of Object.entries(groups)) {
        assert.equal(section.includes(`/proxy/tokens/${k.listed._id}"`), madeBy === k.madeBy, `${k.name} in ${madeBy}`);
      }
    }
    const copies = minted.filter(k => k.madeBy === 'copy').length;
    const runs = minted.filter(k => k.madeBy === 'run').length;
    assert.match(groups.copy, new RegExp(`Copied prompts · ${copies}`));
    assert.match(groups.run, new RegExp(`Made for runs · ${runs}`));
  });

  test('the sidebar count is exactly the by-hand group', () => {
    const hand = minted.filter(k => k.madeBy === 'hand').length;
    assert.equal(keys.filter(isHandAgentKey).length, hand);
    assert.equal(sidebarState(html), `${hand} live keys`);
  });

  test('each copy and run key is named in plain words, says what it can do, and its task when held to one', () => {
    for (const k of minted.filter(m => m.madeBy !== 'hand')) {
      const listed = keys.find(r => r.id === k.listed._id);
      assert.equal(listed.name, k.words, k.name);
      assert.ok(html.includes(`>${k.words}<`), `${k.name}: its name is on the page`);
      assert.equal(listed.ticket, k.ticket || null, `${k.name}: ticket`);
    }
    assert.match(html, /data-testid="settings-run-key-ticket">for LIN-1</);
    // A run's key says Harbour made it, never that it was copied.
    const runs = sectionOf(html, 'settings-section-run-keys');
    assert.match(runs, /data-testid="settings-run-key-copied"[^>]*>made /);
    assert.doesNotMatch(runs, />copied|This copy/);
    assert.match(html, /Reads and updates tasks, and starts runs/);
  });

  test('no raw label reaches the page', () => {
    for (const label of [...Object.keys(KEY_NAMES.copy), ...Object.keys(KEY_NAMES.run)]) {
      assert.doesNotMatch(html, new RegExp(`>${label}<|· ${label}<`), label);
    }
    assert.doesNotMatch(html, /Can start runs|Run keys|each lasts 48/);
  });
});

describe('LIN-4699 — the lifetime words equal the real lifetimes', () => {
  const hoursIn = (note) => [...note.matchAll(/(\d+)(?:–(\d+))? h\b/g)].map(m => [Number(m[1]), Number(m[2] || m[1])]);
  const within = ([lo, hi], h) => h >= lo && h <= hi;
  const deltaHours = (doc) => Math.round((new Date(doc.expiresAt) - new Date(doc.createdAt)) / 3600e3);

  test('a copy\'s and a run\'s pick-up window and working lifetime are the hours their group note states', async () => {
    const ctx = newCtx();
    const minted = await mintAll(ctx);
    for (const madeBy of ['copy', 'run']) {
      const [pickUp, lasts] = hoursIn(GROUP_NOTES[madeBy]);
      assert.ok(pickUp && lasts, `${madeBy}: the note states both`);
      for (const k of minted.filter(m => m.madeBy === madeBy)) {
        assert.ok(within(pickUp, deltaHours(k.minted)), `${k.name}: picked up within ${deltaHours(k.minted)} h`);
        if (k.pickUp) assert.ok(within(lasts, deltaHours(k.listed)), `${k.name}: lasts ${deltaHours(k.listed)} h`);
      }
    }
  });

  test('a by-hand key lasts the days its note and New key state', async () => {
    const ctx = newCtx();
    const doc = await rowOf(ctx, await mintByRoute(ctx, { label: 'x', scope: 'read' }));
    const days = Math.round(deltaHours(doc) / 24);
    assert.match(GROUP_NOTES.hand, new RegExp(`lasts ${days} days`));
    assert.match(await pageOf(ctx), new RegExp(`It lasts ${days} days and is shown once`));
  });
});

describe('LIN-4699 — the by-hand note is true for a key made before keys expired', () => {
  test('a legacy by-hand key with no expiry sits under a note that does not claim it lasts 90 days', async () => {
    const ctx = newCtx();
    const token = await mintByRoute(ctx, { label: 'old laptop', scope: 'read' });
    await ctx.tokens.updateOne({ tokenHash: hashHarbourToken(token) }, { $set: { expiresAt: null }, $unset: { origin: '' } });
    const html = await pageOf(ctx);
    const hand = sectionOf(html, 'settings-section-keys');
    assert.ok(hand.includes('old laptop'), 'the no-expiry key is listed in the by-hand group');
    assert.doesNotMatch(hand, /Each lasts \d+ days/);
    assert.match(hand, /A new key lasts \d+ days/);
    assert.match(hand, /each row shows its own expiry/);
  });
});

describe('LIN-4699 — every label a mint site uses has words', () => {
  const MINT_CALL = /\b(createToken|mintGrantBootstrap|provisionBootstrapToken|provisionResumeCredential|attachProxyContext)\(/;
  // The store's own fallbacks for a key a person made with no name, and for an exchange with no label:
  // a by-hand key shows the label as typed, so these never need words.
  const HAND_LABELS = new Set(['default']);

  function mintFileLabels() {
    const out = new Map();
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) { if (name !== 'runner-kit') walk(abs); continue; }
        if (!name.endsWith('.js')) continue;
        const src = readFileSync(abs, 'utf8');
        if (!MINT_CALL.test(src) || name === 'dispatch-tokens.js') continue;
        for (const m of src.matchAll(/label(?::\s*|\s*=\s*)'([a-z][a-z-]*)'/g)) out.set(m[1], relative(REPO, abs));
      }
    };
    walk(join(REPO, 'lib'));
    walk(join(REPO, 'routes'));
    // The browser's mints (the +proxy copy and Connect an agent's Agent Prompt).
    for (const file of ['public/common.js', 'public/proxy.js']) {
      const src = readFileSync(join(REPO, file), 'utf8');
      for (const m of src.matchAll(/label:\s*'([a-z][a-z-]*)'/g)) out.set(m[1], file);
    }
    return out;
  }

  test('the scan finds the known mint labels (it can fail)', () => {
    const labels = mintFileLabels();
    for (const known of ['prompt-proxy', 'prompt-driver', 'agent-prompt', 'agent-prompt-dispatch', 'dispatch-bootstrap', 'kickoff-bootstrap', 'refire-broker', 'collective']) {
      assert.ok(labels.has(known), `the scan finds ${known}`);
    }
  });

  test('each label is named in KEY_NAMES (or is a by-hand fallback)', () => {
    const named = new Set([...Object.keys(KEY_NAMES.copy), ...Object.keys(KEY_NAMES.run)]);
    const missing = [...mintFileLabels()].filter(([label]) => !named.has(label) && !HAND_LABELS.has(label));
    assert.deepEqual(missing, [], 'add words for each in lib/key-words.js');
  });

  test('an unknown label never prints raw: it falls back to the group\'s generic name', () => {
    assert.equal(keyNameOf('copy', 'some-new-copy'), FALLBACK_NAMES.copy);
    assert.equal(keyNameOf('run', 'some-new-run'), FALLBACK_NAMES.run);
    assert.equal(keyNameOf('run', '__proto__'), FALLBACK_NAMES.run);
    assert.equal(keyNameOf('hand', 'laptop'), null);
  });
});

describe('LIN-4699 — the list route gains origin and writesTarget, and still no secret', () => {
  test('GET /api/proxy/tokens carries who made each key and its ticket, never a token, hash or account id', async () => {
    const ctx = newCtx();
    await mintByRoute(ctx, { label: PROMPT_PROXY_LABEL, scope: 'readWrite', bootstrap: true, ticket: 'LIN-1', kind: 'implementation' });
    await provisionBootstrapToken({ proxyTokenStore: ctx.proxyTokenStore, urlKey: WS.urlKey, baseUrl: BASE_URL, createdBy: OWNER, passId: 'pass-9' });
    const res = await call(ctx.app, 'GET', TOKENS);
    assert.equal(res.status, 200);
    const origins = res.body.tokens.map(t => t.origin).sort();
    assert.deepEqual(origins, ['dispatch', 'person']);
    assert.ok(res.body.tokens.some(t => t.writesTarget === 'LIN-1'));
    for (const t of res.body.tokens) {
      for (const field of ['token', 'tokenHash', 'createdBy', 'passId', 'ownerAccountId']) assert.equal(field in t, false, field);
    }
    assert.doesNotMatch(res.text, new RegExp(OWNER));
  });

  test('madeByOf on a row older than the origin stamp: a 90-day key is by hand, a copy is a copy', () => {
    assert.equal(madeByOf({ kind: 'standard', label: 'old laptop', origin: null }), 'hand');
    assert.equal(madeByOf({ kind: 'bootstrap', label: 'agent-prompt', origin: null }), 'copy');
  });
});
