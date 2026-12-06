// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-2944 Phase 0 — RED-FIRST unit tests for the P0 addenda (1–4), grounded in
// Plan Review Verdict `15237eb1` ("Approve, conditional").
//
// These are the acceptance witnesses for the P0 refactor of
// public/prompt-section.js. They are authored against the UNCHANGED module and
// MUST fail there; the P0 commit that follows makes them green. The captured
// failing output is recorded in the PR description.
//
//   Addendum 1 — thread `source` on the template and Autopilot fetches.
//   Addendum 2 — persist the fields LIN-3079 depends on (proxyForce/kind) and
//                restore them; the appended proxy block is never persisted.
//   Addendum 3 — `idPrefix` option for the dispatch disclosure, default
//                `swipe-<issue.id>` so Swipe output stays byte-identical.
//   Addendum 4 — adopt `window.readSSEStream`; ignore non-object payloads
//                (`[DONE]`), throw on `payload.error`.
//
// public/prompt-section.js is a native module (LIN-4463 piece 5), imported over the fake DOM.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promptSectionWorld } from './helpers/prompt-section-world.js';

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

function makeLocalStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    dump() { return Object.fromEntries(map); },
  };
}

// public/prompt-section.js is a native module (LIN-4463 piece 5), imported over the fake DOM.
// A press is `container.click(dataset)`, which needs the control to be drawn, as a browser needs it. Assertions read the
// drawn markup (`innerHTML`, `querySelector`), node identity, and the drawn control's own properties.
//
// `makeContainer()` makes a container in the world of the most recent `loadPromptSection()`. Each test makes its containers
// straight after its own load, so it always reaches its own world.
let currentWorld = null;
function makeContainer() {
  return currentWorld.makeContainer();
}

// Every element in the container outside `slotSelector`, in document order. A slot repaint keeps all of them: the same
// nodes, still attached. A full render detaches them all.
function nodesOutside(container, slotSelector) {
  const out = [];
  const walk = (el) => {
    for (const child of el.children) {
      if (child.closest(slotSelector)) continue; // the slot and what it holds are not kept
      out.push(child);
      walk(child);
    }
  };
  walk(container);
  return out;
}

async function loadPromptSection(t, { localStorage, readSSEStream, fetchImpl } = {}) {
  const calls = {
    fetch: [], autopilot: [], api: [], disclosure: [], readSSE: [], dispatch: [], clipboard: [],
  };
  const timers = [];
  const windowStubs = {
    escapeHtml: (s) => (s == null ? '' : String(s)),
    stripCodeBlockWrapper: (s) => s,
    renderMarkdown: (s) => String(s == null ? '' : s),
    // Post-P0 the module must call THIS, not its own reader (addendum 4).
    readSSEStream: readSSEStream
      ? async (...args) => { calls.readSSE.push(true); return readSSEStream(...args); }
      : undefined,
    api: async (url, opts) => {
      calls.api.push({ url, opts });
      return { prompt: 'TEMPLATE PROMPT', promptName: 'Template' };
    },
    fetchAutopilotKickoff: async (args) => {
      calls.autopilot.push(args);
      return { prompt: 'AUTOPILOT PROMPT', promptName: 'Autopilot', kind: 'autopilot' };
    },
    ProxyToggle: {
      maybeAppend: async (raw, urlKey, opts) => (opts && opts.force ? `${raw}\n\n## Workspace API access` : raw),
    },
    renderDispatchDisclosure: ({ idPrefix } = {}) => {
      calls.disclosure.push(idPrefix);
      return '<div class="swipe-prompt-options"></div>';
    },
    readDispatchExecControls: () => ({}),
    dispatchPrompt: async (args) => { calls.dispatch.push(args); },
    isPinnedToBottom: () => false,
  };
  if (localStorage) windowStubs.localStorage = localStorage;

  const world = await promptSectionWorld(t, {
    window: windowStubs,
    timers,
    globals: {
      ...(localStorage ? { localStorage } : {}),
      // This suite's own default answers `ok: false`: the error branch of every unstubbed read. The shared default
      // (`ok: true`) would hide it, so it is kept here.
      fetch: async (url, opts) => {
        calls.fetch.push({ url, opts });
        if (fetchImpl) return fetchImpl(url, opts);
        return { ok: false, json: async () => ({}) };
      },
      navigator: { clipboard: { writeText: async (text) => { calls.clipboard.push(text); } } },
    },
  });
  currentWorld = world;

  // The module's own timers (the copy and download label restores, the poll) are collected, not run. A test fires them
  // itself, so the order it sees is the order it asked for.
  async function runTimers() {
    const due = timers.splice(0).filter((t) => !t.cancelled);
    for (const t of due) t.fn();
    await flush();
    await flush();
  }
  return { PromptSection: world.PromptSection, window: world.window, calls, timers, runTimers };
}

function baseOpts(issue, extra = {}) {
  // LIN-3849: `runSetup` (the owner's "set up ›" rung) defaults to the old not-dispatch-enabled state.
  const o = {
    urlKey: 'ws',
    issue,
    hasAI: true,
    dispatchEnabled: false,
    isLocalhost: false,
    customPrompts: [],
    defaultPromptKeys: ['implementation'],
    morePromptKeys: [],
    promptMeta: { implementation: 'Implementation' },
    // LIN-4040 close-out (review A): the run-step rung is enabled only while the card's offer says `offer`.
    row: { action: { kind: 'offer', container: false, step: null, why: 'the run control offers the three rungs' } },
    ...extra,
  };
  return { runSetup: !o.dispatchEnabled, ...o };
}

