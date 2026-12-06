// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-2942 — the opened task's ladder records which way the task was taken.
//
// 1. Vocabulary drift pin: the store's RUNGS / NEEDS are exactly the
//    `data-rung` / `data-setup-needs` values renderLadder emits across every
//    ladder state, so neither side can grow a value the other does not know.
// 2. The client hooks in public/prompt-section.js, per the design's rung
//    mapping: copy/download → copy or run-task act:copy; a set-up press →
//    ready:false with its needs, and no dispatch; the run-task press; a dispatch
//    passes entryRung and the client records nothing; a refused act records no
//    act; ✦ "next step" is not a mode event; a failed record never alters the press.
//
// public/prompt-section.js is a native module (LIN-4463 piece 5), imported over the fake DOM.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { RUNGS, NEEDS, SURFACES, validateTaskModeEvent } from '../../lib/task-mode-store.js';
import { promptSectionWorld } from './helpers/prompt-section-world.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The container is a real element in the world (promptSectionWorld). The suite's press is its own: a synthetic button with the
 * dataset given, handed to the container's click listeners. The fake's own `click` needs a drawn button, and these presses
 * name rungs and actions the suite does not draw (LIN-4296: moved onto the shared fake, the press shim stays here).
 */
function makeContainer(world) {
  const container = world.makeContainer();
  // The press is not in the tree, and the client's router drops a press outside its container. The suite's press counts as
  // inside, as the old stub container said every node was.
  container.contains = () => true;
  container.click = async (dataset) => {
    const btn = { dataset: { ...dataset }, disabled: false, textContent: '', classList: { add() {}, remove() {} }, closest: (sel) => (/^button/.test(sel) ? btn : null) };
    for (const fn of container.listenersOf('click')) await fn({ target: btn });
    return btn;
  };
  return container;
}

async function loadPromptSection(t, { copyFails = false, recordFails = false, recordThrowsSync = false } = {}) {
  const calls = { records: [], dispatch: [], fetch: [], autopilotFetch: [], anchorClicks: [] };
  const world = await promptSectionWorld(t, {
    window: {
      escapeHtml: (s) => (s == null ? '' : String(s)),
      stripCodeBlockWrapper: (s) => s,
      renderMarkdown: (s) => String(s == null ? '' : s),
      api: async () => ({ prompt: 'TEMPLATE PROMPT', promptName: 'Template' }),
      fetchAutopilotKickoff: async (args) => { calls.autopilotFetch.push(args); return { prompt: 'AUTOPILOT PROMPT', promptName: 'Autopilot', kind: 'autopilot' }; },
      ProxyToggle: {
        maybeAppend: async (raw) => {
          if (copyFails) throw new Error('a driver copy is refused for a non-owner');
          return raw;
        },
      },
      renderDispatchDisclosure: () => '<div class="swipe-prompt-options"></div>',
      // The suite's stub: this suite never reads a select. Its disclosure is a bare <div>, so there is no control to read.
      readDispatchExecControls: () => ({}),
      dispatchPrompt: async (args) => { calls.dispatch.push(args); return { item: { id: 'disp-1' } }; },
      isPinnedToBottom: () => false,
      toast: () => {},
    },
    timers: [], // collected and never run, as the suite's old no-op setTimeout did
    globals: {
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
      fetch: (url, opts) => {
        if (recordThrowsSync && url.endsWith('/api/task-mode')) throw new Error('fetch unavailable');
        return sandboxFetch(url, opts);
      },
    },
  });
  async function sandboxFetch(url, opts) {
    calls.fetch.push({ url, opts });
    if (url.endsWith('/api/task-mode')) {
      calls.records.push({ url, opts, body: JSON.parse(opts.body) });
      if (recordFails) throw new Error('offline');
      return { ok: true, status: 204 };
    }
    return { ok: false, json: async () => ({}) };
  }
  // The download's anchor click: a suite-local recorder around document.createElement, since the fake has no click() (the
  // census stop for this suite, LIN-4296). The download itself is unchanged; the recorder only sees the click.
  const realCreate = world.document.createElement.bind(world.document);
  world.document.createElement = (name) => {
    const el = realCreate(name);
    if (String(name).toLowerCase() === 'a') el.click = () => calls.anchorClicks.push({ download: el.download });
    return el;
  };
  return { PromptSection: world.PromptSection, window: world.window, calls, world };
}

const ISSUE = { id: 'uuid-42', identifier: 'LIN-42', title: 'A task' };

function baseOpts(extra = {}) {
  // LIN-3849: `runSetup` (the owner's "set up ›" rung) defaults to the old not-dispatch-enabled state.
  const o = {
    urlKey: 'ws',
    issue: ISSUE,
    surface: 'swipe',
    hasAI: true,
    dispatchEnabled: true,
    isLocalhost: false,
    customPrompts: [],
    defaultPromptKeys: ['implementation'],
    morePromptKeys: [],
    promptMeta: { implementation: 'Implementation' },
    ...extra,
  };
  return { runSetup: !o.dispatchEnabled, ...o };
}

