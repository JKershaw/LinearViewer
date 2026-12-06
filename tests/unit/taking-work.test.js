// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4698: Simple Dispatcher and the Claude Code runner are two facts, not one.
 *
 * Before, Settings asked one either-one question (`hasLiveRunnerKey || hasLiveQueueToken`), said
 * "Runner ready" with only a dispatcher key, and folded both ways' last use into one "Last poll".
 * These pin: each way's state on its own (lib/taking-work.js), the Taking work area built from it
 * (lib/render-settings-workspace.js `takingWorkBody`), the key list split between Taking work and
 * Agent access exactly once, and the sidebar words.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/taking-work.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takingWorkOf, canTakeWork, takingWorkStateText, wayStatus } from '../../lib/taking-work.js';
import { NOBODY_LISTENING_MS } from '../../lib/consumer-poll-warning.js';
import { isHandAgentKey, buildKeyList, hasTakeGrant } from '../../lib/settings-keys.js';
import { takingWorkBody, agentAccessBody, runningBody } from '../../lib/render-settings-workspace.js';
import { renderSettingsPage } from '../../lib/render-settings.js';
import { AREAS, getArea, STATE_MAX_LENGTH } from '../../lib/settings-areas.js';
import { createRunControlsResolver } from '../../lib/run-controls.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 864e5;

const dispatchRow = (over = {}) => ({ tokenId: 'd1', label: 'Simple Dispatcher', hasOwner: true, createdAt: iso(NOW - 1e3), lastUsedAt: null, expiresAt: iso(NOW + 90 * DAY), ...over });
const proxyRow = (over = {}) => ({ tokenId: 'p1', label: '', scope: 'read', kind: 'standard', consumed: false, hasOwner: true, grants: [], createdAt: iso(NOW - 1e3), lastUsedAt: null, expiresAt: iso(NOW + DAY), ...over });
const runnerBootstrap = (over = {}) => proxyRow({ tokenId: 'rb', kind: 'bootstrap', scope: 'readWrite', grants: ['take', 'dispatch'], expiresAt: iso(NOW + 36e5), ...over });
const runnerWorking = (over = {}) => proxyRow({ tokenId: 'rw', scope: 'readWrite', grants: ['take', 'dispatch'], parentTokenId: 'rb', ...over });

