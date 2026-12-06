// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Proxy page names every form control (WCAG 4.1.2; Design & Interface Review, 8 Nov 2026). The Agent Prompt scope
 * select is named by its wrapping <label>. Settled as LIN-4457's leftover retirement.
 *
 * LIN-4699 retired the page's Tokens form (a key is made by hand in one place, Settings › Agent access › New key, whose
 * inputs keep their names: tests/unit/settings-keys.test.js), so the page now links there and draws no second form.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/proxy-page-accessible-names.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderProxyPage } from '../../lib/render-proxy.js';

describe('Proxy page form controls have accessible names', () => {
  const html = renderProxyPage('Acme', { urlKey: 'acme', workspaces: [], featureFlags: { proxy: true } });

  test('the Tokens form is gone; the page links to the one place a key is made by hand', () => {
    assert.doesNotMatch(html, /proxy-create-token-form/);
    assert.match(html, /<a href="\/workspace\/acme\/settings\/agent-access" data-testid="proxy-newkey-link">Settings › Agent access › New key/);
  });

  test('the Agent Prompt scope select is named by its wrapping label', () => {
    const label = (html.match(/<label[^>]*class="proxy-scope-toggle"[^>]*>[\s\S]*?<\/label>/) || [])[0] || '';
    assert.ok(label, 'the Agent Prompt scope label is on the page');
    assert.match(label, /<select[^>]*id="proxy-scope-select"/);
  });

  test('every input and select on the page is named (a wrapping label or an aria-label)', () => {
    const main = html.slice(html.indexOf('<main'));
    const controls = main.match(/<(?:input|select)\b[^>]*>/g) || [];
    for (const control of controls) {
      const at = main.indexOf(control);
      const before = main.slice(0, at);
      const wrapped = before.lastIndexOf('<label') > before.lastIndexOf('</label>');
      assert.ok(wrapped || /aria-label="[^"]+"/.test(control), `unnamed control: ${control}`);
    }
  });
});
