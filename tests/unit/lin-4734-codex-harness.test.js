// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4734: Harbour accepts `codex` as a harness. Each test below tries what the harness table (lib/dispatch-harnesses.js)
 * is there to stop for Codex: being offered OpenRouter or Claude Code models, being accepted with a model it cannot run,
 * being switched to opencode by a model pick, being described in Claude Code's words, being offered the web target, and
 * having its bootstrap token written into its prompt. Claude Code and opencode keep their behaviour (their own suites).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4734-codex-harness.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { harnessRow, HARNESS_IDS, HARNESS_ROWS } from '../../lib/dispatch-harnesses.js';
import {
  DISPATCH_HARNESS_SUGGESTIONS, DISPATCH_HARNESS_LABELS, DISPATCH_SUGGESTED_MODELS, isModelRunnableOn, curatedModelIds,
  mergesCatalog, harnessModelsBlock, runnabilityProblems
} from '../../lib/model-routing-harnesses.js';
import { emptyTable, applyChangesToTable, effortAppliesTo, effortNotAppliedForRow, HARNESSES_WITHOUT_EFFORT, AGENT_JOB_IDS } from '../../lib/model-routing.js';
import { SURFACES, JOBS } from '../../lib/llm-jobs.js';
import { targetRefusalFor, targetsFor, offeredTargetsFor } from '../../lib/dispatch-targets.js';
import { shouldUseMcpTokenField, applyDefaultDispatchHarness } from '../../lib/proxy-preamble.js';
import { agentOptions, agentLists, decisionPanel, routingWords, optionWordsOf } from '../../lib/components/decision-panel.js';
import { createDispatchRoutes } from '../../routes/dispatch.js';
import { DispatchQueueStore } from '../../lib/dispatch-store.js';
import { createMockCollection } from '../fixtures/mock-collection.js';
import { seedPinnedCatalog } from './helpers/pinned-catalog.js';

seedPinnedCatalog();

const CATALOG = [
  { id: 'openai/gpt-5.5', name: 'GPT-5.5', free: false },
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', free: false }
];

describe('Codex is a harness Harbour offers (witness 2)', () => {
  test('the list, the label, the block and the panel lists name it', () => {
    assert.deepEqual(DISPATCH_HARNESS_SUGGESTIONS, ['claude-code', 'opencode', 'codex']);
    assert.deepEqual(HARNESS_IDS, DISPATCH_HARNESS_SUGGESTIONS);
    assert.equal(DISPATCH_HARNESS_LABELS.codex, 'Codex');
    const block = harnessModelsBlock();
    assert.ok(block.harnesses.includes('codex'));
    assert.deepEqual(block.curated.codex, []);
    assert.ok(!block.catalogHarnesses.includes('codex'));
    assert.ok(Object.hasOwn(agentLists(CATALOG), 'codex'));
    assert.equal(optionWordsOf(agentLists(CATALOG)).harness.codex, 'Codex');
    assert.deepEqual(DISPATCH_SUGGESTED_MODELS.codex, []);
  });

  test('the decision panel offers "Codex" in its harness select', () => {
    const html = decisionPanel({
      testid: 'p', harness: { value: '', inForce: 'claude-code', follow: 'Follow' },
      model: { value: '', follow: 'Follow', lists: agentLists(CATALOG), suggestions: {} },
      effort: { value: '', follow: 'Follow' }
    });
    assert.match(html, /<option value="codex">Codex<\/option>/);
  });
});