describe('takingWorkOf: each way on its own', () => {
  test('neither: both none, and no way to take work', () => {
    const tw = takingWorkOf({ now: NOW });
    assert.deepEqual(tw.dispatcher, { state: 'none', liveCount: 0, lastUsedAt: null, recent: false });
    assert.deepEqual(tw.runner, { state: 'none', liveCount: 0, lastUsedAt: null, recent: false });
    assert.equal(canTakeWork(tw), false);
  });

  test('only a Simple Dispatcher key: the dispatcher is set up and the runner is not', () => {
    const tw = takingWorkOf({ dispatchRows: [dispatchRow()], now: NOW });
    assert.equal(tw.dispatcher.state, 'unused');
    assert.equal(tw.runner.state, 'none');
    assert.equal(canTakeWork(tw), true);
  });

  test('only a runner key: the runner is set up and the dispatcher is not', () => {
    const tw = takingWorkOf({ proxyRows: [runnerWorking({ lastUsedAt: iso(NOW - 6e4) })], now: NOW });
    assert.equal(tw.dispatcher.state, 'none');
    assert.equal(tw.runner.state, 'seen');
    assert.equal(tw.runner.lastUsedAt, iso(NOW - 6e4));
    assert.equal(canTakeWork(tw), true);
  });

  test('both: each keeps its own last use (one dead way never borrows the other\'s)', () => {
    const tw = takingWorkOf({
      proxyRows: [runnerWorking({ lastUsedAt: iso(NOW - 3 * DAY) })],
      dispatchRows: [dispatchRow({ lastUsedAt: iso(NOW - 6e4) })],
      now: NOW
    });
    assert.equal(tw.dispatcher.lastUsedAt, iso(NOW - 6e4));
    assert.equal(tw.dispatcher.recent, true);
    assert.equal(tw.runner.lastUsedAt, iso(NOW - 3 * DAY));
    assert.equal(tw.runner.recent, false);
  });

  test('an unexchanged runner bootstrap is "waiting": the prompt was copied, nobody picked it up', () => {
    assert.equal(takingWorkOf({ proxyRows: [runnerBootstrap()], now: NOW }).runner.state, 'waiting');
    // Once exchanged, the bootstrap is consumed (not live) and the working token is what counts.
    const after = takingWorkOf({ proxyRows: [runnerBootstrap({ consumed: true }), runnerWorking()], now: NOW });
    assert.equal(after.runner.state, 'unused');
    assert.equal(after.runner.liveCount, 1);
  });

  test('expired and consumed rows are not live; keys without `take` are not the runner', () => {
    const tw = takingWorkOf({
      proxyRows: [
        runnerWorking({ expiresAt: iso(NOW - 1) }),
        runnerBootstrap({ consumed: true }),
        proxyRow({ grants: ['dispatch'], scope: 'readWrite' }),
        proxyRow({ scope: 'readWrite' })
      ],
      dispatchRows: [dispatchRow({ expiresAt: iso(NOW - 1) })],
      now: NOW
    });
    assert.equal(tw.runner.state, 'none');
    assert.equal(tw.dispatcher.state, 'none');
  });

  test('a legacy dispatch row with no expiry is live, as everywhere else', () => {
    assert.equal(takingWorkOf({ dispatchRows: [dispatchRow({ expiresAt: null })], now: NOW }).dispatcher.state, 'unused');
  });

  test('canTakeWork is the run-controls rule, for every combination, spelled once', async () => {
    const cases = [
      { proxyRows: [], dispatchRows: [] },
      { proxyRows: [], dispatchRows: [dispatchRow()] },
      { proxyRows: [runnerWorking()], dispatchRows: [] },
      { proxyRows: [runnerBootstrap()], dispatchRows: [dispatchRow()] }
    ];
    for (const c of cases) {
      const resolve = createRunControlsResolver({
        ownerCheck: async () => ({ status: 'owner' }),
        proxyTokenStore: { listTokens: async () => c.proxyRows },
        dispatchTokenStore: { listTokens: async () => c.dispatchRows },
        now: () => NOW
      });
      const { runControls } = await resolve({ workspace: { id: 'w', urlKey: 'w' }, accountId: 'a' });
      assert.equal(runControls, canTakeWork(takingWorkOf({ ...c, now: NOW })));
    }
    // One spelling: run controls call canTakeWork(takingWorkOf(...)) and keep no either-one predicate of their own.
    const src = readFileSync(new URL('../../lib/run-controls.js', import.meta.url), 'utf8');
    assert.match(src, /canTakeWork\(takingWorkOf\(/);
    assert.doesNotMatch(src, /hasLiveRunnerKey|hasLiveQueueToken|isLiveKey/);
  });
});

describe('working: one limit, NOBODY_LISTENING_MS', () => {
  const fmt = (isoStr) => `@${isoStr}`;

  test('used within the limit reads "Last used", beyond it "not seen lately"', () => {
    const inside = takingWorkOf({ dispatchRows: [dispatchRow({ lastUsedAt: iso(NOW - NOBODY_LISTENING_MS) })], now: NOW }).dispatcher;
    const beyond = takingWorkOf({ dispatchRows: [dispatchRow({ lastUsedAt: iso(NOW - NOBODY_LISTENING_MS - 1) })], now: NOW }).dispatcher;
    assert.deepEqual(wayStatus(inside, fmt), { text: `Last used @${inside.lastUsedAt}`, tone: 'ok' });
    assert.deepEqual(wayStatus(beyond, fmt), { text: `Last used @${beyond.lastUsedAt}, not seen lately`, tone: 'warn' });
  });

  test('the other words: no key yet, key made but not used, prompt copied', () => {
    assert.equal(wayStatus({ state: 'none' }, fmt).text, 'No key yet');
    assert.equal(wayStatus({ state: 'unused' }, fmt).text, 'Key made, not used yet');
    assert.equal(wayStatus({ state: 'waiting' }, fmt).text, 'Prompt copied, not picked up yet');
    for (const s of ['none', 'unused', 'waiting', 'seen']) assert.doesNotMatch(wayStatus({ state: s, lastUsedAt: iso(NOW) }, fmt).text, /poll/i);
  });
});

describe('the sidebar', () => {
  const combos = {
    none: { dispatcher: { state: 'none' }, runner: { state: 'none' } },
    dispatcher: { dispatcher: { state: 'unused' }, runner: { state: 'none' } },
    runner: { dispatcher: { state: 'none' }, runner: { state: 'waiting' } },
    both: { dispatcher: { state: 'seen' }, runner: { state: 'seen' } }
  };

  test('one distinct word per combination, each within the cap; a fresh workspace reads "Not set up"', () => {
    const words = Object.values(combos).map(takingWorkStateText);
    assert.equal(new Set(words).size, 4);
    for (const w of words) assert.ok(w.length <= STATE_MAX_LENGTH, w);
    assert.equal(takingWorkStateText(combos.none), 'Not set up');
    assert.equal(getArea('taking-work').state({ takingWork: combos.none }).text, 'Not set up');
  });

  test('Taking work sits in the workspace group right after Running', () => {
    const ids = AREAS.map(a => a.id);
    assert.equal(ids[ids.indexOf('running') + 1], 'taking-work');
    assert.equal(getArea('taking-work').group, 'workspace');
  });

  test('Running never says "Runner ready" or "No runner", whatever is set up', () => {
    for (const takingWork of Object.values(combos)) {
      const text = getArea('running').state({ haltMode: 'none', takingWork }).text;
      assert.doesNotMatch(text, /runner/i);
    }
  });
});

describe('the key list splits between Taking work and Agent access, each key exactly once', () => {
  const proxyRows = [
    runnerWorking({ label: 'my laptop' }),
    proxyRow({ tokenId: 'agent-rw', scope: 'readWrite', label: 'ci agent' }),
    proxyRow({ tokenId: 'agent-ro', label: 'reader' }),
    // A real read-write + dispatch copy is always a bootstrap or the key exchanged from one (LIN-4699: a copy).
    proxyRow({ tokenId: 'agent-dispatch', scope: 'readWrite', grants: ['dispatch'], label: 'agent-prompt-dispatch', parentTokenId: 'agent-boot' })
  ];
  const dispatchRows = [dispatchRow(), dispatchRow({ tokenId: 'd2', label: 'default' })];
  const keys = buildKeyList({ proxyRows, dispatchRows, isOwner: true, urlKey: 'acme', now: NOW });
  const tw = takingWorkOf({ proxyRows, dispatchRows, now: NOW });

  const rowIds = (html) => [...html.matchAll(/data-settings-ask-route="\/workspace\/acme\/api\/(?:proxy|dispatch)\/tokens\/([^"]+)"/g)].map(m => m[1]);

  test('every key from buildKeyList is revocable from exactly one of the two areas', () => {
    const agent = rowIds(agentAccessBody({ urlKey: 'acme', keys, now: NOW }));
    const taking = rowIds(takingWorkBody({ urlKey: 'acme', keys, takingWork: tw, isOwner: true, now: NOW }));
    assert.deepEqual([...agent, ...taking].sort(), keys.map(k => k.id).sort());
    assert.equal(agent.filter(id => taking.includes(id)).length, 0);
    assert.deepEqual(taking.sort(), ['d1', 'd2', 'rw']);
  });

  test('the Agent access count is its by-hand keys; with its copies and Taking work\'s keys that is every live key (LIN-4699)', () => {
    const agentCount = keys.filter(isHandAgentKey).length;
    const copies = keys.filter(k => !k.way && k.madeBy === 'copy').length;
    const takingCount = tw.dispatcher.liveCount + tw.runner.liveCount;
    assert.equal(agentCount + copies + takingCount, keys.length);
    assert.equal(agentCount, 2);
    assert.equal(copies, 1);
  });

  test('no page says "queue token" or "legacy"', () => {
    const html = agentAccessBody({ urlKey: 'acme', keys, now: NOW }) + takingWorkBody({ urlKey: 'acme', keys, takingWork: tw, isOwner: true, now: NOW });
    assert.doesNotMatch(html, /queue token|legacy/i);
  });
});

describe('Taking work: what it is, where to get the key, the keys, whether it works', () => {
  const page = (opts) => takingWorkBody({ urlKey: 'acme', now: NOW, ...opts });

  test('a fresh owner: both sections, in order, each saying "No key yet"; the mint here, the runner on /runner', () => {
    const html = page({ isOwner: true, takingWork: takingWorkOf({ now: NOW }) });
    assert.ok(html.indexOf('settings-section-dispatcher') < html.indexOf('settings-section-runner-way'));
    assert.match(html, /data-testid="settings-dispatcher-status"[^>]*>No key yet</);
    assert.match(html, /data-testid="settings-runner-status"[^>]*>No key yet</);
    assert.match(html, /data-dispatcher-mint-route="\/workspace\/acme\/api\/dispatch\/tokens"/);
    assert.match(html, /value="Simple Dispatcher"/);
    assert.match(html, /workspaces\.json/);
    assert.match(html, /lasts 90 days/);
    assert.match(html, /href="\/workspace\/acme\/runner"[^>]*data-testid="settings-runner-setup"/);
    assert.match(html, /lasts 24h/);
    assert.match(html, /href="\/workspace\/acme\/settings\/taking-work"[^>]*data-testid="settings-dispatcher-status-check"/);
  });

  test('the Working note renders its minutes from NOBODY_LISTENING_MS, not a second number', () => {
    const html = page({ isOwner: true });
    assert.match(html, new RegExp(`in the last ${Math.round(NOBODY_LISTENING_MS / 60000)} minutes`));
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../lib/render-settings-workspace.js'), 'utf8');
    assert.doesNotMatch(src, /last \d+ minutes/);
  });

  test('one take-grant rule: the key list and the way state agree on what a runner key is', () => {
    const rows = [runnerWorking(), proxyRow({ tokenId: 'dr', scope: 'readWrite', grants: ['dispatch'] }), proxyRow()];
    const way = Object.fromEntries(buildKeyList({ proxyRows: rows, now: NOW }).map(k => [k.id, k.way]));
    for (const r of rows) assert.equal(way[r.tokenId] === 'runner', hasTakeGrant(r), r.tokenId);
    const tw = takingWorkOf({ proxyRows: rows, now: NOW });
    assert.equal(tw.runner.liveCount, rows.filter(hasTakeGrant).length);
  });

  test('the mint and copy controls have their own accessible names', () => {
    const html = page({ isOwner: true });
    assert.match(html, /class="settings-dispatcher-label"[^>]*aria-label="/);
    assert.match(html, /data-testid="settings-dispatcher-submit" aria-label="/);
    assert.match(html, /data-testid="settings-dispatcher-copy" aria-label="/);
  });

  test('only a dispatcher key: the dispatcher reads set up, the runner reads not set up', () => {
    const dispatchRows = [dispatchRow({ lastUsedAt: iso(NOW - 6e4) })];
    const keys = buildKeyList({ dispatchRows, isOwner: true, urlKey: 'acme', now: NOW });
    const html = page({ isOwner: true, keys, takingWork: takingWorkOf({ dispatchRows, now: NOW }) });
    assert.match(html, /data-testid="settings-dispatcher-status" data-tone="ok">Last used 1m ago</);
    assert.match(html, /data-testid="settings-runner-status"[^>]*>No key yet</);
    assert.match(html, /data-testid="settings-dispatcher-key"/);
    assert.doesNotMatch(html, /data-testid="settings-runner-key"/);
  });

  test('a copied runner prompt nobody picked up reads so', () => {
    const proxyRows = [runnerBootstrap()];
    const keys = buildKeyList({ proxyRows, isOwner: true, urlKey: 'acme', now: NOW });
    const html = page({ isOwner: true, keys, takingWork: takingWorkOf({ proxyRows, now: NOW }) });
    assert.match(html, /data-testid="settings-runner-status"[^>]*>Prompt copied, not picked up yet</);
    assert.match(html, /data-testid="settings-runner-key"/);
  });

  test('a member sees the state and the keys, and no mint, no set-up link and no Revoke', () => {
    const dispatchRows = [dispatchRow()];
    const proxyRows = [runnerWorking()];
    const keys = buildKeyList({ proxyRows, dispatchRows, isOwner: false, urlKey: 'acme', now: NOW });
    const html = page({ isOwner: false, keys, takingWork: takingWorkOf({ proxyRows, dispatchRows, now: NOW }) });
    assert.doesNotMatch(html, /settings-dispatcher-form/);
    assert.doesNotMatch(html, /data-settings-ask-route/);
    assert.doesNotMatch(html, /href="\/workspace\/acme\/runner"/);
    assert.match(html, /data-testid="settings-dispatcher-owner-only"/);
    assert.match(html, /data-testid="settings-runner-owner-only"/);
    assert.equal((html.match(/settings-key-owner-only/g) || []).length, 2);
    assert.match(html, /data-testid="settings-dispatcher-status"[^>]*>Key made, not used yet</);
  });

  test('the Settings page renders the area through the route\'s facts', () => {
    const html = renderSettingsPage('Acme', { urlKey: 'acme', area: 'taking-work', isOwner: true, takingWork: takingWorkOf({ now: NOW }), now: NOW });
    assert.match(html, /data-testid="settings-section-dispatcher"/);
    assert.match(html, /data-testid="settings-section-runner-way"/);
  });
});

describe('Running and Health no longer fold the two ways into one', () => {
  test('Running has no Runner group and no "Last poll"; it links to Taking work', () => {
    const html = runningBody({ urlKey: 'acme', isOwner: true, canTakeWork: true });
    assert.doesNotMatch(html, /settings-section-runner"|Last poll|settings-runner-last-poll/);
    assert.match(html, /data-testid="settings-link-taking-work"/);
  });

  test('Health shows each way on its own row', () => {
    const tw = takingWorkOf({ dispatchRows: [dispatchRow({ lastUsedAt: iso(NOW - 6e4) })], now: NOW });
    const html = renderSettingsPage('Acme', { urlKey: 'acme', area: 'health', health: { takingWork: tw }, now: NOW });
    assert.match(html, /data-testid="settings-health-dispatcher"[\s\S]*?Last used 1m ago/);
    assert.match(html, /data-testid="settings-health-runner"[\s\S]*?No key yet/);
    assert.doesNotMatch(html, /settings-health-last-poll|Runner last poll/);
  });
});

describe('the places census (LIN-4698): no page links straight to the runner page, or says "queue token"', () => {
  // The plan's search, kept as a test. Every "Set up a runner" link used to go to /runner (the Claude Code runner
  // only); they all go to Settings › Taking work now, which offers both ways. Only Taking work links to /runner,
  // plus the runner page's own retry link on its error page.
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const walk = (dir, out = []) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = join(dir, name);
      if (statSync(join(ROOT, rel)).isDirectory()) { if (name !== 'runner-kit') walk(rel, out); } else if (/\.(m?js|txt)$/.test(name)) out.push(rel);
    }
    return out;
  };
  const files = [...walk('lib'), ...walk('public'), ...walk('routes')];
  // Code lines only: comments may still tell the history.
  const codeLines = (rel) => readFileSync(join(ROOT, rel), 'utf8').split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => !/^\s*(\/\/|\*|\/\*)/.test(line));

  test('a link to the /runner page is drawn only by Taking work (and the runner page\'s own retry)', () => {
    const hits = [];
    for (const rel of files) {
      for (const { line, n } of codeLines(rel)) {
        if (/router\.get\(/.test(line)) continue; // the page's own route registration
        if (/(?:workspaceUrl\([^)]*'\/runner'|\/workspace\/[^'"`]*\/runner['"`])/.test(line)) hits.push(`${rel}:${n}`);
      }
    }
    assert.deepEqual(hits.map(h => h.split(':')[0]).sort(), ['lib/render-settings-workspace.js', 'routes/runner-setup.js']);
  });

  test('no page says "Set up a runner", "queue token" or "(legacy)"', () => {
    const hits = [];
    for (const rel of files.filter(f => /^(lib\/(render|components\/|settings-|taking-work)|public\/)/.test(f))) {
      for (const { line, n } of codeLines(rel)) {
        if (/Set up a runner|queue token|Queue token|\(legacy\)/.test(line)) hits.push(`${rel}:${n}: ${line.trim().slice(0, 80)}`);
      }
    }
    assert.deepEqual(hits, []);
  });
});