const flush = () => new Promise((r) => setImmediate(r));

async function mount(t, extra, loadOpts) {
  const loaded = await loadPromptSection(t, loadOpts);
  const container = makeContainer(loaded.world);
  loaded.PromptSection.init(container, baseOpts(extra));
  return { ...loaded, container };
}

async function withResult(t, label, extra, loadOpts) {
  const m = await mount(t, extra, loadOpts);
  await m.container.click({ prompt: label });
  await flush();
  return m;
}

describe('LIN-2942 vocabulary drift pin', () => {
  test('RUNGS and NEEDS are exactly the data-rung / data-setup-needs values renderLadder emits', async (t) => {
    const rungs = new Set();
    const needs = new Set();
    const collect = (html) => {
      // LIN-3341: `run-task` is now emitted by the Go block, not the ladder, so
      // scan the whole opened-task markup, not just `.opened-task-ladder`.
      for (const m of html.matchAll(/data-rung="([^"]+)"/g)) rungs.add(m[1]);
      for (const m of html.matchAll(/data-setup-needs="([^"]+)"/g)) needs.add(m[1]);
    };
    // LIN-3849: the states are run controls on, set-up rung (owner, no way to
    // run), and neither (member).
    for (const state of [{ dispatchEnabled: true, runSetup: false }, { dispatchEnabled: false, runSetup: true }, { dispatchEnabled: false, runSetup: false }]) {
      const idle = await mount(t, state);
      collect(idle.container.innerHTML);
      const fresh = await withResult(t, 'implementation', state);
      collect(fresh.container.innerHTML);
    }
    assert.deepEqual([...rungs].sort(), [...RUNGS].sort());
    assert.deepEqual([...needs].sort(), [...NEEDS].sort());
  });
});

describe('LIN-2944 P1: SURFACES drift pin', () => {
  test('SURFACES is exactly the surface values PromptSection.init callers pass', () => {
    // The store's SURFACES vocabulary must match the `surface:` values the
    // PromptSection.init call sites pass (public/swipe.js, public/app.js), so a
    // caller cannot start reporting a surface the route would reject (or the
    // route accept one no caller sends). Mirrors the RUNGS/NEEDS pin above.
    const values = new Set();
    // LIN-3975: the task page's run control (lib/render-task-page.js) is the third caller, surface `task`.
    for (const file of ['../../public/swipe.js', '../../public/app.js', '../../lib/render-task-page.js']) {
      const src = readFileSync(join(__dirname, file), 'utf8');
      for (const m of src.matchAll(/surface:\s*'([a-z]+)'/g)) values.add(m[1]);
    }
    assert.deepEqual([...values].sort(), [...SURFACES].sort());
  });
});

describe('LIN-2944 P1: handleDispatch threads the mount surface', () => {
  for (const surface of ['swipe', 'home']) {
    test(`a dispatch from a ${surface} mount passes surface: ${surface}`, async (t) => {
      const m = await withResult(t, 'implementation', { surface });
      await m.container.click({ action: 'run-step', rung: 'run-step', target: 'cli' });
      await flush();
      assert.equal(m.calls.dispatch.length, 1);
      assert.equal(m.calls.dispatch[0].surface, surface, 'surface matches the mount');
      assert.equal(m.calls.dispatch[0].entryRung, 'run-step', 'entryRung still rides along');
    });
  }
});