// setImmediate, not setTimeout: the world collects setTimeout into `timers`, and it is the page's global and the test's.
const flush = () => new Promise((r) => setImmediate(r));

// A Response-like object with an empty (but valid) SSE body, so the baseline's
// own reader still completes rather than throwing on a missing body — keeping
// the addendum-4 reds about the missing readSSEStream adoption, not a harness
// artefact.
function emptyStreamResponse() {
  let sent = false;
  return {
    ok: true,
    async json() { return {}; },
    body: {
      getReader() {
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array() };
          },
        };
      },
    },
  };
}

// A gated ✦ stream (N4/T1): emits the reasoning, then holds until `release()`
// before emitting the prompt, so a test can act while the stream is in flight.
function gatedStream() {
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    release: () => release(),
    readSSEStream: async (response, onEvent) => {
      onEvent('message', { phase: 'reasoning' });
      onEvent('message', { section: 'reasoning', content: 'STREAMED REASONING' });
      await gate;
      onEvent('message', { phase: 'prompt' });
      onEvent('message', { section: 'prompt', content: 'STREAMED PROMPT' });
    },
  };
}

function promptBody(container) {
  const body = container.querySelector('[data-prompt-body]');
  return body ? body.innerHTML : '';
}

// ---------------------------------------------------------------------------
// Addendum 1 — source threading
// ---------------------------------------------------------------------------

describe('P0 addendum 1: source is threaded on the template and Autopilot fetches', () => {
  test('template prompt URL carries ?source=jira when issue.source is set', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-1', identifier: 'JIRA-1', source: 'jira' }));
    await container.click({ prompt: 'implementation' });
    await flush();

    // LIN-3833: the mount's state read is a display read; only the template request is under test here.
    const promptCalls = calls.api.filter((c) => !/\/api\/task\//.test(c.url));
    assert.equal(promptCalls.length, 1);
    assert.match(promptCalls[0].url, /\?source=jira$/);
  });

  test('template prompt URL has no query when issue.source is absent', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-2', identifier: 'LIN-2' }));
    await container.click({ prompt: 'implementation' });
    await flush();

    const promptCalls = calls.api.filter((c) => !/\/api\/task\//.test(c.url));
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].url, '/workspace/ws/api/prompt/issue-2/implementation');
  });

  test('Autopilot kickoff is passed source=jira when issue.source is set', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-3', identifier: 'JIRA-3', source: 'jira' }));
    // The standard `__autopilot__` entry is drawn in no state: production draws only the stepper as an Autopilot entry.
    // The stepper runs the same handler branch, with the same `source` threading, so it is the drawn control pressed.
    assert.ok(container.querySelector('button[data-prompt="__autopilot_stepper__"]'), 'the Autopilot entry is drawn');
    await container.click({ prompt: '__autopilot_stepper__' });
    await flush();

    assert.equal(calls.autopilot.length, 1);
    assert.equal(calls.autopilot[0].source, 'jira');
  });
});

// ---------------------------------------------------------------------------
// Addendum 2 — persisted prompt memory. LIN-3341 DELIBERATELY REVERSES the
// autopilot half (FC call bf44d014): an autopilot prompt is a one-shot dispatch,
// so it is neither saved nor hydrated — a restored one brought the mislabelled
// "run this step" rung back after a reload.
// ---------------------------------------------------------------------------

