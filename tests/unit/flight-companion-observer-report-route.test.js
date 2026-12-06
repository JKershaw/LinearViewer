// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Route-level tests for the LIN-2395 read-only observer report panel on the
 * Flight Companion page (routes/flight-companion.js + lib/render-flight-companion.js).
 *
 * Driven through a real Express app with only the observerStateStore faked
 * (LIN-2023 bind convention: listen(0, '127.0.0.1'), addressed the same way).
 *
 * Covers: an honest empty state when no report has ever been written, a real
 * report rendering with lane counts + narrative + flags + two DISTINCT
 * freshness stamps (report vs. census), and — the load-bearing guard — that
 * request/render handling can only ever call `readCurrent` on the store,
 * never `ensureSeeded`/`advance`. A bug in this route can therefore never
 * become an observer-state write.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import { createFlightCompanionRoutes, buildCensusSeedText } from '../../routes/flight-companion.js';
import { runObserverPass, PASS_INSTANCE_PREFIX } from '../../lib/observer-pass.js';
import { readSheets, appliedDecls } from '../helpers/css-rules.js';

function readOnlyObserverStateStore(doc) {
  return {
    calls: [],
    async readCurrent(instanceKey) {
      this.calls.push({ method: 'readCurrent', instanceKey });
      return doc;
    },
    async ensureSeeded() {
      this.calls.push({ method: 'ensureSeeded' });
      throw new Error('the Flight Companion route must never call ensureSeeded — read-only');
    },
    async advance() {
      this.calls.push({ method: 'advance' });
      throw new Error('the Flight Companion route must never call advance — read-only');
    }
  };
}

/**
 * LIN-2645: a permissive in-memory ObserverStateStore — enough of the real
 * contract (ensureSeeded/readCurrent/advance with CAS + identical-state no-op)
 * for `runObserverPass` to write a report, so the agreement test can render
 * the page from a report the pass actually produced rather than a hand-built
 * literal.
 */
function memoryObserverStateStore(seed = {}) {
  const docs = new Map(Object.entries(seed));
  return {
    calls: [],
    async readCurrent(instanceKey) {
      this.calls.push({ method: 'readCurrent', instanceKey });
      return docs.get(instanceKey) || null;
    },
    async ensureSeeded(instanceKey, seedState) {
      if (!docs.has(instanceKey)) docs.set(instanceKey, { rev: 1, state: seedState, stateHash: 'seed' });
      const doc = docs.get(instanceKey);
      return { rev: doc.rev, state: doc.state };
    },
    async advance(instanceKey, expectedRev, nextState) {
      const doc = docs.get(instanceKey);
      if (!doc || doc.rev !== expectedRev) return false;
      if (JSON.stringify(doc.state) === JSON.stringify(nextState)) return true;
      docs.set(instanceKey, { rev: doc.rev + 1, state: nextState, stateHash: `h${doc.rev + 1}` });
      return true;
    }
  };
}

function buildApp({ observerStateStore }) {
  const app = express();
  app.use((req, res, next) => {
    req.session = { features: { flightCompanion: true }, workspaces: [{ urlKey: 'acme' }] };
    next();
  });
  app.use(createFlightCompanionRoutes({
    workspaceFromUrl: (req, res, next) => { req.workspace = { urlKey: 'acme' }; next(); },
    getOpenRouterSource: () => null,
    getDeployInfo: () => ({}),
    observerStateStore,
    // LIN-3370: explicit catalog loader — this fixture's workspace does not
    // satisfy shouldMockAi, so the default would reach live openrouter.ai.
    getModelCatalog: async () => []
  }));
  return app;
}