describe('LIN-2942 client hooks in PromptSection', () => {
  test('a copy of a template result records copy/copy for the task and surface', async (t) => {
    const m = await withResult(t, 'implementation');
    await m.container.click({ action: 'copy' });
    await flush();
    assert.equal(m.calls.records.length, 1);
    const { url, opts, body } = m.calls.records[0];
    assert.equal(url, '/workspace/ws/api/task-mode');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.keepalive, true);
    // LIN-3833: the copy names which prompt it was (the copy-first view reads it back as "You copied …").
    assert.deepEqual(body, {
      rung: 'copy', ready: true, needs: null, act: 'copy', kind: 'implementation',
      surface: 'swipe', issueId: 'uuid-42', issueIdentifier: 'LIN-42',
    });
    assert.equal(validateTaskModeEvent({ ...body, accountId: 'a', urlKey: 'ws' }), null);
  });

  test('a download of a template result records copy/copy', async (t) => {
    const m = await withResult(t, 'implementation');
    await m.container.click({ action: 'download' });
    await flush();
    assert.equal(m.calls.anchorClicks.length, 1, 'the download clicks its anchor once');
    assert.deepEqual(m.calls.records.map(r => `${r.body.rung}/${r.body.act}`), ['copy/copy']);
  });

  for (const label of ['__autopilot__', '__autopilot_stepper__']) {
    test(`the ${label} press records run-task/press, and its copy records run-task/copy`, async (t) => {
      const m = await withResult(t, label);
      await m.container.click({ action: 'copy' });
      await flush();
      assert.deepEqual(m.calls.records.map(r => [r.body.rung, r.body.ready, r.body.act]), [
        ['run-task', true, 'press'],
        ['run-task', true, 'copy'],
      ]);
    });
  }

  for (const [rung, needs] of [['copy', 'prompt'], ['run-step', 'dispatch'], ['run-step', 'prompt'], ['run-task', 'dispatch']]) {
    test(`a set-up press on ${rung} records ready:false, needs:${needs} and dispatches nothing`, async (t) => {
      const m = await mount(t);
      await m.container.click({ action: 'setup', rung, setupNeeds: needs });
      await flush();
      assert.deepEqual(m.calls.records.map(r => r.body), [{
        rung, ready: false, needs, act: 'press', surface: 'swipe', issueId: 'uuid-42', issueIdentifier: 'LIN-42',
      }]);
      assert.equal(m.calls.dispatch.length, 0);
    });
  }

  test('a run-step dispatch passes entryRung run-step and the client records nothing', async (t) => {
    const m = await withResult(t, 'implementation');
    await m.container.click({ action: 'run-step', rung: 'run-step', target: 'cli' });
    await flush();
    assert.equal(m.calls.dispatch.length, 1);
    assert.equal(m.calls.dispatch[0].entryRung, 'run-step');
    assert.equal(m.calls.records.length, 0);
  });

  test('a dispatch from the disclosure carries the result\'s rung: run-task for an autopilot result', async (t) => {
    const m = await withResult(t, '__autopilot__');
    await m.container.click({ action: 'dispatch', target: 'cli' });
    await flush();
    assert.equal(m.calls.dispatch[0].entryRung, 'run-task');
    assert.deepEqual(m.calls.records.map(r => r.body.act), ['press']);
  });

  test('a refused copy records only the press, never the copy', async (t) => {
    const m = await withResult(t, '__autopilot__', {}, { copyFails: true });
    await m.container.click({ action: 'copy' });
    await m.container.click({ action: 'download' });
    await flush();
    assert.deepEqual(m.calls.records.map(r => `${r.body.rung}/${r.body.act}`), ['run-task/press']);
  });

  test('✦ next step and a template pick are not mode events', async (t) => {
    const m = await withResult(t, 'implementation');
    await m.container.click({ prompt: '__ai__' });
    await flush();
    assert.equal(m.calls.records.length, 0);
  });

  test('a failed record never alters the press', async (t) => {
    const m = await withResult(t, 'implementation', {}, { recordFails: true });
    const btn = await m.container.click({ action: 'copy' });
    await flush();
    assert.equal(m.calls.records.length, 1);
    assert.equal(btn.textContent, 'copied!');
  });

  test('a fetch that throws synchronously never alters the press', async (t) => {
    const m = await withResult(t, 'implementation', {}, { recordThrowsSync: true });
    const btn = await m.container.click({ action: 'copy' });
    await flush();
    assert.equal(btn.textContent, 'copied!');
  });

  test('without a surface option the event carries surface null', async (t) => {
    const m = await mount(t, { surface: undefined });
    await m.container.click({ action: 'setup', rung: 'run-task', setupNeeds: 'dispatch' });
    await flush();
    assert.equal(m.calls.records[0].body.surface, null);
  });
});

// LIN-3246 / LIN-2949 P1b: the ladder's own autopilot run ("run the whole task"
// and "Autopilot · stepped") declares the PR boundary on BOTH the kickoff fetch
// and the dispatch. Every other ladder path (run-this-step, copy) sends nothing.
describe('LIN-3246 stopAt — the ladder declares the PR boundary', () => {
  for (const label of ['__autopilot__', '__autopilot_stepper__']) {
    test(`${label}: the kickoff fetch and the dispatch both pass stopAt:'pr'`, async (t) => {
      const m = await withResult(t, label);
      assert.equal(m.calls.autopilotFetch.length, 1);
      assert.equal(m.calls.autopilotFetch[0].stopAt, 'pr');
      await m.container.click({ action: 'dispatch', target: 'cli' });
      await flush();
      assert.equal(m.calls.dispatch.length, 1);
      assert.equal(m.calls.dispatch[0].stopAt, 'pr');
      assert.equal(m.calls.dispatch[0].entryRung, 'run-task');
    });
  }

  test('run this step (a template result): no stopAt on the fetch or the dispatch', async (t) => {
    const m = await withResult(t, 'implementation');
    assert.equal(m.calls.autopilotFetch.length, 0, 'a template result never hits the autopilot kickoff');
    await m.container.click({ action: 'run-step', rung: 'run-step', target: 'cli' });
    await flush();
    assert.equal(m.calls.dispatch.length, 1);
    assert.equal(m.calls.dispatch[0].entryRung, 'run-step');
    assert.equal(m.calls.dispatch[0].stopAt, undefined);
  });

  test('copy/download never dispatch, so stopAt never reaches the dispatch seam', async (t) => {
    for (const label of ['implementation', '__autopilot__']) {
      const m = await withResult(t, label);
      await m.container.click({ action: 'copy' });
      await m.container.click({ action: 'download' });
      await flush();
      assert.equal(m.calls.dispatch.length, 0, `${label}: copy/download never dispatch`);
    }
  });
});