describe('P0 addendum 2 REVERSED by LIN-3341: autopilot prompt memory is not restored', () => {
  test('a persisted Autopilot entry is NOT restored (idle mount) and its stale key is dropped', async (t) => {
    const ls = makeLocalStorage();
    const issue = { id: 'issue-7', identifier: 'LIN-7' };

    // Session 1: generate an Autopilot prompt. LIN-3341 no longer persists it.
    const first = await loadPromptSection(t, { localStorage: ls });
    const c1 = makeContainer();
    first.PromptSection.init(c1, baseOpts(issue, { proxyEnabled: true }));
    await c1.click({ prompt: '__autopilot_stepper__' });
    await flush();
    assert.match(c1.innerHTML, /AUTOPILOT PROMPT/, 'precondition: the Autopilot result is drawn, so the save check is not vacuous');
    assert.equal(ls.dump()['harbour:prompt-memory:ws:issue-7'], undefined, 'an autopilot result is never saved');

    // A legacy-style autopilot record already in storage (from before LIN-3341).
    ls.setItem('harbour:prompt-memory:ws:issue-7', JSON.stringify({
      v: 1, label: '__autopilot__', name: 'Autopilot', raw: 'AUTOPILOT PROMPT', kind: 'autopilot', proxyForce: true,
    }));

    // Session 2: a fresh module instance sharing the same storage (a reload).
    const second = await loadPromptSection(t, { localStorage: ls });
    const c2 = makeContainer();
    second.PromptSection.init(c2, baseOpts(issue, { proxyEnabled: true, dispatchEnabled: true }));

    assert.equal(c2.getAttribute('data-phase'), 'idle', 'the autopilot prompt is NOT hydrated');
    assert.doesNotMatch(c2.innerHTML, /AUTOPILOT PROMPT/, 'no remembered autopilot prompt reappears');
    assert.equal(ls.getItem('harbour:prompt-memory:ws:issue-7'), null, 'the stale autopilot record is removed on load');
  });

  test('a stored stepper autopilot record is dropped on mount and never cached (the stepper arm)', async (t) => {
    const ls = makeLocalStorage();
    const issue = { id: 'issue-stepper', identifier: 'LIN-ST' };

    // A legacy-style record under the OTHER autopilot label, keyed on `kind`.
    ls.setItem('harbour:prompt-memory:ws:issue-stepper', JSON.stringify({
      v: 1, label: '__autopilot_stepper__', name: 'Autopilot · stepped', raw: 'STEPPER PROMPT', kind: 'autopilot',
    }));

    const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts(issue, { proxyEnabled: true, dispatchEnabled: true }));

    assert.equal(container.getAttribute('data-phase'), 'idle', 'the stepper autopilot prompt is NOT hydrated');
    assert.doesNotMatch(container.innerHTML, /STEPPER PROMPT/, 'no remembered stepper prompt reappears');
    assert.equal(ls.getItem('harbour:prompt-memory:ws:issue-stepper'), null, 'the stale stepper record is removed on load');
    assert.equal(PromptSection.getCached('issue-stepper', 'ws'), null, 'getCached does not surface a dropped autopilot record');
  });

  test('a stored __ai__ record still hydrates fresh (the filter is autopilot-only)', async (t) => {
    const ls = makeLocalStorage();
    const issue = { id: 'issue-ai', identifier: 'LIN-AI' };
    ls.setItem('harbour:prompt-memory:ws:issue-ai', JSON.stringify({
      v: 1, label: '__ai__', name: 'AI Recommendation', raw: 'AI PROMPT', generatedAt: Date.now(),
    }));

    const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts(issue, { aiState: 'off' }));

    assert.equal(container.getAttribute('data-phase'), 'fresh', 'a non-autopilot prompt still hydrates');
    assert.match(container.innerHTML, /AI PROMPT/);
    const cached = PromptSection.getCached('issue-ai', 'ws');
    assert.equal(cached && cached.label, '__ai__');
    assert.equal(cached && cached.name, 'AI Recommendation');
  });

  test('the appended proxy block is never persisted', async (t) => {
    const ls = makeLocalStorage();
    const issue = { id: 'issue-8', identifier: 'LIN-8' };
    const { PromptSection, calls } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts(issue, { proxyEnabled: true }));
    await container.click({ prompt: '__autopilot_stepper__' });
    await flush();
    assert.match(container.innerHTML, /AUTOPILOT PROMPT/, 'precondition: the Autopilot result is drawn');
    await container.click({ action: 'copy' });
    await flush();
    // Not vacuous: the copied text does carry the proxy block, so its absence from storage is a real check.
    assert.match(calls.clipboard.at(-1), /## Workspace API access/, 'precondition: the copy carries the proxy block');

    const persisted = Object.values(ls.dump()).join('\n');
    assert.equal(persisted.includes('## Workspace API access'), false);
  });

  test('a fresh result shows "generated <age> · regenerate"', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-11', identifier: 'LIN-11' }));
    await container.click({ prompt: 'implementation' });
    await flush();

    assert.match(container.innerHTML, /generated/i);
    assert.match(container.innerHTML, /regenerate/i);
  });
});

// ---------------------------------------------------------------------------
// Addendum 3 — idPrefix
// ---------------------------------------------------------------------------

describe('P0 addendum 3: the dispatch disclosure idPrefix is caller-overridable', () => {
  test('two inits for the same issue with different prefixes yield disjoint ids', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const issue = { id: 'issue-1', identifier: 'LIN-1' };

    const a = makeContainer();
    PromptSection.init(a, baseOpts(issue, { dispatchEnabled: true, idPrefix: 'alpha' }));
    await a.click({ prompt: 'implementation' });
    await flush();

    const b = makeContainer();
    PromptSection.init(b, baseOpts(issue, { dispatchEnabled: true, idPrefix: 'beta' }));
    await b.click({ prompt: 'implementation' });
    await flush();

    assert.deepEqual(calls.disclosure, ['alpha', 'beta']);
  });

  test('the default idPrefix stays swipe-<issue.id> (Swipe output byte-identical)', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const issue = { id: 'issue-9', identifier: 'LIN-9' };
    const container = makeContainer();
    PromptSection.init(container, baseOpts(issue, { dispatchEnabled: true }));
    await container.click({ prompt: 'implementation' });
    await flush();

    assert.deepEqual(calls.disclosure, ['swipe-issue-9']);
  });
});

// ---------------------------------------------------------------------------
// Addendum 4 — readSSEStream adoption + handler contract
// ---------------------------------------------------------------------------

function aiOpts(issue) {
  return baseOpts(issue, { hasAI: true });
}

describe('P0 addendum 4: PromptSection adopts window.readSSEStream', () => {
  test('the AI stream is read through window.readSSEStream', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t, {
      readSSEStream: async () => {},
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, aiOpts({ id: 'issue-1', identifier: 'LIN-1' }));
    await container.click({ prompt: '__ai__' });
    await flush();

    assert.equal(calls.readSSE.length, 1);
  });

  test('an error frame ends in the error state (LIN-2980 propagation)', async (t) => {
    const { PromptSection } = await loadPromptSection(t, {
      readSSEStream: async (response, onEvent) => {
        onEvent('message', { error: 'upstream boom' });
      },
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, aiOpts({ id: 'issue-2', identifier: 'LIN-2' }));
    await container.click({ prompt: '__ai__' });
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'error');
    assert.match(container.innerHTML, /upstream boom/);
  });

  test('a non-object [DONE] payload is ignored, and the stream settles fresh', async (t) => {
    const { PromptSection } = await loadPromptSection(t, {
      readSSEStream: async (response, onEvent) => {
        onEvent('message', '[DONE]');
        onEvent('message', { section: 'prompt', content: 'OK PROMPT' });
      },
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, aiOpts({ id: 'issue-3', identifier: 'LIN-3' }));
    await container.click({ prompt: '__ai__' });
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.match(container.innerHTML, /OK PROMPT/);
  });
});