async function get(app, path) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('Flight Companion — LIN-2395 observer report panel (route)', () => {
  test('honest empty state when the observer-pass instance has never been seeded', async () => {
    const observerStateStore = readOnlyObserverStateStore(null);
    const app = buildApp({ observerStateStore });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');
    assert.strictEqual(status, 200);
    assert.match(text, /No observer pass has run for this workspace yet\./);
    assert.deepStrictEqual(observerStateStore.calls, [
      // LIN-2621: the GET handler ALSO reads the companion + census docs
      // once each per page load, for the status strip's last-check-in and
      // sweep-liveness/no-census lines — still read-only (readCurrent ONLY),
      // the same discipline this file's own header/guard enforces.
      { method: 'readCurrent', instanceKey: 'pass:v1:acme' },
      { method: 'readCurrent', instanceKey: 'companion:v1:acme' },
      { method: 'readCurrent', instanceKey: 'sweep:v1:acme' },
    ]);
  });

  test('honest empty state when the instance exists but is still at the seed marker (never completed one tick)', async () => {
    const observerStateStore = readOnlyObserverStateStore({ state: { v: 1, seeded: true }, rev: 1, updatedAt: new Date() });
    const app = buildApp({ observerStateStore });
    const { text } = await get(app, '/workspace/acme/flight-companion');
    assert.match(text, /No observer pass has run for this workspace yet\./);
  });

  test('renders a real report: narrative, lane counts, flags, attention rows, and TWO DISTINCT freshness stamps (report vs. census)', async () => {
    const reportDoc = {
      rev: 4,
      updatedAt: new Date('2026-08-30T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'off',
        summary: 'One loop blocked.',
        report: {
          lanes: { working: 2, silent: 0, blocked: 1, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          attentionCount: 1,
          attention: [{ loopId: 'l3', issue: 'LIN-3003', lane: 'blocked', stage: 'plan', since: '2026-08-30T05:33:11.858Z' }],
          narrative: 'Two loops working, one blocked on a decision.',
          flags: ['blocked-cluster'],
          degraded: null,
          censusGroundedAt: '2026-08-30T07:00:00.000Z',
          censusRev: 12
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');

    assert.strictEqual(status, 200);
    assert.match(text, /Two loops working, one blocked on a decision\./);
    assert.match(text, /blocked-cluster/);
    assert.doesNotMatch(text, /Authority:/, 'LIN-3848: the authority line is gone');
    // The stored attention row must be visible — this is the read surface
    // LIN-2405 closes.
    assert.match(text, /LIN-3003/);
    assert.match(text, /plan/);
    assert.match(text, /2026-08-30T05:33:11\.858Z/);
    // The report's OWN freshness stamp (doc.updatedAt) ...
    assert.match(text, /2026-08-30T07:15:00\.000Z/);
    // ... and the census's freshness stamp (report.censusGroundedAt) must
    // BOTH appear, distinctly — never conflated into one timestamp.
    assert.match(text, /2026-08-30T07:00:00\.000Z/);
    assert.deepStrictEqual(observerStateStore.calls, [
      // LIN-2621: the GET handler ALSO reads the companion + census docs
      // once each per page load, for the status strip's last-check-in and
      // sweep-liveness/no-census lines — still read-only (readCurrent ONLY),
      // the same discipline this file's own header/guard enforces.
      { method: 'readCurrent', instanceKey: 'pass:v1:acme' },
      { method: 'readCurrent', instanceKey: 'companion:v1:acme' },
      { method: 'readCurrent', instanceKey: 'sweep:v1:acme' },
    ]);
  });

  test('renders attention row truncation via attentionCount when the array is capped', async () => {
    const reportDoc = {
      rev: 5,
      updatedAt: new Date('2026-08-30T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'off',
        summary: 'Several blocked.',
        report: {
          lanes: { working: 0, silent: 0, blocked: 12, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          attentionCount: 12,
          attention: [{ loopId: 'l1', issue: 'LIN-1', lane: 'blocked', stage: 'implement', since: '2026-08-30T05:00:00.000Z' }],
          narrative: 'A dozen loops are blocked.',
          flags: [],
          degraded: null,
          censusGroundedAt: '2026-08-30T07:00:00.000Z',
          censusRev: 12
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { text } = await get(app, '/workspace/acme/flight-companion');
    assert.match(text, /LIN-1/);
    assert.match(text, /…and 11 more/);
  });

  test('a report with no attention field renders the empty state, not a crash', async () => {
    const reportDoc = {
      rev: 6,
      updatedAt: new Date('2026-08-30T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'off',
        summary: 'Quiet.',
        report: {
          lanes: { working: 0, silent: 0, blocked: 0, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          narrative: 'Nothing to report.',
          flags: [],
          degraded: null,
          censusGroundedAt: '2026-08-30T07:00:00.000Z',
          censusRev: 3
          // no attention / attentionCount at all
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');
    assert.strictEqual(status, 200);
    assert.match(text, /No attention rows this tick\./);
  });

  test('an old report carrying a stale authority stamp renders with no Authority line (LIN-3848)', async () => {
    const reportDoc = {
      rev: 2,
      updatedAt: new Date('2026-08-30T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'on-unimplemented',
        summary: 'Quiet.',
        report: {
          lanes: { working: 0, silent: 0, blocked: 0, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          attentionCount: 0,
          narrative: 'The fleet census is empty right now — no active loops to observe.',
          flags: [],
          degraded: null,
          censusGroundedAt: '2026-08-30T07:00:00.000Z',
          censusRev: 3
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { text } = await get(app, '/workspace/acme/flight-companion');
    assert.doesNotMatch(text, /Authority:|on-unimplemented/);
    assert.match(text, /No flags this tick\./);
    assert.deepStrictEqual(observerStateStore.calls, [
      // LIN-2621: the GET handler ALSO reads the companion + census docs
      // once each per page load, for the status strip's last-check-in and
      // sweep-liveness/no-census lines — still read-only (readCurrent ONLY),
      // the same discipline this file's own header/guard enforces.
      { method: 'readCurrent', instanceKey: 'pass:v1:acme' },
      { method: 'readCurrent', instanceKey: 'companion:v1:acme' },
      { method: 'readCurrent', instanceKey: 'sweep:v1:acme' },
    ]);
  });

  test('omitting observerStateStore entirely still renders the page with the honest empty state (no crash)', async () => {
    const app = buildApp({ observerStateStore: undefined });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');
    assert.strictEqual(status, 200);
    assert.match(text, /No observer pass has run for this workspace yet\./);
  });

  test('LIN-2410: a rejecting readCurrent degrades to the empty-state panel and still carries the kickoff prompt, instead of 500ing the whole page', async () => {
    const observerStateStore = {
      calls: [],
      async readCurrent(instanceKey) {
        this.calls.push({ method: 'readCurrent', instanceKey });
        throw new Error('store unavailable');
      },
      async ensureSeeded() {
        throw new Error('the Flight Companion route must never call ensureSeeded — read-only');
      },
      async advance() {
        throw new Error('the Flight Companion route must never call advance — read-only');
      }
    };
    const app = buildApp({ observerStateStore });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');
    assert.strictEqual(status, 200);
    assert.match(text, /No observer pass has run for this workspace yet\./);
    // The page's primary deliverable — the kickoff prompt — must survive a
    // rejecting observer-state read, not just the empty-state panel.
    assert.match(text, /id="flight-companion-prompt"/);
    assert.deepStrictEqual(observerStateStore.calls, [
      // LIN-2621: the GET handler ALSO reads the companion + census docs
      // once each per page load, for the status strip's last-check-in and
      // sweep-liveness/no-census lines — still read-only (readCurrent ONLY),
      // the same discipline this file's own header/guard enforces.
      { method: 'readCurrent', instanceKey: 'pass:v1:acme' },
      { method: 'readCurrent', instanceKey: 'companion:v1:acme' },
      { method: 'readCurrent', instanceKey: 'sweep:v1:acme' },
    ]);
  });

  test('LIN-2645: renders the fossil summary line from report.* so a truncated:false report is not read as a clean fleet', async () => {
    const reportDoc = {
      rev: 7,
      updatedAt: new Date('2026-09-05T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'off',
        summary: 'Fossil-dominated.',
        report: {
          lanes: { working: 1, silent: 313, blocked: 52, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          attentionCount: 1,
          attention: [{ loopId: 'l1', issue: 'LIN-1', lane: 'blocked', stage: 'implement', since: '2026-09-05T05:00:00.000Z' }],
          staleAttentionCount: 365,
          staleAttentionThresholdMs: 7 * 24 * 60 * 60 * 1000,
          narrative: 'One fresh decision; a large fossil tail.',
          flags: [],
          degraded: null,
          censusGroundedAt: '2026-09-05T07:00:00.000Z',
          censusRev: 12
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { status, text } = await get(app, '/workspace/acme/flight-companion');
    assert.strictEqual(status, 200);
    assert.match(text, /<p class="fc-obs-stale">\+365 silent \/ blocked rows older than 7d, not listed above<\/p>/);
  });

  test('LIN-2645: a report without the stale fields renders no summary line (pre-LIN-2619 report docs)', async () => {
    const reportDoc = {
      rev: 8,
      updatedAt: new Date('2026-09-05T07:15:00.000Z'),
      state: {
        v: 1,
        authority: 'off',
        summary: 'Quiet.',
        report: {
          lanes: { working: 0, silent: 0, blocked: 0, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
          attentionCount: 0,
          attention: [],
          narrative: 'Nothing to report.',
          flags: [],
          degraded: null,
          censusGroundedAt: '2026-09-05T07:00:00.000Z',
          censusRev: 3
        }
      }
    };
    const observerStateStore = readOnlyObserverStateStore(reportDoc);
    const app = buildApp({ observerStateStore });
    const { text } = await get(app, '/workspace/acme/flight-companion');
    assert.doesNotMatch(text, /fc-obs-stale/);
  });

  test('LIN-2645 agreement: the panel line and the companion census seed carry the SAME fossil count off one census', async () => {
    const censusDoc = {
      rev: 4,
      stateHash: 'h',
      updatedAt: new Date('2026-09-05T07:00:00.000Z'),
      state: {
        lanes: { working: 1, silent: 313, blocked: 52, terminal: 0, queued: 0, resolved: 0, unknown: 0 },
        attention: [],
        truncated: false,
        staleAttentionCount: 365,
        staleAttentionThresholdMs: 7 * 24 * 60 * 60 * 1000
      }
    };
    // The seed reads the census doc directly (buildCensusSeedText) ...
    const seedText = buildCensusSeedText(censusDoc);
    assert.ok(seedText.includes('+365 silent / blocked rows older than 7d, not listed'), seedText);

    // ... and the panel reads report.*, which the pass lifts off that SAME
    // census doc. Run the real pass so the agreement is end-to-end rather
    // than a hand-built report literal.
    const observerStateStore = memoryObserverStateStore({ 'sweep:v1:acme': censusDoc });
    await runObserverPass('acme', {
      observerStateStore,
      workspacePreferencesStore: { getWorkspacePreferences: async () => ({}) },
      now: Date.parse('2026-09-05T07:15:00.000Z')
    });
    const reportDoc = await observerStateStore.readCurrent(`${PASS_INSTANCE_PREFIX}acme`);
    assert.strictEqual(reportDoc.state.report.staleAttentionCount, 365);

    const app = buildApp({ observerStateStore });
    const { text } = await get(app, '/workspace/acme/flight-companion');
    assert.match(text, /\+365 silent \/ blocked rows older than 7d, not listed above/);
  });

  /**
   * LIN-2645 close-out, ledger item L1. The route tests above assert the line
   * is EMITTED; none of them proves it is legible in place. Shipped without a
   * rule, `.fc-obs-stale` inherited the page body's full size and colour with
   * no bottom margin, so the quietest line in the panel rendered as the
   * loudest and butted flush against the meta line (witnessed in a browser
   * against this very route, at report.staleAttentionCount > 0).
   *
   * Asserted against the stylesheet source rather than a browser, the way
   * tests/unit/theme.test.js pins style.css: the failure mode is an ABSENT
   * rule, which a text assertion catches exactly. The reference is the
   * directly analogous sibling `.fc-obs-attention-overflow` — the summary
   * line's register is "a footnote to the list above", not "another finding".
   */
  test('LIN-2645 L1: .fc-obs-stale carries a de-emphasised rule matching its .fc-obs-attention-overflow sibling', () => {
    // What applies to each selector on the flight-companion page, in its sheet order (LIN-4015: rules are asked of the
    // helper, so the two selectors may share one list or sit in two rules and the answer is the same).
    const sheets = readSheets(['/style.css', '/common-actions.css', '/chat.css', '/flight-companion.css']);
    const declsOf = (selector) => [...appliedDecls(sheets, selector)].map(([prop, value]) => `${prop}: ${value}`).sort();
    assert.deepStrictEqual(
      declsOf('.fc-obs-stale'),
      declsOf('.fc-obs-attention-overflow'),
      'expected the fossil summary line to take the same de-emphasised register (muted colour, reduced size, 0.6rem rhythm) as the attention-overflow line it sits beside'
    );
  });
});
