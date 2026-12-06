// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLandingPage } from '../../lib/render-landing.js';
import { renderLandingAgentPrompt } from '../../lib/prompts/agent-onboarding.js';
import { escapeHtml } from '../../lib/utils/html.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
// LIN-4762: a docs root holding an archive edition and the papers (tests/fixtures/library-docs), so the Archive and
// Library cards render whatever the tree ships; the real archive and papers are workshop-only.
const SHELVES_ROOT = join(__dirname, '../fixtures/library-docs');

// LIN-980 built the landing; LIN-4649 trimmed it to the harbour.cat brand hero
// with its sign-in buttons, three short steps, the agent hand-off block and links
// to the Archive, the Library and Lighthouse. These lock that composition, that
// nothing of the old showcase is left, and that the page loads no run control.

test('renders a complete is-landing document on the shared shell', () => {
  const html = renderLandingPage({ deployInfo: {}, githubEnabled: true });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<body class="is-landing"/);
  assert.match(html, /<\/html>$/);
  // Shared design system + bespoke stylesheet, in order.
  assert.ok(html.indexOf('/style.css') < html.indexOf('/landing.css'), 'style.css precedes landing.css');
});

test('leads with the Harbour brand hero (the settled top area)', () => {
  const html = renderLandingPage({ githubEnabled: true });
  assert.match(html, /data-testid="landing-hero"/);
  assert.match(html, /class="landing-wordmark"/);
  // The hero precedes the page body.
  assert.ok(html.indexOf('landing-hero') < html.indexOf('landing-main'));
});

test('drops the shared top bar on the homepage — the hero is the sole sign-in path', () => {
  // LIN-1508: the homepage no longer renders the shared landing top bar
  // (projects / local workspace / sign in / GitHub). It was pure duplication of
  // the hero's CTAs. The landing bar renders nothing at all now. LIN-4564: the
  // swipe/swim/ship previews carry their sign-in path in the public frame's band
  // (renderPreviewSignIn), not in a bar.
  const html = renderLandingPage({ githubEnabled: true });
  assert.ok(!html.includes('class="nav-bar"'), 'no landing top bar on the homepage');
  assert.ok(!html.includes('nav-action login'), 'no top-bar sign-in action on the homepage');
  // The hero still carries a directly-reachable Linear sign-in CTA.
  assert.match(html, /data-testid="landing-cta-linear"/);
  assert.match(html, /action="\/auth\/linear"/);
});

// LIN-4487: the Harbour OS band is replaced by a Lighthouse band. These pin the
// new band's identity and link, and that nothing on the public `/` still names
// Harbour OS or points at os.harbour.cat.
test('the Lighthouse band replaces Harbour OS on the public landing (LIN-4487)', () => {
  const html = renderLandingPage({});
  assert.ok(!html.includes('Harbour OS'), 'no Harbour OS wording on /');
  assert.ok(!html.includes('os.harbour.cat'), 'no os.harbour.cat link on /');
  assert.ok(!html.includes('landing-os'), 'no landing-os test id on /');
  assert.ok(!html.includes('lx-os'), 'no lx-os class on /');
});

test('does NOT render the fake project-tree structure', () => {
  const html = renderLandingPage({});
  assert.ok(!html.includes('project-header'), 'no tree project headers');
  assert.ok(!html.includes('data-default-collapsed'), 'no tree collapse chrome');
  // The old marketing-copy section titles are gone from the home page.
  assert.ok(!html.includes('What Harbour Is'));
});

test('gates the GitHub hero CTA on githubEnabled', () => {
  assert.match(renderLandingPage({ githubEnabled: true }), /landing-cta-github/);
  assert.ok(!renderLandingPage({ githubEnabled: false }).includes('landing-cta-github'));
});

test('shows the localhost setup notice only when requested', () => {
  assert.match(renderLandingPage({ setupNotice: 'setup' }), /Getting started/);
  assert.ok(!renderLandingPage({}).includes('Getting started'));
});

test('the plain definition is on the landing, under the tagline', () => {
  const html = renderLandingPage({});
  assert.match(html, /data-testid="landing-plain"/);
});

test('the landing states no template count, so none can drift (LIN-3980)', () => {
  const html = renderLandingPage({});
  assert.doesNotMatch(html, /\b17 deterministic\b/);
  assert.doesNotMatch(html, /\bdeterministic templates\b/);
});