describe('what Codex can run (witness 3: the guard, tried)', () => {
  test('an OpenRouter id, a Claude Code alias and a bare Claude id are refused; a bare id and blank are runnable', () => {
    assert.equal(isModelRunnableOn('codex', 'openai/gpt-5.5'), false);
    assert.equal(isModelRunnableOn('codex', 'sonnet'), false);
    assert.equal(isModelRunnableOn('codex', 'claude-sonnet-5-5'), false);
    assert.equal(isModelRunnableOn('codex', 'default'), false);
    assert.equal(isModelRunnableOn('codex', 'gpt-5-codex'), true);
    assert.equal(isModelRunnableOn('codex', '  gpt-5.5  '), true);
    assert.equal(isModelRunnableOn('codex', ''), true);
    assert.equal(isModelRunnableOn('codex', null), true);
  });

  test('the Claude Code and opencode matrix is unchanged', () => {
    assert.equal(isModelRunnableOn('claude-code', 'sonnet'), true);
    assert.equal(isModelRunnableOn('claude-code', 'openai/gpt-5.5'), false);
    assert.equal(isModelRunnableOn('opencode', 'openai/gpt-5.5'), true);
    assert.equal(isModelRunnableOn('opencode', 'sonnet'), false);
    assert.equal(isModelRunnableOn('some-other', 'anything'), true, 'a harness with no row is still runnable');
    assert.equal(isModelRunnableOn('Codex', 'openai/gpt-5.5'), true, 'names are compared exactly, as before');
  });

  test('every curated id of every harness is runnable on it (the list and the rule cannot drift)', () => {
    for (const id of HARNESS_IDS) {
      for (const model of harnessRow(id).curated) assert.ok(isModelRunnableOn(id, model), `${id} cannot run its own ${model}`);
    }
  });

  test('a Models write that puts an OpenRouter id on a Codex group is reported for every follower', () => {
    const make = JOBS.filter((j) => j.surface === SURFACES.AGENT_SESSION && j.group === 'make').map((j) => j.id);
    const before = emptyTable();
    const after = applyChangesToTable(before, [
      { scope: 'group', surface: SURFACES.AGENT_SESSION, key: 'make', field: 'harness', to: 'codex' },
      { scope: 'group', surface: SURFACES.AGENT_SESSION, key: 'make', field: 'model', to: 'openai/gpt-5.5' }
    ]);
    const problems = runnabilityProblems(before, after);
    assert.deepEqual(problems.map((p) => p.job).sort(), [...make].sort());
    assert.ok(problems.every((p) => p.harness === 'codex'));
    assert.ok(make.every((j) => AGENT_JOB_IDS.includes(j)));
  });
});

describe('no cross-harness lists (witness 4)', () => {
  test('Codex offers no OpenRouter or Claude ids and never merges the catalog', () => {
    assert.deepEqual(curatedModelIds('codex'), []);
    assert.equal(mergesCatalog('codex'), false);
    assert.deepEqual(agentOptions('codex', CATALOG), []);
  });

  test('the "any" list a blank harness searches is Claude Code then opencode, unchanged, so a blank row never infers Codex', () => {
    const claude = agentOptions('claude-code', CATALOG);
    const open = agentOptions('opencode', CATALOG).filter((o) => !claude.some((c) => c.id === o.id));
    assert.deepEqual(agentOptions(null, CATALOG), [...claude, ...open]);
    assert.deepEqual(agentOptions('unknown-harness', CATALOG), [...claude, ...open]);
  });

  test('only Claude Code and opencode may be inferred for a blank harness; Codex is never inferred (the flag, asserted directly)', () => {
    assert.deepEqual(HARNESS_ROWS.filter((r) => r.blankInfers).map((r) => r.id), ['claude-code', 'opencode']);
    assert.equal(harnessRow('codex').blankInfers, false);
  });

  test('a blank or unknown harness select still borrows the opencode list and merges the catalog (LIN-1111)', () => {
    assert.deepEqual(curatedModelIds(''), curatedModelIds('opencode'));
    assert.equal(mergesCatalog(null), true);
    assert.equal(mergesCatalog('claude-code'), false);
  });
});

// Witness 5 (the Models auto-switch never moves Codex) runs public/decision-panel.js, so it lives with that client's own
// suite, tests/unit/decision-panel-client-hints.test.js, rather than adding a classic-loader suite here.