// ---------------------------------------------------------------------------
// P0 review fix-up (verdict d4b4adf7): F1 dead controls, F2 regenerate gate,
// and ledger 7 (a throwing storage). Each assertion was observed failing against
// the unfixed behaviour (stashed prompt-section.js) or an equivalent mutation,
// per the fix-up discipline; excerpts are recorded in the fix-up report.
// ---------------------------------------------------------------------------

describe('P0 fix-up F1: the ladder rungs act, and the Edit slot is not dead', () => {
  test('the enabled run-step rung dispatches the current prompt to cli', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts(
      { id: 'issue-20', identifier: 'LIN-20', url: 'https://x/20' },
      { dispatchEnabled: true }
    ));
    // Generate a prompt first (the rung only acts on an existing prompt).
    await container.click({ prompt: 'implementation' });
    await flush();
    await container.click({ action: 'run-step', target: 'cli' });
    await flush();

    assert.equal(calls.dispatch.length, 1);
    assert.equal(calls.dispatch[0].target, 'cli');
    assert.equal(calls.dispatch[0].prompt, 'TEMPLATE PROMPT');
    assert.equal(calls.dispatch[0].issue.identifier, 'LIN-20');
  });

  test('an idle run-step rung says it needs a prompt and dispatches nothing', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-21', identifier: 'LIN-21' }, { dispatchEnabled: true }));

    await container.click({ action: 'setup', setupNeeds: 'prompt' });
    await flush();

    assert.equal(calls.dispatch.length, 0);
    assert.match(container.innerHTML, /generate a prompt first/);
  });

  test('the idle copy rung is shown disabled with a reason (no silent no-op)', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-22', identifier: 'LIN-22' }));

    assert.match(container.innerHTML, /data-rung="copy"/);
    assert.match(container.innerHTML, /data-setup-needs="prompt"/);
  });

  test('the fresh ladder does not duplicate the action cluster copy', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-23', identifier: 'LIN-23' }));
    await container.click({ prompt: 'implementation' });
    await flush();

    const ladder = container.innerHTML.split('data-testid="opened-task-ladder"')[1] || '';
    assert.equal(ladder.includes('data-rung="copy"'), false);
    // The cluster copy is still there.
    assert.match(container.innerHTML, /class="swipe-prompt-copy"/);
  });

  test('the Swipe Edit slot is hidden unless a caller supplies editUrl', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const plain = makeContainer();
    PromptSection.init(plain, baseOpts({ id: 'issue-24', identifier: 'LIN-24' }));
    assert.equal(plain.innerHTML.includes('swipe-prompt-edit'), false);

    const wired = makeContainer();
    PromptSection.init(wired, baseOpts({ id: 'issue-25', identifier: 'LIN-25' }, { editUrl: 'https://x/25' }));
    assert.match(wired.innerHTML, /class="swipe-prompt-edit"/);
  });
});

describe('P0 fix-up F2: regenerate obeys the same gate as the primary', () => {
  function seededAiMemory(issueId) {
    const ls = makeLocalStorage();
    ls.setItem(`harbour:prompt-memory:ws:${issueId}`, JSON.stringify({
      v: 1, label: '__ai__', name: 'AI Recommendation', raw: 'AI PROMPT',
      reasoning: 'because', generatedAt: Date.now()
    }));
    return ls;
  }

  for (const [name, opts] of [
    ['unconfigured', { aiState: 'unconfigured' }],
  ]) {
    test(`a remembered AI prompt disables regenerate when ${name}`, async (t) => {
      const ls = seededAiMemory('issue-30');
      const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
      const container = makeContainer();
      PromptSection.init(container, baseOpts({ id: 'issue-30', identifier: 'LIN-30' }, opts));

      assert.equal(container.getAttribute('data-phase'), 'fresh');
      assert.match(container.innerHTML, /<button class="opened-task-regenerate" data-prompt="__ai__" disabled/);
    });
  }

  test('a non-AI remembered prompt keeps regenerate enabled', async (t) => {
    const ls = makeLocalStorage();
    ls.setItem('harbour:prompt-memory:ws:issue-31', JSON.stringify({
      v: 1, label: 'implementation', name: 'Implementation', raw: 'TEMPLATE', generatedAt: Date.now()
    }));
    const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-31', identifier: 'LIN-31' }, { aiState: 'off' }));

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.equal(/<button class="opened-task-regenerate"[^>]* disabled/.test(container.innerHTML), false);
  });
});

describe('P0 fix-up ledger 7: a throwing localStorage is recovered from gracefully', () => {
  test('init, generate and persist survive getItem/setItem throwing', async (t) => {
    const throwing = {
      getItem() { throw new Error('storage denied'); },
      setItem() { throw new Error('quota exceeded'); },
      removeItem() { throw new Error('storage denied'); },
    };
    const { PromptSection } = await loadPromptSection(t, { localStorage: throwing });
    const container = makeContainer();

    PromptSection.init(container, baseOpts({ id: 'issue-40', identifier: 'LIN-40' }));
    assert.equal(container.getAttribute('data-phase'), 'idle');

    await container.click({ prompt: 'implementation' });
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.match(container.innerHTML, /TEMPLATE PROMPT/);
  });
});
// ---------------------------------------------------------------------------
// P0 re-review fix-up (verdict fdbefe3d): N1 (a set-up rung in fresh must say
// what it needs) and N2 (the rendered idle run-step stays a set-up rung when
// dispatch is enabled — kills mutant R7). Each observed red first (stashed
// prompt-section.js for N1; the R7 mutation for N2), then restored.
// ---------------------------------------------------------------------------