test('the page copy drops the insider words (LIN-3980 outcome 3)', () => {
  const html = renderLandingPage({});
  const copy = html.replace(/<[^>]+>/g, ' ');
  for (const word of ['frontier', 'cohort', 'HEAD', 'grounded', 're-grounded', 'control plane', 'cockpit', 'first foreign backend', 'read-only V1', 'the original backend']) {
    assert.ok(!copy.includes(word), `no insider word: ${word}`);
  }
});

// LIN-3980 outcome 5: the Archive link resolves to a real edition (LIN-4762: an edition in the docs root it renders over).
test('the Archive link target exists', () => {
  const html = renderLandingPage({ docsRoot: SHELVES_ROOT });
  const archive = html.match(/href="\/archive\/(\d+)" data-testid="landing-archive-link"/);
  assert.ok(archive, 'archive link present');
  assert.ok(existsSync(join(SHELVES_ROOT, 'archive', `${archive[1]}.html`)), `archive/${archive[1]}.html exists in the docs root`);
});

// LIN-4762 (plan-c5bab815 decision 2): a card whose content lives in the docs root is drawn only when the root holds
// it. A public tree has no archive and no papers, so it draws Lighthouse alone and no card leads to a 404.
test('the Archive and Library cards appear only when the docs root holds the archive edition and the papers', () => {
  const ids = (html) => [...html.matchAll(/data-testid="(landing-\w+-link)"/g)].map((m) => m[1]);
  assert.deepEqual(ids(renderLandingPage({ docsRoot: SHELVES_ROOT })), ['landing-archive-link', 'landing-library-link', 'landing-lighthouse-link']);
  const empty = mkdtempSync(join(tmpdir(), 'landing-no-shelves-'));
  try {
    const html = renderLandingPage({ docsRoot: empty });
    assert.deepEqual(ids(html), ['landing-lighthouse-link']);
    const start = html.indexOf('aria-labelledby="lx-elsewhere-h"');
    assert.ok(start !== -1, 'the section stays, with Lighthouse');
    const section = html.slice(start, html.indexOf('</section>', start));
    assert.doesNotMatch(section, /href="\/archive\/|href="\/library"/, 'no card to an archive or a Library with nothing on it');
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

// LIN-3980 outcome 8: a shared link previews as the landing, not as a bare title.
test('the landing carries a description and social-preview metadata with an absolute origin', () => {
  const html = renderLandingPage({ origin: 'https://harbour.cat' });
  assert.match(html, /<meta name="description" content="Harbour reads your backlog/);
  assert.match(html, /<link rel="canonical" href="https:\/\/harbour\.cat\/">/);
  assert.match(html, /<meta property="og:title" content="Harbour — keep human intent in command of AI execution">/);
  assert.match(html, /<meta property="og:description" content="Harbour reads your backlog/);
  assert.match(html, /<meta property="og:image" content="https:\/\/harbour\.cat\/logo\/og-image\.png">/);
  assert.match(html, /<meta property="og:url" content="https:\/\/harbour\.cat\/">/);
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
});

test('without an origin (the logout render) the page keeps its description and drops the absolute tags', () => {
  const html = renderLandingPage({});
  assert.match(html, /<meta name="description" content="Harbour reads your backlog/);
  assert.match(html, /<meta property="og:title"/);
  assert.doesNotMatch(html, /og:image|og:url|rel="canonical"/);
});

test('the shared-image file the tags point at is committed at 1200×630', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const path = join(__dirname, '../../public/logo/og-image.png');
  assert.ok(existsSync(path), 'public/logo/og-image.png exists');
  const png = readFileSync(path);
  assert.equal(png.readUInt32BE(16), 1200, 'width');
  assert.equal(png.readUInt32BE(20), 630, 'height');
});

// ---- LIN-4649: the trimmed page --------------------------------------------

const AGENT_ORIGIN = 'https://harbour.cat';
const RENDERS = [
  ['the request render', { agentOrigin: AGENT_ORIGIN, origin: AGENT_ORIGIN }],
  ['the logout render', {}],
];

function scriptSrcs(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
}

/** The text a visitor reads: the body without tags, scripts or styles. */
function visibleText(html) {
  const body = html.slice(html.indexOf('<body'));
  return body.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

for (const [name, opts] of RENDERS) {
  test(`${name} loads only common.js and landing-copy.js: no app.js, so no run control (LIN-4649)`, () => {
    const srcs = scriptSrcs(renderLandingPage(opts));
    assert.deepEqual(srcs, ['/common.js', '/landing-copy.js']);
    assert.ok(!srcs.some((s) => /app\.js|prompt-section\.js/.test(s)), 'no run-control script');
  });
}

// Every landing-* test id is one the trimmed page means to have, so a section of
// the old showcase (or a new one nobody asked for) fails here.
const ALLOWED_TESTIDS = [
  /^landing-hero$/,
  /^landing-plain$/,
  /^landing-cta-(linear|github|jira|email)$/,
  /^landing-agent-prompt(-text)?$/,
  /^landing-steps$/,
  /^landing-(archive|library|lighthouse)-link$/,
];
for (const cfg of [{}, { githubEnabled: true, jiraEnabled: true, emailEnabled: true, agentOrigin: AGENT_ORIGIN }]) {
  test(`every landing-* test id is on the allow-list, configured as ${JSON.stringify(cfg)} (LIN-4649)`, () => {
    const ids = [...renderLandingPage(cfg).matchAll(/data-testid="(landing-[^"]+)"/g)].map((m) => m[1]);
    assert.ok(ids.length > 0);
    for (const id of ids) assert.ok(ALLOWED_TESTIDS.some((re) => re.test(id)), `unexpected test id: ${id}`);
  });
}

test('the page is the hero, the steps, the agent block, then the three links, in that order (LIN-4649)', () => {
  const html = renderLandingPage({ agentOrigin: AGENT_ORIGIN, docsRoot: SHELVES_ROOT });
  const at = (needle) => {
    const i = html.indexOf(needle);
    assert.ok(i !== -1, `has ${needle}`);
    return i;
  };
  const order = [
    at('data-testid="landing-hero"'),
    at('data-testid="landing-steps"'),
    at('data-testid="landing-agent-prompt"'),
    at('data-testid="landing-archive-link"'),
    at('data-testid="landing-library-link"'),
    at('data-testid="landing-lighthouse-link"'),
    at('data-testid="frame-footer"'),
  ];
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('links the Archive, the Library and Lighthouse with the shared button (LIN-4649)', () => {
  const html = renderLandingPage({ docsRoot: SHELVES_ROOT });
  assert.match(html, /<a class="btn[^"]*" href="\/archive\/2" data-testid="landing-archive-link"><span class="btn__label">Visit the Archive/);
  assert.match(html, /<a class="btn[^"]*" href="\/library" data-testid="landing-library-link"><span class="btn__label">Visit the Library/);
  assert.match(html, /<a class="btn[^"]*" href="https:\/\/lighthouse\.harbour\.cat" data-testid="landing-lighthouse-link"><span class="btn__label">Visit Lighthouse/);
  // The Library is a link, not the START_HERE document list it used to carry.
  assert.doesNotMatch(html, /href="\/library\/[^"]+"/);
});

test('the short instructions are three steps from sign-in to the coding agent (LIN-4649)', () => {
  const html = renderLandingPage({});
  const start = html.indexOf('data-testid="landing-steps"');
  const section = html.slice(start, html.indexOf('</section>', start));
  const steps = [...section.matchAll(/<li class="lx-howto__step">([^<]+)<\/li>/g)].map((m) => m[1]);
  assert.equal(steps.length, 3);
  assert.match(steps[0], /sign in/i);
  assert.match(steps[1], /open it/i);
  assert.match(steps[2], /prompt[\s\S]*coding agent/i);
  // The hero's buttons say which trackers this deployment offers; the steps name none.
  assert.doesNotMatch(section, /Linear|GitHub|Jira/);
});

test('nothing of the sales-led showcase is left: no price, OpenRouter, free tier or fake data (LIN-4649)', () => {
  for (const cfg of [{}, { githubEnabled: true, jiraEnabled: true, emailEnabled: true, agentOrigin: AGENT_ORIGIN }]) {
    const html = renderLandingPage(cfg);
    const text = visibleText(html);
    assert.ok(!text.includes('$'), 'no price');
    assert.doesNotMatch(text, /OpenRouter/);
    assert.doesNotMatch(text, /free tier/i);
    assert.doesNotMatch(html, /role="img"/, 'no illustrative glimpse');
    assert.doesNotMatch(html, /HAR-\d+/, 'no fake task ids');
    assert.doesNotMatch(html, /status-pill/, 'no fake run-status pills');
  }
});

test('the agent block is kept, with the prompt for this deployment, and only when the origin is known (LIN-4085)', () => {
  const html = renderLandingPage({ agentOrigin: AGENT_ORIGIN });
  assert.ok(html.includes(escapeHtml(renderLandingAgentPrompt({ baseUrl: AGENT_ORIGIN }))));
  assert.doesNotMatch(renderLandingPage({}), /data-testid="landing-agent-prompt"/);
});

