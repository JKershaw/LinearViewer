// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3420 — structural witness for the app CSP.
 *
 * Every inline executable surface the renderers emit must be accounted for by
 * `APP_CSP`: each inline `<script>` body hashed into `script-src`, and no
 * `on*=` handler attribute anywhere (a CSP without `unsafe-inline` silently
 * disables them).
 *
 * Run with: node --test tests/unit/inline-script-policy.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCovered, inlineScriptBodies } from './helpers/csp-coverage.js';
import { renderPage } from '../../lib/components/page.js';
import { renderGitHubRepoSelectPage } from '../../lib/render-pages.js';
import { renderAllAreas as renderSettingsPage } from '../helpers/render-settings-areas.js';
import { suggestedModels } from '../../lib/openrouter.js';
// LIN-4358: the suggested models, with names and prices read from the catalog.
const SUGGESTED_MODELS = suggestedModels();
import { renderEscalationKpisPage } from '../../lib/render-escalation-kpis.js';
import * as emailAuth from '../../lib/render-email-auth.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function sources(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.js') ? [join(dir, e.name)] : []);
}

describe('rendered inline code is covered by APP_CSP', () => {
  test('page shell: theme script, and embeddedData as JSON block + loader', () => {
    assertCovered('shell', renderPage({ title: 't' }));
    const html = renderPage({ title: 't', embeddedData: { globalVar: '__X__', value: { s: '</script><script>alert(1)' } } });
    assertCovered('embeddedData', html);
    assert.ok(!html.includes('</script><script>alert(1)'), 'payload stays escaped');
    assert.match(html, /<script type="application\/json" data-global="__X__">/);
  });

  test('embeddedData rejects a globalVar that is not a plain identifier', () => {
    assert.throws(() => renderPage({ title: 't', embeddedData: { globalVar: 'x"><script>', value: 1 } }), /invalid embeddedData\.globalVar/);
  });

  test('repo picker above the filter threshold', () => {
    const repos = Array.from({ length: 60 }, (_, i) => ({ fullName: `o/r${i}`, name: `r${i}`, owner: 'o', private: false }));
    const html = renderGitHubRepoSelectPage(repos, { installationId: '1' });
    assert.ok(html.includes('repo-picker-filter'));
    assert.ok(inlineScriptBodies(html).some(b => b.includes('repo-picker-filter')), 'filter script rendered');
    assertCovered('repo picker', html);
  });

  test('GitHub repo picker (LIN-3192): no onsubmit, submit-once form, loads form-behaviours.js', () => {
    const html = renderGitHubRepoSelectPage([{ slug: 'o/r', name: 'r', private: false }], { formAction: '/connect/github/held/bind' });
    assertCovered('repo picker submit-once', html);
    assert.ok(!/onsubmit=/i.test(html), 'no inline onsubmit');
    assert.match(html, /<form[^>]*data-submit-once/);
    assert.ok(html.includes('src="/form-behaviours.js"'));
  });

  test('settings page: no model-pricing script (retired with the forms, LIN-3855); every inline script is covered', () => {
    const html = renderSettingsPage('Acme', {
      urlKey: 'acme', workspaces: [], availableModels: SUGGESTED_MODELS,
    });
    assert.ok(!inlineScriptBodies(html).some(b => b.includes('data-model-price')), 'no pricing script');
    assertCovered('settings', html);
  });

  test('escalation KPIs: no onchange, autosubmit script loaded', () => {
    const kpis = {
      escalationRate: { raisedInWindow: 5, perDay: 0.17, targetPerDay: null, overTarget: null },
      timeToResponse: { count: 3, medianMs: 3600000, maxMs: 7200000 },
      falseEscalation: { dismissed: 1, answered: 2, total: 3, rate: 1 / 3 },
      unansweredAge: { count: 2, staleCount: 1, maxAgeMs: 90000000, staleThresholdMs: 86400000 },
    };
    const html = renderEscalationKpisPage('Acme', { urlKey: 'ws', kpis, windowDays: 30 });
    assertCovered('escalation kpis', html);
    assert.match(html, /<select[^>]*data-autosubmit/);
    assert.ok(html.includes('src="/form-behaviours.js"'));
  });

  test('email-auth forms: no onsubmit, each page loads form-behaviours.js', () => {
    const renders = {
      signin: emailAuth.renderEmailSignInPage({ nonce: 'n' }),
      register: emailAuth.renderEmailRegisterPage({ nonce: 'n' }),
      linkConfirm: emailAuth.renderEmailLinkConfirmPage({ email: 'a@b.co', token: 't', nonce: 'n' }),
      reproof: emailAuth.renderEmailReproofPage({ email: 'a@b.co', nonce: 'n' }),
      confirm: emailAuth.renderEmailConfirmPage({ email: 'a@b.co', token: 't', nonce: 'n' }),
    };
    for (const [name, html] of Object.entries(renders)) {
      assertCovered(name, html);
      assert.match(html, /<form[^>]*data-submit-once/);
      assert.ok(html.includes('src="/form-behaviours.js"'));
    }
  });
});

// LIN-4762: the verbatim archive HTML served by /archive/:n is private material the public tree does not ship; its
// coverage is checked in tests/unit/workshop/inline-script-policy-archive.test.js.

describe('source sweep (no unaccounted inline code)', () => {
  const ALLOWED_INLINE_SCRIPT_FILES = new Map([
    ['lib/components/page.js', 'theme pre-paint + data loader'],
    ['lib/render-pages.js', 'repo-picker filter'],
    ['lib/render-settings.js', 'model-pricing listener'],
    ['lib/render-library.js', 'the Baby emulator (lib/library-baby.js), hash-pinned in LIBRARY_CSP'],
  ]);

  test('inline <script> markup only appears in the allow-listed files', () => {
    for (const file of [...sources('lib'), ...sources('routes'), 'server.js']) {
      const src = readFileSync(join(ROOT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      // Markup only: a regex that parses scripts (`<script\b(…)>`) has regex
      // metacharacters in the tag and is not emitted HTML.
      const inline = /<script(?:\s[^>\\()[\]]*)?>/.test(src.replace(/<script[^>]*\bsrc=[^>]*>/g, '').replace(/<script[^>]*type="application\/json"[^>]*>/g, ''));
      if (inline) assert.ok(ALLOWED_INLINE_SCRIPT_FILES.has(file), `${file} emits an inline <script>: hash it in lib/security-headers.js and allow-list it here`);
    }
  });

  test('no renderer emits an on*= handler attribute', () => {
    for (const file of [...sources('lib'), ...sources('routes')]) {
      const src = readFileSync(join(ROOT, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/<[a-z][^>]*\son(change|click|submit|load|input|error|focus|blur|key\w+|mouse\w+)=/i.test(src), `${file} has an inline event handler`);
    }
  });
});