describe('P0 re-review N1: the set-up notice renders in the fresh state too', () => {
  test('pressing a set-up rung after a prompt lands shows the notice in fresh', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts(
      { id: 'issue-27', identifier: 'LIN-27' },
      { dispatchEnabled: false }
    ));

    await container.click({ prompt: 'implementation' });
    await flush();
    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.equal(/opened-task-setup-notice/.test(container.innerHTML), false);

    await container.click({ action: 'setup', setupNeeds: 'dispatch' });
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.match(container.innerHTML, /opened-task-setup-notice/);
    assert.match(container.innerHTML, /dispatch runner set up/);
  });

  test('a remembered prompt restored into fresh says what a set-up rung needs', async (t) => {
    const ls = makeLocalStorage();
    ls.setItem('harbour:prompt-memory:ws:issue-28', JSON.stringify({
      v: 1, label: 'implementation', name: 'Implementation', raw: 'REMEMBERED', generatedAt: Date.now()
    }));
    const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-28', identifier: 'LIN-28' }, { dispatchEnabled: false }));

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    // Drive the shared handler the same way the delegated click does.
    await container.click({ action: 'setup', setupNeeds: 'dispatch' });
    assert.match(container.innerHTML, /opened-task-setup-notice/);
    assert.match(container.innerHTML, /dispatch runner set up/);
  });
});

describe('P0 re-review N2: the rendered idle run-step stays a set-up rung (R7)', () => {
  test('with dispatch enabled, the rendered idle run-step carries data-action="setup"', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-29', identifier: 'LIN-29' }, { dispatchEnabled: true }));

    const rung = container.innerHTML.match(/<button[^>]*data-rung="run-step"[^>]*>[\s\S]*?<\/button>/);
    assert.ok(rung, 'the run-step rung is rendered');
    assert.match(rung[0], /data-action="setup"/);
    assert.match(rung[0], /set up/);
    assert.equal(/data-action="run-step"/.test(rung[0]), false);
  });
});

// ---------------------------------------------------------------------------
// P0 re-review round 3 (verdict b5b5843e): N3 is one face of a CLASS — a press
// notice whose truth is not tied to the component's phase transitions. These
// table-driven cases cover every phase × rung/setup-need × dispatch/proxy flag
// combination and the transitions between them. Asserted invariants:
//   * a notice appears ONLY after a press (never on init, incl. memory restore);
//   * a notice never survives a phase transition / a new prompt request;
//   * a notice raised in fresh renders until the next transition (N1);
//   * no setup notice sits beside an ENABLED run-step (the N3 contradiction).
// ---------------------------------------------------------------------------

