// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3962: the decision panel client keeps each blank field's hint in step with its field (public/decision-panel.js).
 * A hint reads only while its field is blank; a chosen value or a typed model hides it, clearing it brings it back.
 *
 * Run with: node --test tests/unit/decision-panel-client-hints.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { decisionPanel, agentLists } from '../../lib/components/decision-panel.js';

const SRC = fs.readFileSync(new URL('../../public/decision-panel.js', import.meta.url), 'utf8');

function panelWith(values) {
  const controls = {};
  const hints = [];
  for (const [name, value] of Object.entries(values)) {
    controls[name] = { value, getAttribute: (a) => (a === 'data-decision-field' ? name : null), setAttribute() {} };
    hints.push({ hidden: false, getAttribute: (a) => (a === 'data-decision-hint' ? name : null) });
  }
  const root = {
    getAttribute: () => null,
    hasAttribute: () => false,
    querySelector: (sel) => {
      const m = /data-decision-field="(\w+)"/.exec(sel);
      return m ? controls[m[1]] || null : null;
    },
    querySelectorAll: (sel) => (sel === '[data-decision-hint]' ? hints : [])
  };
  return { root, controls, hints };
}

function load() {
  const listeners = {};
  const window = {};
  vm.runInNewContext(SRC, { window, Event: class {}, document: { addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); } } });
  return { window, listeners };
}

test('sync hides the hint of a field that has a value and shows the hint of one that is blank', () => {
  const { window } = load();
  const { root, hints } = panelWith({ harness: 'opencode', model: '', effort: '' });
  window.DecisionPanel.sync(root);
  assert.deepEqual(hints.map((h) => h.hidden), [true, false, false]);
});

test('typing a model hides its hint as it is typed, and clearing it brings the hint back', () => {
  const { listeners } = load();
  const { root, controls, hints } = panelWith({ model: '' });
  const target = { ...controls.model, closest: () => root };
  controls.model.value = 'openai/gpt-5.5';
  listeners.input.forEach((fn) => fn({ target: Object.assign(target, { value: controls.model.value }) }));
  assert.equal(hints[0].hidden, true);
  controls.model.value = '';
  listeners.input.forEach((fn) => fn({ target }));
  assert.equal(hints[0].hidden, false);
});

// LIN-4734: the Models auto-switch reads the harness table's data the server writes on the panel root (data-switch-to,
// data-keep-ids, data-fixed-harnesses), never a harness name of its own. The root's attributes below are the real
// server markup's; only the controls are stubs.
function autoSwitchPanel(harnessValue) {
  const html = decisionPanel({
    testid: 'p', autoSwitch: true,
    harness: { value: harnessValue, inForce: harnessValue || 'claude-code', follow: 'Follow' },
    model: { value: '', follow: 'Follow', lists: agentLists([]), suggestions: {} },
    effort: { value: '', follow: 'Follow' }
  });
  const rootTag = /<div class="decision-panel"[^>]*>/.exec(html)[0];
  const attr = (name) => { const m = new RegExp(` ${name}="([^"]*)"`).exec(rootTag); return m ? m[1] : null; };
  const harness = { value: harnessValue, getAttribute: (a) => (a === 'data-decision-field' ? 'harness' : null), dispatchEvent() {} };
  const root = {
    getAttribute: attr,
    hasAttribute: (name) => new RegExp(` ${name}(=|\\s|>)`).test(rootTag),
    querySelector: (sel) => (/data-decision-field="harness"/.test(sel) ? harness : null),
    querySelectorAll: () => []
  };
  const model = { value: '', getAttribute: (a) => (a === 'data-decision-field' ? 'model' : null), closest: () => root };
  return { harness, model };
}

function pick(harnessValue, value) {
  const { listeners } = load();
  const { harness, model } = autoSwitchPanel(harnessValue);
  model.value = value;
  for (const fn of listeners.change) fn({ target: model });
  return harness.value;
}

test('LIN-4734: a Codex row keeps Codex when an OpenRouter-only model is picked (a person chooses Codex)', () => {
  assert.equal(pick('codex', 'openai/gpt-5.5'), 'codex');
});

test('LIN-4734: a blank row and a Claude Code row still move to opencode for an OpenRouter-only model, as before', () => {
  assert.equal(pick('', 'openai/gpt-5.5'), 'opencode');
  assert.equal(pick('claude-code', 'openai/gpt-5.5'), 'opencode');
  assert.equal(pick('claude-code', 'sonnet'), 'claude-code', 'a Claude Code preset keeps the row');
  assert.equal(pick('opencode', 'sonnet'), 'opencode');
  assert.equal(pick('legacy-custom', 'openai/gpt-5.5'), 'opencode', 'a stored harness with no row moves, as before');
});