describe('targets (witness 6)', () => {
  test('web is refused under Codex, in words that name Codex; cli and local are offered', () => {
    assert.equal(
      targetRefusalFor({ target: 'web', harness: 'codex' }),
      'Claude Code on the web needs Claude Code, so it does not run with Codex. Choose your runner, or Claude Code as the harness.'
    );
    assert.deepEqual(targetsFor('codex'), ['cli', 'dash', 'local']);
    assert.deepEqual(offeredTargetsFor({ harness: 'codex', localhost: true }), ['cli', 'local']);
    assert.deepEqual(offeredTargetsFor({ harness: 'codex', localhost: false }), ['cli']);
  });

  test('opencode keeps its words, and an unknown harness is still not refused', () => {
    assert.equal(
      targetRefusalFor({ target: 'web', harness: 'opencode' }),
      'Claude Code on the web needs Claude Code, so it does not run with opencode. Choose your runner, or Claude Code as the harness.'
    );
    assert.equal(targetRefusalFor({ target: 'web', harness: 'some-other' }), null);
    assert.equal(targetRefusalFor({ target: 'web', harness: 'claude-code' }), null);
  });
});

describe('effort and words (witness 8)', () => {
  test('effort does not apply to Codex: it runs null and is reported as not applied', () => {
    assert.equal(effortAppliesTo('codex'), false);
    assert.ok(HARNESSES_WITHOUT_EFFORT.includes('codex'));
    assert.deepEqual(effortNotAppliedForRow({ harness: 'codex', effort: 'high' }), { stored: 'high', harness: 'codex' });
  });

  test('Codex is described as Codex, never in Claude Code or opencode words', () => {
    assert.deepEqual(routingWords({ harness: 'codex', model: null, effort: 'high' }), {
      harness: 'Codex', model: "Codex's own model", effort: 'not used'
    });
  });

  test('the panel says why there is no effort row under Codex', () => {
    const html = decisionPanel({
      testid: 'p', harness: { value: 'codex', inForce: 'codex', follow: 'Follow' },
      model: { value: '', follow: 'Follow', lists: agentLists(CATALOG), suggestions: {} },
      effort: { value: '', follow: 'Follow' }
    });
    assert.match(html, /Effort does not apply: Codex takes none\./);
    assert.match(html, /data-without-effort="opencode codex"/);
  });
});

// ── The token never reaches a Codex prompt (witness 7) ──

const MARKER = '## Workspace API access (auto-appended)';
const MINTED = 'bootstrap-codex-xyz';
const PATH = '/workspace/acme/api/dispatch';
const ANCHOR_ID = '11111111-2222-3333-4444-555555555555';

function buildApp(captured, { proxyTokenStore, parent = null } = {}) {
  const app = express();
  app.use(express.json());
  app.use(createDispatchRoutes({
    workspaceOwnerCheck: async () => ({ status: 'owner' }),
    dispatchQueueStore: {
      getGrantDeclaration: async () => ({ state: 'none' }),
      addItem: async (urlKey, item) => {
        captured.item = item;
        return { _id: 'disp-1', dispatchedAt: '2026-12-06T00:00:00.000Z', ...item };
      },
      getItemStatus: async (urlKey, id) => (parent && id === ANCHOR_ID ? parent : null)
    },
    dispatchTokenStore: {},
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: req.params.urlKey };
      req.session = { accountId: 'u1', linearUserId: 'u1' };
      next();
    },
    userPreferencesStore: {},
    harbourFeedbackTokenStore: null,
    proxyTokenStore: proxyTokenStore === undefined
      ? { createToken: async () => ({ token: MINTED, kind: 'bootstrap', scope: 'readWrite' }) }
      : proxyTokenStore
  }));
  return app;
}