describe('P0 re-review N3: the setup notice is tied to phase transitions (class closure)', () => {
  const COMBOS = [
    { dispatch: false, proxy: false },
    { dispatch: true, proxy: false },
    { dispatch: false, proxy: true },
    { dispatch: true, proxy: true },
  ];
  const noticeCount = (html) => (html.match(/opened-task-setup-notice/g) || []).length;

  function optsFor(combo, opts = {}) {
    return baseOpts(
      { id: `issue-${combo.dispatch}-${combo.proxy}`, identifier: 'LIN-60' },
      { dispatchEnabled: combo.dispatch, ...opts }
    );
  }

  // The setup rungs currently rendered, with the need each advertises.
  function setupRungs(html) {
    const ladder = (html.split('data-testid="opened-task-ladder"')[1] || '').split('</div>')[0];
    return [...ladder.matchAll(/data-rung="([^"]+)"[^>]*data-action="setup"[^>]*data-setup-needs="([^"]+)"/g)]
      .map((m) => ({ rung: m[1], needs: m[2] }));
  }
  function hasEnabledRunStep(html) {
    return /data-rung="run-step"[^>]*data-action="run-step"/.test(html);
  }

  for (const combo of COMBOS) {
    const label = `dispatch=${combo.dispatch} proxy=${combo.proxy}`;

    test(`[${label}] idle starts clean; each rendered setup rung raises a notice`, async (t) => {
      const { PromptSection } = await loadPromptSection(t);
      const container = makeContainer();
      PromptSection.init(container, optsFor(combo));

      assert.equal(noticeCount(container.innerHTML), 0, 'init renders no notice');
      const rungs = setupRungs(container.innerHTML);
      assert.ok(rungs.length > 0, 'idle has at least one setup rung');
      for (const rung of rungs) {
        await container.click({ action: 'setup', setupNeeds: rung.needs });
        assert.equal(noticeCount(container.innerHTML), 1, `exactly one notice after pressing ${rung.rung}`);
      }
    });

    test(`[${label}] a notice raised in idle does not survive the template transition into fresh`, async (t) => {
      const { PromptSection } = await loadPromptSection(t);
      const container = makeContainer();
      PromptSection.init(container, optsFor(combo));

      await container.click({ action: 'setup', setupNeeds: 'prompt' });
      assert.match(container.innerHTML, /generate a prompt first/);

      await container.click({ prompt: 'implementation' });
      await flush();

      assert.equal(container.getAttribute('data-phase'), 'fresh');
      assert.equal(noticeCount(container.innerHTML), 0, 'stale notice cleared on the transition');
      assert.equal(hasEnabledRunStep(container.innerHTML), combo.dispatch, 'no notice beside an enabled run-step');
    });

    test(`[${label}] a fresh setup-rung press shows its notice, and the next request clears it`, async (t) => {
      const { PromptSection } = await loadPromptSection(t);
      const container = makeContainer();
      PromptSection.init(container, optsFor(combo));
      await container.click({ prompt: 'implementation' });
      await flush();
      assert.equal(container.getAttribute('data-phase'), 'fresh');

      const freshRungs = setupRungs(container.innerHTML);
      if (freshRungs.length > 0) {
        await container.click({ action: 'setup', setupNeeds: freshRungs[0].needs });
        assert.equal(noticeCount(container.innerHTML), 1, 'fresh press shows its notice (N1)');
      }

      await container.click({ prompt: 'implementation' });
      await flush();
      assert.equal(noticeCount(container.innerHTML), 0, 'the next request cleared the notice');
    });

    // N4/T1 (verdict a1f95b25): the streaming sub-state of fresh. No rung that
    // needs a prompt is a set-up rung while one is generating; any set-up rung
    // that remains (dispatch/proxy) raises its notice without touching the
    // streamed body; and the stream-settle transition clears that notice (the
    // S-settle mutant leaves it standing beside the now-landed prompt).
    test(`[${label}] streaming: no prompt-needing set-up rung, a press keeps the streamed body, settle clears the notice`, async (t) => {
      const stream = gatedStream();
      const { PromptSection } = await loadPromptSection(t, {
        readSSEStream: stream.readSSEStream,
        fetchImpl: async () => emptyStreamResponse(),
      });
      const container = makeContainer();
      PromptSection.init(container, optsFor(combo));
      await container.click({ prompt: '__ai__' });
      await flush();

      assert.equal(container.getAttribute('data-phase'), 'fresh');
      assert.ok(container.classList.contains('streaming'), 'the stream is in flight');
      assert.match(promptBody(container), /STREAMED REASONING/);
      assert.equal(container.innerHTML.includes('generate a prompt first'), false, 'never "generate a prompt first" while generating');
      const rungs = setupRungs(container.innerHTML);
      assert.equal(rungs.some((r) => r.needs === 'prompt'), false, 'no prompt-needing set-up rung while streaming');

      for (const rung of rungs) {
        await container.click({ action: 'setup', setupNeeds: rung.needs });
        assert.equal(noticeCount(container.innerHTML), 1, `pressing ${rung.rung} mid-stream shows its notice`);
        assert.match(promptBody(container), /STREAMED REASONING/, `pressing ${rung.rung} keeps the streamed body`);
      }

      stream.release();
      await flush();

      assert.equal(container.classList.contains('streaming'), false, 'the stream settled');
      assert.match(promptBody(container), /STREAMED PROMPT/);
      assert.equal(noticeCount(container.innerHTML), 0, 'the settle transition clears a mid-stream notice (T1)');
      assert.equal(hasEnabledRunStep(container.innerHTML), combo.dispatch, 'run-step is ready once the prompt lands');
    });
  }

  test('a notice raised in idle does not survive the AI-stream transition to fresh', async (t) => {
    const { PromptSection } = await loadPromptSection(t, {
      readSSEStream: async (response, onEvent) => {
        onEvent('message', { section: 'prompt', content: 'STREAMED' });
      },
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-stream', identifier: 'LIN-61' }, { dispatchEnabled: true }));

    await container.click({ action: 'setup', setupNeeds: 'prompt' });
    assert.match(container.innerHTML, /generate a prompt first/);

    await container.click({ prompt: '__ai__' });
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.equal(noticeCount(container.innerHTML), 0, 'AI stream transition clears the notice');
  });

  test('a notice raised in idle does not survive the error transition', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-err', identifier: 'LIN-62' }, { dispatchEnabled: true }));

    await container.click({ action: 'setup', setupNeeds: 'prompt' });
    await container.click({ prompt: '__ai__' }); // default fetch returns { ok: false } -> error
    await flush();

    assert.equal(container.getAttribute('data-phase'), 'error');
    assert.equal(noticeCount(container.innerHTML), 0, 'error phase renders no notice');
  });

  test('a remembered prompt restoring into fresh starts with no notice', async (t) => {
    const ls = makeLocalStorage();
    ls.setItem('harbour:prompt-memory:ws:issue-mem', JSON.stringify({
      v: 1, label: '__ai__', name: 'AI Recommendation', raw: 'REMEMBERED', generatedAt: Date.now()
    }));
    const { PromptSection } = await loadPromptSection(t, { localStorage: ls });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-mem', identifier: 'LIN-63' }, { aiState: 'off' }));

    assert.equal(container.getAttribute('data-phase'), 'fresh');
    assert.equal(noticeCount(container.innerHTML), 0);
  });
});

// ---------------------------------------------------------------------------
// P0 re-review round 4 (verdict a1f95b25) N4: a set-up press updates ONLY the
// notice slot. It never re-renders the component, so it cannot clobber the
// prompt body — above all the streamed body while the ✦ stream is in flight.
// ---------------------------------------------------------------------------

describe('P0 re-review N4: a set-up press updates only the notice slot', () => {
  test('in idle, a set-up press shows its notice without a full render', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-70', identifier: 'LIN-70' }, { dispatchEnabled: true }));
    const kept = nodesOutside(container, '[data-setup-notice-slot]');
    assert.ok(kept.length > 0, 'the idle card draws nodes outside the notice slot');

    await container.click({ action: 'setup', setupNeeds: 'prompt' });

    assert.match(container.innerHTML, /<div class="opened-task-setup-notice">generate a prompt first<\/div>/);
    assert.ok(kept.every((node) => node.isConnected), 'no full render on a set-up press: every node outside the notice slot is kept');
  });

  test('in fresh, a set-up press keeps the prompt body and does not re-render', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-71', identifier: 'LIN-71' }));
    await container.click({ prompt: 'implementation' });
    await flush();
    const body = container.querySelector('[data-prompt-body]');
    const kept = nodesOutside(container, '[data-setup-notice-slot]');

    await container.click({ action: 'setup', setupNeeds: 'dispatch' });

    assert.match(container.innerHTML, /dispatch runner set up/);
    assert.equal(promptBody(container), 'TEMPLATE PROMPT');
    assert.equal(container.querySelector('[data-prompt-body]'), body, 'the prompt body is the same node');
    assert.ok(kept.every((node) => node.isConnected), 'no full render on a set-up press');
  });

  test('mid-stream, a set-up press keeps the streamed reasoning and does not re-render', async (t) => {
    const stream = gatedStream();
    const { PromptSection } = await loadPromptSection(t, {
      readSSEStream: stream.readSSEStream,
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-72', identifier: 'LIN-72' }, { dispatchEnabled: false }));
    await container.click({ prompt: '__ai__' });
    await flush();
    assert.ok(container.classList.contains('streaming'), 'the stream is in flight');
    const body = container.querySelector('[data-prompt-body]');
    const kept = nodesOutside(container, '[data-setup-notice-slot]');

    await container.click({ action: 'setup', setupNeeds: 'dispatch' });

    assert.match(container.innerHTML, /dispatch runner set up/);
    assert.match(promptBody(container), /STREAMED REASONING/, 'the streamed body survives the press');
    assert.equal(container.querySelector('[data-prompt-body]'), body, 'the streamed body is the same node');
    assert.ok(kept.every((node) => node.isConnected), 'no full render on a set-up press');
    stream.release();
    await flush();
  });

  test('mid-stream, the prompt-needing rungs are inert and say a prompt is generating', async (t) => {
    const stream = gatedStream();
    const { PromptSection } = await loadPromptSection(t, {
      readSSEStream: stream.readSSEStream,
      fetchImpl: async () => emptyStreamResponse(),
    });
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-73', identifier: 'LIN-73' }, { dispatchEnabled: true }));
    await container.click({ prompt: '__ai__' });
    await flush();

    for (const rung of ['copy', 'run-step']) {
      const html = container.innerHTML.match(new RegExp(`<button[^>]*data-rung="${rung}"[^>]*>[\\s\\S]*?</button>`));
      assert.ok(html, `the ${rung} rung stays shown while streaming`);
      assert.match(html[0], / disabled/);
      assert.match(html[0], /generating/);
      assert.equal(/data-action=/.test(html[0]), false, `the ${rung} rung has no action while streaming`);
    }
    stream.release();
    await flush();
  });
});

// ---------------------------------------------------------------------------
// LIN-3211: the run-step rung sends a harness. The rung sits OUTSIDE the
// options panel (its ladder and the panel are siblings in the card), so a
// `btn.closest('.swipe-prompt-options')` lookup finds nothing and HEAD sends
// `harness: null`. The rung must read its own card's panel and use a non-blank
// harness from it, otherwise `claude-code`. The opencode case pins the accepted
// LIN-1094 behaviour change: the panel choice is honoured, not overridden.
// ---------------------------------------------------------------------------

describe('LIN-3211 / LIN-3833: the run-step rung sends only a chosen harness; a blank one goes to the server', () => {
  // `panelHarness`: what the card's panel selector holds ('' = the blank "—"
  // option). `panel: false`: no panel rendered in the card at all.
  async function pressRung(t, { panelHarness = 'claude-code', panel = true } = {}) {
    const { PromptSection, window, calls } = await loadPromptSection(t);
    if (!panel) window.renderDispatchDisclosure = () => '';
    // The card's panel, as the reader is given it: the drawn `.swipe-prompt-options`, and nothing else. A real
    // readDispatchExecControls reads the harness select inside the element it is given, and returns null for anything
    // else (public/common.js, readDispatchExecControls). This stub keeps that contract without a `<select>`.
    window.readDispatchExecControls = (scopeEl) => (scopeEl && scopeEl.classList.contains('swipe-prompt-options')
      ? { model: null, harness: panelHarness || null }
      : { model: null, harness: null });
    const container = makeContainer();
    PromptSection.init(container, baseOpts(
      { id: 'issue-3211', identifier: 'LIN-3211', url: 'https://x/3211' },
      { dispatchEnabled: true }
    ));
    await container.click({ prompt: 'implementation' });
    await flush();
    if (panel) assert.ok(container.querySelector('.swipe-prompt-options'), 'precondition: the card renders its panel');
    // The rung is in the ladder, outside the panel: the press reads its own card's panel, as the real DOM does.
    await container.click({ action: 'run-step', target: 'cli' });
    await flush();
    assert.equal(calls.dispatch.length, 1, 'the rung dispatched once');
    return calls.dispatch[0];
  }

  // LIN-3833 (Q1): the client no longer forces claude-code. An untouched or blank control sends no
  // harness, and the server settles it for an opened-task run (`surface`, asserted in
  // lin-3833-run-sources.test.js and, through enterSessionDispatch, in lin-3833-session-harness-wiring.test.js,
  // which also carries the structured-token half of LIN-3211).
  test('a chosen claude-code is sent as chosen', async (t) => {
    assert.equal((await pressRung(t, { panelHarness: 'claude-code' })).harness, 'claude-code');
  });

  test('panel set to opencode → opencode (LIN-1094: the panel choice is honoured)', async (t) => {
    assert.equal((await pressRung(t, { panelHarness: 'opencode' })).harness, 'opencode');
  });

  test('panel blank ("—") → no harness sent (LIN-3833, was claude-code)', async (t) => {
    assert.equal((await pressRung(t, { panelHarness: '' })).harness, null);
  });

  test('no panel in the card → no harness sent (LIN-3833, was claude-code)', async (t) => {
    assert.equal((await pressRung(t, { panel: false })).harness, null);
  });
});

// =============================================================================
// LIN-2944 P1 F9 / addendum 7: the picker and the primary under flag states.
// Home's inline renderer (renderPromptButtons) is retired; these truth
// conditions now live in the shared component.
// =============================================================================
describe('LIN-2944 P1 F9: the picker and the primary under the flag states', () => {
  test('templates, "more" keys and custom prompts render under "other prompts"', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-pick', identifier: 'LIN-PICK' }, {
      defaultPromptKeys: ['implementation', 'plan'],
      morePromptKeys: ['retro'],
      promptMeta: { implementation: 'Implementation', plan: 'Plan', retro: 'Retro' },
      customPrompts: [{ id: 'c1', name: 'Custom One' }]
    }));

    assert.ok(container.innerHTML.includes('data-testid="other-prompts"'), 'other-prompts group present');
    assert.ok(container.innerHTML.includes('data-prompt="implementation"'), 'default template present');
    assert.ok(container.innerHTML.includes('data-prompt="plan"'), 'second default template present');
    assert.ok(container.innerHTML.includes('data-prompt="__more__"'), 'more toggle present (more key + custom prompt)');

    await container.click({ prompt: '__more__' });
    assert.ok(container.innerHTML.includes('data-prompt="retro"'), 'more-key template revealed');
    assert.ok(container.innerHTML.includes('data-prompt="custom:c1"'), 'custom prompt revealed');
  });

  // LIN-3848: the promptButtons switch is gone — the other prompts always show,
  // and a stale `promptButtons: false` option is ignored.
  test('the other prompts are always shown, even with a stale promptButtons=false (LIN-3848)', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-pb', identifier: 'LIN-PB' }, { promptButtons: false }));
    assert.ok(container.innerHTML.includes('data-testid="other-prompts"'), 'templates shown');
    assert.ok(container.innerHTML.includes('data-testid="opened-task-go"'), '✦ primary shown');
  });

  test('a stale aiState=off is not a state any more: no "AI suggestions are off" reason (LIN-3848)', async (t) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-off', identifier: 'LIN-OFF' }, { aiState: 'off' }));
    assert.ok(!container.innerHTML.includes('AI suggestions are off'));
  });

  test('unconfigured disables the ✦ next-step with a reason and a click spends nothing (F9)', async (t) => {
    const { PromptSection, calls } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts({ id: 'issue-ai', identifier: 'LIN-AI' }, { aiState: 'unconfigured', hasAI: false }));

    assert.match(container.innerHTML, /data-testid="opened-task-next-step"[^>]*disabled/, 'next step is disabled');
    assert.match(container.innerHTML, /data-testid="opened-task-primary-reason"[^>]*>needs OpenRouter/, 'plain-words reason shown');

    // The drawn next step is disabled. A browser never fires a disabled control, but loadWorld's click reaches the listener
    // regardless, so this press reaches handleClick's own `btn.disabled` guard (prompt-section.js:2515). That guard is the
    // load-bearing half, witnessed here through the real DOM on the drawn node.
    const next = container.querySelector('[data-testid="opened-task-next-step"]');
    assert.ok(next && next.hasAttribute('disabled'), 'precondition: the next step is drawn disabled');
    await container.click({ testid: 'opened-task-next-step', prompt: '__ai__' });
    await flush();
    assert.equal(calls.fetch.length, 0, 'no recommend request from a disabled primary');
  });
});

