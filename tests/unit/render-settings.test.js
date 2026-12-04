/**
 * Unit tests for render-settings.js — AI usage KPI block (LIN-418)
 *
 * Run with: node --test tests/unit/render-settings.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { renderAllAreas as renderSettingsPage } from '../helpers/render-settings-areas.js';
import { suggestedModels } from '../../lib/openrouter.js';
// LIN-4358: the suggested models, with names and prices read from the catalog.
const SUGGESTED_MODELS = suggestedModels();
import { PROMPT_TEMPLATES } from '../../lib/prompt-template-defs.js';
import { getProvider } from '../../lib/providers/registry.js';
// Side-effect import: registers the real Jira provider (LIN-1885), so the
// displayName test below exercises the actual server.js:2173 derivation
// (`getProvider(b.provider)?.ui?.displayName || b.provider`) against a real
// singleton, not a hand-typed stand-in.
import '../../lib/providers/jira/index.js';
import { callsSurfaceOf } from '../../lib/cost-read-calls.js';

const BASE = { urlKey: 'acme', workspaces: [], currentModel: 'openai/gpt-5.4-mini', availableModels: [] };

describe('renderSettingsPage — AI usage section', () => {
  test('always renders the AI usage section header', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="settings-section-ai-usage"/);
    assert.match(html, /AI calls/);
  });

  test('shows an empty state when no calls are recorded', () => {
    const html = renderSettingsPage('Acme', { ...BASE, llmStats: { totalCalls: 0 } });
    assert.match(html, /none recorded yet/);
  });

  test('renders totals, formatted cost, tokens, and per-feature breakdown', () => {
    // The surface is built by the one calls read (LIN-4179), so the test cannot drift from its shape.
    const at = new Date('2026-06-15T20:00:00.000Z');
    const llmStats = callsSurfaceOf([
      { feature: 'recommend', model: 'm', cost: 0.02, totalTokens: 4000, timestamp: at },
      { feature: 'recommend', model: 'm', cost: 0.01, totalTokens: 4000, timestamp: at },
      { feature: 'brief', model: 'm', cost: 0.005, totalTokens: 4345, timestamp: at },
    ]);
    const html = renderSettingsPage('Acme', { ...BASE, llmStats });
    assert.match(html, /\$0\.0350/);          // small total → 4 decimals
    assert.match(html, /12,345/);             // tokens with thousands separator
    assert.match(html, />By feature · recommend</);
    assert.match(html, /2 calls · \$0\.0300/);
    assert.match(html, />By feature · brief</);
    assert.match(html, /1 call · \$0\.0050/); // singular "call"
    assert.match(html, />Last call</);
  });

  test('formats totals over $1 with 2 decimals', () => {
    const llmStats = callsSurfaceOf([{ feature: 'recap', model: 'm', cost: 2.5, totalTokens: 0, timestamp: new Date('2026-06-15T20:00:00.000Z') }]);
    const html = renderSettingsPage('Acme', { ...BASE, llmStats });
    assert.match(html, /\$2\.50/);
  });

  test('a partly priced workspace names its unpriced calls, and never reads the sum as a complete total (LIN-4179)', () => {
    const at = new Date('2026-06-15T20:00:00.000Z');
    const llmStats = callsSurfaceOf([
      { feature: 'scan', model: 'm', cost: 0.03, timestamp: at },
      { feature: 'scan', model: 'm', cost: null, timestamp: at },
      { feature: 'review', model: 'm', cost: null, timestamp: at },
    ]);
    const html = renderSettingsPage('Acme', { ...BASE, llmStats });
    assert.match(html, /\$0\.0300, 2 not priced/);
    assert.match(html, /2 calls · \$0\.0300, 1 not priced/);
    assert.match(html, /1 call · not priced/);
  });

  test('does not throw when llmStats is omitted', () => {
    assert.doesNotThrow(() => renderSettingsPage('Acme', BASE));
  });

  test('renders latency rows and the SSE/keepalive caveat when latencyByFeatureModel is populated', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      llmStats: {
        totalCalls: 3,
        totalCost: 0.035,
        totalTokens: 12345,
        byFeature: [{ feature: 'recommend', calls: 3, cost: 0.035 }],
        latencyByFeatureModel: [
          { feature: 'recommend', model: 'openai/gpt-5.4-mini', count: 2, p50Ms: 1200, p90Ms: 1800, maxMs: 2000 },
          { feature: 'brief', model: 'anthropic/claude-opus-5', count: 1, p50Ms: 500, p90Ms: 500, maxMs: 500 }
        ]
      }
    });
    assert.match(html, />recommend · openai\/gpt-5\.4-mini</);
    assert.match(html, /2 calls · p50 1200ms · p90 1800ms · max 2000ms/);
    assert.match(html, />brief · anthropic\/claude-opus-5</);
    assert.match(html, /1 call · p50 500ms · p90 500ms · max 500ms/); // singular "call"
    assert.match(html, /end-to-end response time/);
    assert.match(html, /not time-to-first-token/);
    assert.match(html, /SSE lanes/);
  });

  test('renders no latency node or caveat when latencyByFeatureModel is absent or empty', () => {
    const base = {
      totalCalls: 1,
      totalCost: 0.01,
      totalTokens: 100,
      byFeature: [{ feature: 'recommend', calls: 1, cost: 0.01 }]
    };
    const htmlAbsent = renderSettingsPage('Acme', { ...BASE, llmStats: base });
    assert.doesNotMatch(htmlAbsent, /data-testid="settings-health-latency"|not time-to-first-token/);
    assert.doesNotMatch(htmlAbsent, /end-to-end response time/);

    const htmlEmpty = renderSettingsPage('Acme', { ...BASE, llmStats: { ...base, latencyByFeatureModel: [] } });
    assert.doesNotMatch(htmlEmpty, /not time-to-first-token/);
    assert.doesNotMatch(htmlEmpty, /end-to-end response time/);
  });
});

describe('renderSettingsPage — provider context disclosure (LIN-2357)', () => {
  const BASIS = 'recommend-path traces only; deterministic prompt generations (prompt template downloads, kind-override recommend, feedback triage) are not traced';

  test('renders an empty state when providerContextSummary is omitted', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, />Provider context</);
    assert.match(html, /no prompt traces recorded yet/);
  });

  test('renders an empty state for the empty-constant shape (traces: 0)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerContextSummary: { traces: 0, untracedContext: 0, divergent: 0, benign: 0, newestUntracedContextAt: null, expectedDisplayName: null, basis: BASIS }
    });
    assert.match(html, /no prompt traces recorded yet/);
    assert.match(html, new RegExp(BASIS.slice(0, 30)));
  });

  test('a divergent-count render surfaces the divergent number distinctly from benign', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerContextSummary: {
        traces: 10, untracedContext: 3, divergent: 2, benign: 1,
        newestUntracedContextAt: '2026-08-20T12:00:00.000Z',
        expectedDisplayName: 'GitHub Issues', basis: BASIS
      }
    });
    assert.match(html, /3 of 10 traces missing/);
    assert.match(html, /2 divergent/);
    assert.match(html, /1 benign/);
    assert.match(html, />Most recent untraced</);
    assert.doesNotMatch(html, /2026-08-20T12:00:00/, 'a raw UTC stamp is not shown (LIN-3890)');
  });

  test('a benign-only (Linear) render does not read as an alarm: zero divergent, still states the count', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerContextSummary: {
        traces: 5, untracedContext: 5, divergent: 0, benign: 5,
        newestUntracedContextAt: '2026-08-20T12:00:00.000Z',
        expectedDisplayName: 'Linear', basis: BASIS
      }
    });
    assert.match(html, /5 of 5 traces missing/);
    assert.match(html, /0 divergent/);
    assert.match(html, /5 benign/);
  });

  test('newestUntracedContextAt renders only when untracedContext > 0', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerContextSummary: {
        traces: 4, untracedContext: 0, divergent: 0, benign: 0,
        newestUntracedContextAt: null, expectedDisplayName: 'Linear', basis: BASIS
      }
    });
    assert.match(html, /0 of 4 traces missing/);
    assert.doesNotMatch(html, />Most recent untraced</);
  });

  test('does not throw when providerContextSummary is omitted', () => {
    assert.doesNotThrow(() => renderSettingsPage('Acme', BASE));
  });
});

describe('renderSettingsPage — Providers section (LIN-634)', () => {
  test('always renders the Providers section header', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="settings-section-providers"/);
    // LIN-3846: sources are labelled as yours (they follow the account, not everyone).
    assert.match(html, /Yours/);
    assert.match(html, /They follow your account/);
  });

  test('renders a row per binding with displayName, scope, masked token and remove/refresh forms', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'linear', scope: 'org-123', displayName: 'Linear', token: 'lin_api_secret9999', active: true },
      ],
    });
    assert.match(html, /data-testid="settings-provider-binding"/);
    assert.match(html, /data-provider="linear"/);
    assert.match(html, /data-scope="org-123"/);
    assert.match(html, /<span class="settings-row-label">Linear</);
    // Masked token: only last 4 chars shown, secret hidden.
    assert.match(html, /••••9999/);
    assert.doesNotMatch(html, /lin_api_secret9999/);
    // Action forms present.
    assert.match(html, /settings-provider-remove/);
    assert.match(html, /settings-provider-refresh/);
    // Active marker.
    assert.match(html, /data-testid="settings-provider-active"/);
  });

  test('marks only the active binding', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'linear', scope: 'org-1', displayName: 'Linear', token: 'aaaabbbb', active: true },
        { provider: 'github', scope: 'owner/repo', displayName: 'GitHub', token: 'ccccdddd', active: false },
      ],
    });
    const activeCount = (html.match(/data-testid="settings-provider-active"/g) || []).length;
    assert.strictEqual(activeCount, 1);
  });

  test('offers a "make active" switch on inactive bindings only (LIN-717)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'linear', scope: 'org-1', displayName: 'Linear', token: 'aaaabbbb', active: true },
        { provider: 'github', scope: 'owner/repo', displayName: 'GitHub', token: 'ccccdddd', active: false },
      ],
    });
    // Exactly one activate button — on the inactive (GitHub) row, not the active one.
    const activateCount = (html.match(/settings-provider-activate/g) || []).length;
    assert.strictEqual(activateCount, 1);
    assert.match(html, /\/settings\/providers\/switch/);
    // The active binding carries the ● marker, the inactive one the switch.
    const ghRow = html.slice(html.indexOf('data-provider="github"'));
    // The row opens in place (LIN-3890), so the switch sits inside the github row's body.
    assert.match(ghRow.slice(0, ghRow.indexOf('</details>')), /settings-provider-activate/);
  });

  test('no "make active" switch when the only binding is already active (LIN-717)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'linear', scope: 'org-1', displayName: 'Linear', token: 'aaaabbbb', active: true },
      ],
    });
    assert.doesNotMatch(html, /settings-provider-activate/);
  });

  test('renders local token as a partition-key label, not a masked secret', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'local', scope: 'notes-abcd', displayName: 'Local', token: 'notes-abcd', active: true },
      ],
    });
    assert.match(html, /\(partition key\)/);
    assert.doesNotMatch(html, /••••abcd/);
  });

  test('offers a working add affordance for GitHub (unblocked, LIN-541)', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="settings-provider-add-github"/);
    assert.doesNotMatch(html, /blocked on LIN-541/);
  });

  test('offers a working add affordance for GitHub Projects (unblocked, LIN-560)', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="settings-provider-add-github-projects"/);
    assert.match(html, /GitHub Projects/);
    assert.doesNotMatch(html, /blocked on LIN-560/);
  });

  test('offers a working add affordance for Jira (unblocked, LIN-1885)', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="settings-provider-add-jira"/);
    assert.match(html, /<span class="settings-row-label">Jira</);
  });

  // LIN-1885 research: server.js:2173 resolves a bound row's displayName via
  // `getProvider(b.provider)?.ui?.displayName || b.provider` — a DIFFERENT
  // source than KNOWN_ADD_PROVIDERS' static displayName above. Without the
  // JiraProvider.ui override (LIN-1885 beat 1), that expression falls back to
  // the bare `b.provider` string and a bound Jira workspace renders lowercase
  // `jira:` instead of `Jira:`. This exercises the REAL registered provider,
  // not a hand-typed displayName, so it would catch the override being
  // removed or the fallback silently kicking in again.
  test('a bound Jira binding row renders "Jira", not lowercase "jira" (the displayName trap)', () => {
    const jiraDisplayName = getProvider('jira')?.ui?.displayName || 'jira';
    assert.equal(jiraDisplayName, 'Jira', 'sanity: the real provider must actually override ui.displayName');

    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'jira', scope: 'https://acme.atlassian.net', displayName: jiraDisplayName, token: 'fake_jira_api_token1234', active: true },
      ],
    });
    assert.match(html, /<span class="settings-row-label">Jira</);
    assert.doesNotMatch(html, /settings-row-label">jira</, 'must never render the lowercase machine name as the visible label');
  });

  test('GitHub add affordances default to enabled when githubEnabled is omitted (LIN-761)', () => {
    // Backward-compatible default: omitting the flag keeps the live add buttons,
    // so existing callers/output are unchanged.
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /settings-provider-add-btn/);
    assert.doesNotMatch(html, /GitHub is not configured on this server/);
  });

  test('lists no GitHub add row when githubEnabled is false, and says nothing about it (LIN-761, LIN-3890 outcome 1)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: false });
    // Sources lists only what this server can add (LIN-3890): an unconfigured GitHub row is absent,
    // not a blocked row. Linear is NOT gated by the GitHub config flag (LIN-1351), so it stays listed.
    assert.doesNotMatch(html, /data-testid="settings-provider-add-github"/);
    assert.doesNotMatch(html, /data-testid="settings-provider-add-github-projects"/);
    assert.doesNotMatch(html, /GitHub is not configured on this server/);
    assert.match(html, /data-testid="settings-provider-add-linear"/);
    assert.match(html, /settings-provider-add-btn/);
    assert.doesNotMatch(html, /blocked on LIN-541/);
  });

  test('keeps the GitHub add affordances live when githubEnabled is true (LIN-761)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    assert.match(html, /data-testid="settings-provider-add-github"/);
    assert.match(html, /settings-provider-add-btn/);
    assert.doesNotMatch(html, /GitHub is not configured on this server/);
  });

  test('renders a LIVE Linear add-source affordance with honest copy (LIN-1351)', () => {
    const html = renderSettingsPage('Acme', BASE);
    // Linear add-source is live: the row renders a real "add" form (POSTing to the
    // providers/add action → /auth/linear?mode=add-source), NOT the LIN-544 stopgap.
    assert.match(html, /data-testid="settings-provider-add-linear"/);
    assert.match(html, /settings-provider-add-btn/);
    assert.doesNotMatch(html, /blocked on LIN-544/);
    // Honest copy: "+ Linear" connects another organization as its own workspace,
    // not a source onto THIS workspace (unlike GitHub).
    assert.match(html, /connects another Linear organization as its own workspace/);
    assert.match(html, /data-testid="settings-provider-add-hint-linear"/);
  });

  // LIN-2803: every unblocked provider that declares an addProvider row gets
  // an honest hint — a SWEEP over the class, not a per-provider pin alone, so
  // a future provider that forgets to declare (or default) one fails this.
  test('every unblocked add-source row renders a non-empty add-hint (LIN-2803 sweep)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    for (const name of ['linear', 'github', 'github-projects', 'jira']) {
      const re = new RegExp(`data-testid="settings-provider-add-hint-${name}">([^<]+)<`);
      const match = html.match(re);
      assert.ok(match, `expected a non-empty add-hint for ${name}`);
      assert.ok(match[1].trim().length > 0, `expected non-empty hint text for ${name}`);
    }
  });

  test('GitHub/GitHub Projects/Jira default to the shared bind-onto-this-workspace hint (LIN-2803)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    const defaultHintCount = (html.match(/adds a source onto this workspace/g) || []).length;
    // github, github-projects, jira — three rows sharing the one default; Linear
    // keeps its own override text and must not pick up the default too.
    assert.strictEqual(defaultHintCount, 3);
    assert.match(html, /data-testid="settings-provider-add-hint-github">adds a source onto this workspace</);
    assert.match(html, /data-testid="settings-provider-add-hint-github-projects">adds a source onto this workspace</);
    assert.match(html, /data-testid="settings-provider-add-hint-jira">adds a source onto this workspace</);
  });

  test('a blocked GitHub row still renders no hint at all (early return, unaffected by the new default)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: false });
    // configBlocked rows return before addHintHtml is computed — no hint span,
    // default or otherwise, ever reaches a blocked row.
    assert.doesNotMatch(html, /data-testid="settings-provider-add-hint-github"/);
  });

  test('the GitHub row offers the "as a new workspace" verb as a plain link, gated honest (LIN-2803)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    assert.match(html, /data-testid="settings-provider-new-workspace-github"/);
    // LIN-3125 Phase 3 (F1): the explicit "as a new workspace" verb carries the opt-in held-entry marker. LIN-4682:
    // the start is POST only, so the verb is a one-button form posting to that URL, drawn as the same quiet link.
    const formMatch = html.match(/<form method="post" action="\/auth\/github\?heldConnection=1" class="post-only-form"><button type="submit" class="post-only-button settings-link" data-testid="settings-provider-new-workspace-github">as a new workspace<\/button><\/form>/);
    assert.ok(formMatch, 'expected the new-workspace verb form to carry the held-entry marker (LIN-3125 F1)');
  });

  test('Jira and Linear never render a new-workspace verb (LIN-2803 — Jira withheld pending LIN-2819, Linear already creates one)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    assert.doesNotMatch(html, /settings-provider-new-workspace-jira/);
    assert.doesNotMatch(html, /settings-provider-new-workspace-linear/);
  });

  test('github-projects (no entryCta) never renders a new-workspace verb', () => {
    const html = renderSettingsPage('Acme', { ...BASE, githubEnabled: true });
    assert.doesNotMatch(html, /settings-provider-new-workspace-github-projects/);
  });

  test('shows an empty state when there are no bindings', () => {
    const html = renderSettingsPage('Acme', { ...BASE, providerBindings: [] });
    assert.match(html, /settings-provider-empty/);
    assert.match(html, /none yet/);
  });

  test('renders a provider notice when supplied (and escapes it)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerNotice: { type: 'fail', text: 'linear credentials failed validation.' },
    });
    assert.match(html, /data-testid="settings-provider-notice"/);
    assert.match(html, /provider-notice-fail/);
    assert.match(html, /linear credentials failed validation\./);
  });

  // LIN-2803: the post-bind notice's "make active" affordance reuses the
  // EXACT switchAction POST form every per-binding row already renders — a
  // second, distinct testid so both can coexist without ambiguity when the
  // just-added binding is also the page's one inactive row.
  test('a notice with `activate` renders the reused switch form (LIN-2803)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerNotice: {
        type: 'ok',
        text: 'github credentials are valid.',
        activate: { provider: 'github', scope: 'octo/repo' },
      },
    });
    assert.match(html, /data-testid="settings-provider-notice-activate"/);
    const noticeBlock = html.slice(html.indexOf('data-testid="settings-provider-notice"'));
    const formEnd = noticeBlock.indexOf('</form>');
    const form = noticeBlock.slice(0, formEnd);
    assert.match(form, /action="\/workspace\/acme\/settings\/providers\/switch" method="POST"/);
    assert.match(form, /<input type="hidden" name="provider" value="github">/);
    assert.match(form, /<input type="hidden" name="scope" value="octo\/repo">/);
  });

  test('a notice with no `activate` renders no activate form at all (LIN-2803 — e.g. a Linear-sourced flash)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerNotice: { type: 'ok', text: 'linear credentials are valid.' },
    });
    assert.match(html, /data-testid="settings-provider-notice"/);
    assert.doesNotMatch(html, /settings-provider-notice-activate/);
  });

  test('provider action forms are not feature-toggle forms (no XHR interception)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      providerBindings: [
        { provider: 'linear', scope: 'org-1', displayName: 'Linear', token: 'aaaabbbb', active: true },
      ],
    });
    // Provider forms carry the dedicated `provider-form` class, never the
    // `feature-form` hook app.js delegates XHR toggles through.
    assert.match(html, /class="settings-form settings-row-form"/);
    // The provider binding row must not expose the data-feature toggle hook.
    const bindingRow = html.slice(html.indexOf('settings-provider-binding'));
    const rowEnd = bindingRow.indexOf('</div>\n          </div>');
    assert.doesNotMatch(bindingRow.slice(0, rowEnd > 0 ? rowEnd : 600), /data-feature=/);
  });
});

describe('renderSettingsPage — Dispatch presets section (LIN-1391 S7)', () => {
  test('shows an empty state when there are no saved presets', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /data-testid="dispatch-presets-empty"/);
    assert.match(html, />No saved presets yet</);
  });

  test('renders one row per saved preset, populated from its name/config', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [
        { id: 'p1', name: 'Claude preset', config: { model: 'anthropic/claude-opus-4.8', harness: 'claude-code' } },
        { id: 'p2', name: 'OpenCode preset', config: { harness: 'opencode' } }
      ]
    });
    assert.doesNotMatch(html, /data-testid="dispatch-presets-empty"/);

    const p1Start = html.indexOf('data-testid="dispatch-preset-item-p1"');
    const p1 = html.slice(p1Start, p1Start + 3000);
    assert.match(p1, /class="dispatch-preset-name-input"[^>]*value="Claude preset"/);
    // A curated OpenCode id on a claude-code row isn't in that row's preset-only
    // option set, so it degrades onto the escape hatch (HARD RULE 2/3).
    assert.match(p1, /name="preset__p1__Model"[^>]*>[\s\S]*?<option value="__other__" selected>/);
    assert.match(p1, /class="dispatch-model-input-other"[^>]*value="anthropic\/claude-opus-4\.8"/);
    assert.match(p1, /<option value="claude-code" selected>/);
    assert.match(p1, /data-preset-id="p1"/);

    const p2Start = html.indexOf('data-testid="dispatch-preset-item-p2"');
    const p2 = html.slice(p2Start, p2Start + 3000);
    assert.match(p2, /class="dispatch-preset-name-input"[^>]*value="OpenCode preset"/);
    assert.match(p2, /name="preset__p2__Model"[^>]*>\s*<option value="" selected>/);
    assert.match(p2, /<option value="opencode" selected>/);
  });

  // LIN-2616 (L4/L5) — a preset's stored top-level `effort` must render on
  // its config row, or the value the client posted and the store accepted
  // is invisible on reload.
  test('renders a preset\'s stored top-level effort (LIN-2616)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'Effort preset', config: { model: 'm1', effort: 'high' } }]
    });
    const rowStart = html.indexOf('data-testid="dispatch-preset-item-p1"');
    const row = html.slice(rowStart, rowStart + 8000);
    assert.match(row, /name="preset__p1__Effort"[^>]*value="high"/);
  });

  test('a preset with no stored effort renders the top-level effort input blank (LIN-2616)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'No effort', config: { model: 'm1' } }]
    });
    const rowStart = html.indexOf('data-testid="dispatch-preset-item-p1"');
    const row = html.slice(rowStart, rowStart + 8000);
    assert.match(row, /name="preset__p1__Effort"[^>]*value=""/);
  });

  test('a preset with a blank harness does NOT pre-select claude-code — blank must stay meaningfully blank', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'Blank harness preset', config: { model: 'anthropic/claude-opus-4.8' } }]
    });
    const rowStart = html.indexOf('data-testid="dispatch-preset-item-p1"');
    const row = html.slice(rowStart, rowStart + 8000);
    assert.doesNotMatch(row, /<option value="claude-code" selected>/);
    assert.doesNotMatch(row, /<option value="opencode" selected>/);
    assert.match(row, /<option value=""[^>]* selected>/);
  });

  test('the "new preset" row never pre-selects claude-code either (LIN-1111 hazard applies here too)', () => {
    const html = renderSettingsPage('Acme', BASE);
    const rowStart = html.indexOf('data-testid="dispatch-preset-new-row"');
    assert.ok(rowStart > -1, 'expected a new-preset config row');
    const row = html.slice(rowStart, rowStart + 8000);
    assert.doesNotMatch(row, /<option value="claude-code" selected>/);
    assert.match(row, /<option value=""[^>]* selected>/);
  });

  // RE-EXPRESS (LIN-2719): no shared page-level datalist any more — the
  // preset row builds its own harness-scoped option set the same way a
  // dispatch-defaults row does.
  test('each preset config row builds its own harness-aware model option set (LIN-1282)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'Claude preset', config: { harness: 'claude-code' } }]
    });
    const rowStart = html.indexOf('data-testid="dispatch-preset-item-p1"');
    const row = html.slice(rowStart, rowStart + 8000);
    const selectStart = row.indexOf('name="preset__p1__Model"');
    const selectEnd = row.indexOf('</select>', selectStart);
    const select = row.slice(selectStart, selectEnd);
    assert.match(select, /<option value="opus">/);
    assert.doesNotMatch(select, /<option value="openai\/gpt-5\.4-mini">/);
  });

  test('loads /settings.js so the preset CRUD handlers are wired', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.match(html, /<script src="\/settings\.js">/);
  });

  test('does not throw when dispatchPresets is omitted', () => {
    assert.doesNotThrow(() => renderSettingsPage('Acme', BASE));
  });
});

describe('renderSettingsPage — areas and their groups (LIN-3846, replaces the LIN-1399 User/Workspace split)', () => {
  // Where a control lives is per area now: a page per area, grouped in the sidebar as the
  // workspace and "You". The sidebar is on every page.
  const page = (area, extra = {}) => renderSettingsPage('Acme', { ...BASE, area, ...extra });

  test('the sidebar lists every area in two groups on every page (the workspace group is titled with its name, LIN-3890)', () => {
    const html = page('account');
    assert.match(html, />Acme</);
    assert.match(html, />You</);
    for (const id of ['sources', 'models', 'running', 'agent-access', 'health', 'change-log', 'features', 'account']) {
      assert.match(html, new RegExp(`data-testid="settings-nav-${id}"`), `nav row for ${id}`);
    }
  });

  test('the OpenRouter connection control is on Account (account-owned, LIN-1331)', () => {
    assert.match(page('account', { openRouterSource: 'oauth' }), /disconnect/);
    assert.doesNotMatch(page('sources', { openRouterSource: 'oauth' }), /action="\/auth\/openrouter\/disconnect"/);
  });

  test('the roadmap switch is on Features', () => {
    assert.match(page('features'), /data-testid="settings-toggle-roadmap"/);
  });

  test('the proxy model-routing writes setting is on Agent access, off by default, and asks why (LIN-3854, LIN-3846)', () => {
    const off = page('agent-access');
    assert.match(off, /data-testid="settings-toggle-modelRoutingProxyWrites"/);
    assert.match(off, /Agents can change models/);
    assert.match(off, /name="feature" value="modelRoutingProxyWrites"/);
    assert.match(off, /name="enabled" value="true"/);
    assert.match(off, /name="reason"/);
    assert.match(off, /data-testid="settings-modelRoutingProxyWrites-state"[^>]*>[\s\S]*?Off/);
    const on = page('agent-access', { workspaceFeatures: { modelRoutingProxyWrites: true } });
    assert.match(on, /name="enabled" value="false"/);
    assert.match(on, /data-testid="settings-modelRoutingProxyWrites-state"[^>]*>[\s\S]*?On/);
    for (const other of ['sources', 'models', 'running', 'features', 'account']) assert.doesNotMatch(page(other), /settings-toggle-modelRoutingProxyWrites/);
  });

  // RETIRE (LIN-2719 S2, F4): this guard protected a forward id reference —
  // the two page-level `<datalist>`s were emitted inside the Dispatch-defaults
  // section and referenced by `list="…"` (by id) from preset rows rendered
  // later, and HTML resolves `list=` by document id, so source order mattered.
  // Under the select-per-row rewrite each row builds its own inline option
  // set from `dispatchModelOptionSetFor` — there is no shared datalist, no id
  // reference, and therefore no ordering dependency; a test that would pass
  // for either order is not a guard. The coverage that matters is elsewhere:
  // both sections' group membership and presence are already asserted below
  // ("every settings section lands in its correct group") and in the
  // Dispatch presets describe block ("always renders the section header as a
  // sibling of Dispatch defaults, not nested inside it").

  test('does not invent a Theme control on the settings page', () => {
    const html = renderSettingsPage('Acme', BASE);
    assert.doesNotMatch(html, /data-testid="settings-(section|toggle)-theme"/i);
  });
});

describe('renderSettingsPage — OpenRouter unattended-use consent (LIN-2412)', () => {
  test('oauth + no consent: shows the not-enabled status and an enable form posting to /auth/openrouter/consent, plus the blast-radius notice', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'oauth', openRouterConsentedAt: null });
    assert.match(html, /data-testid="settings-openrouter-consent-status"[^>]*>○ off/);
    assert.match(html, /action="\/auth\/openrouter\/consent" method="POST"/);
    assert.match(html, /data-testid="settings-openrouter-consent-grant"/);
    assert.match(html, /data-testid="settings-openrouter-consent-notice"/);
    assert.match(html, /unattended work in every workspace/);
  });

  test('oauth + granted consent: shows the enabled status, no grant form, connection status locator stays single-match', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'oauth', openRouterConsentedAt: '2026-08-01T00:00:00.000Z' });
    assert.match(html, /data-testid="settings-openrouter-consent-status"[^>]*>● on/);
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-grant"/);
    // openrouter-auth.spec.js locates the connection status by its test id alone — the consent
    // badge must never also carry that test id.
    const connectedMatches = html.match(/data-testid="settings-openrouter-status">● connected</g) || [];
    assert.equal(connectedMatches.length, 1, 'exactly one OpenRouter status reads connected — the connection status, not the consent badge');
  });

  test('LIN-3846: granted consent can be turned off without disconnecting, and says what reads it', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'oauth', openRouterConsentedAt: '2026-10-01T00:00:00.000Z' });
    assert.match(html, /action="\/auth\/openrouter\/consent\/clear" method="POST"/);
    assert.match(html, /data-testid="settings-openrouter-consent-clear"/);
    assert.match(html, /15-minute observer pass/);
    // the connection stays: disconnect is a separate form
    assert.match(html, /action="\/auth\/openrouter\/disconnect"/);
  });

  test('LIN-3846: not-yet-granted consent offers the grant, not the clear', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'oauth' });
    assert.doesNotMatch(html, /consent\/clear/);
  });

  test('LIN-3846: the free tier says the limit is on new runs, resets at midnight UTC, and prompts are not limited (one line, LIN-3890 outcome 5)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'free' });
    assert.match(html, /limit on new runs/);
    assert.match(html, /reset at midnight UTC/);
    assert.match(html, /Prompts are not limited/);
  });

  test('not connected: connect link is present alongside the blast-radius notice (no consent grant form — there is no key yet)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: null });
    assert.match(html, /data-testid="settings-openrouter-connect"/);
    assert.match(html, /data-testid="settings-openrouter-consent-notice"/);
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-grant"/);
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-status"/);
  });

  test('free tier: connect-for-unlimited link is present alongside the blast-radius notice', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'free' });
    assert.match(html, /connect for unlimited/);
    assert.match(html, /data-testid="settings-openrouter-consent-notice"/);
  });

  test('free tier: the usage slot is the runs-per-day allowance, not a daily prompt quota (LIN-3239)', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'free' });
    // The attribute path is kept (app.js fills it); only the content changed.
    assert.match(html, /data-free-tier-status/);
    assert.match(html, /data-free-tier-usage/);
    assert.match(html, />Runs</, 'the slot is labelled as the run allowance');
    assert.doesNotMatch(html, /daily prompt|prompts remaining/, 'no daily prompt quota wording');
  });

  test('env source: no consent affordance and no blast-radius notice — there is no per-account durable key to consent for', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'env' });
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-status"/);
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-grant"/);
    assert.doesNotMatch(html, /data-testid="settings-openrouter-consent-notice"/);
  });

  test('defaults to off when openRouterConsentedAt is omitted entirely (a caller that forgets to thread it fails closed, never silently "on")', () => {
    const html = renderSettingsPage('Acme', { ...BASE, openRouterSource: 'oauth' });
    assert.match(html, /○ off/);
  });
});

describe('renderSettingsPage — Dispatch preset per-kind (byKind) overrides (LIN-1400)', () => {
  test('the top-level config row is wrapped in a scoping marker distinct from per-kind rows', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'Blend', config: { model: 'top-model' } }]
    });
    assert.match(html, /<div class="dispatch-preset-toplevel-config">[\s\S]{0,700}name="preset__p1__Model"/);
  });

  test('a preset with no byKind renders a collapsed (closed) per-kind block', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{ id: 'p1', name: 'No blend', config: { model: 'top-model' } }]
    });
    assert.match(html, /<details class="dispatch-preset-kind-overrides" data-testid="dispatch-preset-row-p1-kind-overrides">/);
  });

  test('a preset with a byKind entry renders per-kind rows pre-filled and auto-opens the <details>', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{
        id: 'p1',
        name: 'Blend',
        config: { model: 'top-model', byKind: { review: { model: 'opus-model', harness: 'claude-code' } } }
      }]
    });
    assert.match(html, /<details class="dispatch-preset-kind-overrides" open data-testid="dispatch-preset-row-p1-kind-overrides">/);
    // 'opus-model' isn't one of the four claude-code presets, so it degrades
    // onto the escape hatch (HARD RULE 2/3) rather than being silently dropped.
    assert.match(html, /name="preset__p1__kind__review__Model"[^>]*>[\s\S]*?<option value="__other__" selected>/);
    assert.match(html, /name="preset__p1__kind__review__Model"[\s\S]{0,600}class="dispatch-model-input-other"[^>]*value="opus-model"/);
    assert.match(html, /name="preset__p1__kind__review__HarnessSelect"[\s\S]{0,200}<option value="claude-code" selected>/);
  });

  test('per-kind field names are namespaced distinctly from the top-level row', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{
        id: 'p1',
        name: 'Blend',
        config: { model: 'top-model', byKind: { plan: { model: 'plan-model' } } }
      }]
    });
    // Top-level field name has no __kind__ segment; the per-kind row does.
    assert.match(html, /name="preset__p1__Model"/);
    assert.match(html, /name="preset__p1__kind__plan__Model"/);
  });

  test('the "new preset" create block also renders a (collapsed, empty) per-kind editor', () => {
    const html = renderSettingsPage('Acme', BASE);
    const rowStart = html.indexOf('data-testid="dispatch-preset-new-row"');
    assert.ok(rowStart > -1);
    assert.match(html, /name="newDispatchPreset__kind__review__Model"/);
    assert.match(html, /<details class="dispatch-preset-kind-overrides" data-testid="dispatch-preset-new-row-kind-overrides">/);
  });

  // LIN-2616 (L5) — per-kind preset rows get an effort input too, following
  // the same replace-vs-preserve (LIN-1400) byKind shape.
  test('a preset byKind entry populates the per-kind effort input (LIN-2616)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{
        id: 'p1',
        name: 'Blend',
        config: { model: 'top-model', byKind: { review: { effort: 'max' } } }
      }]
    });
    assert.match(html, /name="preset__p1__kind__review__Effort"[^>]*value="max"/);
  });

  // LIN-2616 — the widened hasKindOverride gate on the preset side: an
  // effort-only byKind entry (no model/harness) must still auto-open the
  // per-kind <details>, mirroring the workspace-wide-section widening above.
  test('auto-opens the per-kind <details> when the only byKind override is an effort (LIN-2616)', () => {
    const html = renderSettingsPage('Acme', {
      ...BASE,
      dispatchPresets: [{
        id: 'p1',
        name: 'Effort blend',
        config: { byKind: { review: { effort: 'low' } } }
      }]
    });
    assert.match(html, /<details class="dispatch-preset-kind-overrides" open data-testid="dispatch-preset-row-p1-kind-overrides">/);
  });
});