async function call(app, method, path, body) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const opts = { method: method.toUpperCase(), headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, opts);
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('the Codex bootstrap token travels in the structured field, never the prompt (witness 7)', () => {
  test('the token predicate takes Codex (trimmed, any case, as it always read the name)', () => {
    assert.equal(shouldUseMcpTokenField('codex'), true);
    assert.equal(shouldUseMcpTokenField('  Codex '), true);
    assert.equal(shouldUseMcpTokenField('opencode'), false);
    assert.equal(shouldUseMcpTokenField('claude-code'), true);
    assert.equal(shouldUseMcpTokenField(null), false);
    assert.equal(applyDefaultDispatchHarness('codex'), 'codex');
  });

  test('a fresh Codex dispatch carries the token as a field and its prompt never contains it', async () => {
    const captured = {};
    const res = await call(buildApp(captured), 'post', PATH, {
      prompt: 'do the thing', issueIdentifier: 'LIN-42', harness: 'codex', attachProxy: true
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(captured.item.harness, 'codex');
    assert.equal(captured.item.bootstrapToken, MINTED);
    assert.ok(captured.item.prompt.includes(MARKER), 'the credential-free access block is still appended');
    assert.ok(captured.item.prompt.includes('$HARBOUR_LOCAL_BASE'), 'it names the local broker');
    assert.ok(!captured.item.prompt.includes(MINTED), 'the token is NOT in the prompt');
    assert.ok(!captured.item.prompt.includes('curl -X POST'), 'no exchange command in the prompt');
  });

  test('a Codex dispatch whose mint fails is refused with 503 and nothing is enqueued (never prose)', async () => {
    const captured = {};
    const app = buildApp(captured, { proxyTokenStore: { createToken: async () => { throw new Error('rate limited'); } } });
    const res = await call(app, 'post', PATH, { prompt: 'do the thing', harness: 'codex', attachProxy: true });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(captured.item, undefined);
  });

  test('a follow-up on a Codex anchor gets a live token in the field and a prompt without it', async () => {
    const captured = {};
    const app = buildApp(captured, { parent: { _id: ANCHOR_ID, harness: 'codex' } });
    const res = await call(app, 'post', PATH, { prompt: 'continue', followUpTo: ANCHOR_ID, target: 'cli' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(captured.item.harness, 'codex');
    assert.equal(captured.item.bootstrapToken, MINTED);
    assert.ok(!captured.item.prompt.includes(MINTED));
  });

  test('a fresh web + Codex dispatch is refused before any mint (the entrance guard)', async () => {
    const captured = {};
    let minted = 0;
    const app = buildApp(captured, { proxyTokenStore: { createToken: async () => { minted += 1; return { token: MINTED }; } } });
    const res = await call(app, 'post', PATH, { prompt: 'run me', kind: 'implementation', target: 'web', harness: 'codex', attachProxy: true });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.code, 'TARGET_HARNESS_REFUSED');
    assert.match(res.body.error, /does not run with Codex/);
    assert.equal(captured.item, undefined);
    assert.equal(minted, 0, 'refused before any mint');
  });

  test('a wake whose parent ran on Codex is provisioned a token (the donor rule reads the row)', async () => {
    const collection = createMockCollection();
    const historyCollection = createMockCollection();
    const store = new DispatchQueueStore({ collection, historyCollection });
    const parent = await store.addItem('acme', { prompt: 'parent work', kind: 'implementation', harness: 'codex' });
    const child = await store.addItem('acme', { prompt: 'do it', kind: 'implementation', issueIdentifier: 'LIN-42', subscription: 'terminal-only', reportsTo: parent._id });
    await store.takeItem(child._id, 'acme', 'token-a');
    const calls = [];
    const provision = async (parentHarness) => {
      calls.push(parentHarness);
      return shouldUseMcpTokenField(applyDefaultDispatchHarness(parentHarness))
        ? { token: 'synthetic-wake-token', reason: null }
        : { token: null, reason: null };
    };
    await store.addFeedback(child._id, 'acme', { message: '[done] shipped' }, 'token-a', provision);
    const wakes = [...collection._docs, ...historyCollection._docs].filter((d) => d.kind === 'wake');
    assert.deepEqual(calls, ['codex']);
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].bootstrapToken, 'synthetic-wake-token');
  });
});