// =============================================================================
// LIN-836 / LIN-2944 P1 / LIN-3341: the Autopilot proxy gate, re-pinned on the
// shared component. Go is the classic entry now (it dispatches directly); the
// stepper is the "other prompts" sibling.
// =============================================================================
describe('LIN-836 / LIN-2944 P1: the Autopilot proxy gate', () => {
  const issue = { id: 'issue-ap', identifier: 'LIN-AP', title: 'A task', state: { type: 'started' }, labels: { nodes: [] } };
  const mount = async (t, extra) => {
    const { PromptSection } = await loadPromptSection(t);
    const container = makeContainer();
    PromptSection.init(container, baseOpts(issue, extra));
    return container;
  };

  test('run controls ⇒ Go is the enabled run-task entry, plus the stepper sibling', async (t) => {
    const container = await mount(t, { dispatchEnabled: true });
    assert.match(container.innerHTML, /data-rung="run-task"[^>]*data-action="go"/, 'Go is the enabled run-task entry');
    assert.match(container.innerHTML, /data-prompt="__autopilot_stepper__"/, 'stepper sibling renders under other prompts');
  });

  test('owner with no way to run ⇒ Go is a set-up entry; the stepper (a key tool) still renders', async (t) => {
    const container = await mount(t, { dispatchEnabled: false, runSetup: true });
    assert.match(container.innerHTML, /data-rung="run-task"[^>]*data-action="setup"/, 'Go shows ○ set up');
    assert.equal(container.innerHTML.includes('data-prompt="__autopilot__"'), false, 'no enabled Autopilot entry');
    assert.match(container.innerHTML, /data-prompt="__autopilot_stepper__"/, 'LIN-3849: key tools have no switch');
  });

  test('member (neither bit) ⇒ no Go control and no set-up rung at all', async (t) => {
    const container = await mount(t, { dispatchEnabled: false, runSetup: false });
    assert.equal(/data-rung="run-task"/.test(container.innerHTML), false, 'no Go');
    assert.equal(/data-setup-needs="dispatch"/.test(container.innerHTML), false, 'no set-up rung for running');
    assert.equal(/data-rung="run-step"/.test(container.innerHTML), false, 'no run-step rung');
    assert.equal(/data-action="go"/.test(container.innerHTML), false);
    assert.match(container.innerHTML, /data-rung="copy"/, 'the copy rung stays');
  });
});
