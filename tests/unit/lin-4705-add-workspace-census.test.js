// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4705: the census of the doors. One page makes a new workspace; every other place links to it; Settings › Sources
 * only adds a tracker to the workspace you are in.
 *
 * The cause of the confusion was that no surface owned the meaning of "add": the rail, the account page,
 * workspace-not-found and Sources each drew their own verbs from the provider registry, and Sources' Linear row and
 * GitHub "as a new workspace" link made new workspaces from the page for adding to this one. So:
 *
 *   1. Render each signed-in surface under every provider-config combination (GitHub and Jira on and off, and a PAT
 *      workspace). The starts of a new workspace (`/auth/linear`, `/auth/github`, `/auth/jira/oauth?mode=new`, a form
 *      posting to `/workspace/new`) appear only inside the account page's Add a workspace part. Sources posts only to
 *      its own `/settings/providers/add`. The rail and workspace-not-found link to `/account#add-workspace`. A fourth
 *      surface drawing its own add fails here.
 *   2. Scan the source: `entryCta` is read for adding only in lib/components/add-workspace.js. The other readers are
 *      signed-out sign-in (not adding a workspace), each named with why; a provider's `makes` line is read nowhere else.
 *      Repeatable by hand: `grep -rnE "entryCta|newWorkspaceVerb|/auth/(linear|github|jira)" lib routes public`.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4705-add-workspace-census.test.js
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderRail } from '../../lib/components/frame.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { renderWorkspaceNotFoundPage } from '../../lib/render-pages.js';
import { renderSettingsPage } from '../../lib/render-settings.js';
import { ADD_WORKSPACE_HREF } from '../../lib/components/add-workspace.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

const JIRA_ENV_KEYS = ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI'];
const GITHUB_ENV_KEYS = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'];
const ENV_KEYS = [...JIRA_ENV_KEYS, ...GITHUB_ENV_KEYS];
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' });

const configureGithub = () => Object.assign(process.env, {
  GITHUB_CLIENT_ID: 'gh-client', GITHUB_CLIENT_SECRET: 'gh-secret', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM, GITHUB_APP_SLUG: 'app',
});
const configureJira = () => Object.assign(process.env, {
  JIRA_CLIENT_ID: 'jid', JIRA_CLIENT_SECRET: 'jsecret', JIRA_REDIRECT_URI: 'https://harbour.example/auth/jira/oauth/callback',
});

let saved;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const CONFIGS = [
  ['none', () => {}],
  ['GitHub', configureGithub],
  ['Jira', configureJira],
  ['GitHub and Jira', () => { configureGithub(); configureJira(); }],
];
const SESSIONS = [
  ['OAuth workspaces', [{ id: 'w1', urlKey: 'acme', name: 'Acme' }, { id: 'w2', urlKey: 'beta', name: 'Beta' }]],
  ['a PAT workspace', [{ id: 'w1', urlKey: 'acme', name: 'Acme', isPAT: true }]],
];

/** Every start of a new workspace in `html`, as `[kind, match]`. */
function newWorkspaceStarts(html) {
  const starts = [];
  for (const m of html.matchAll(/(?:href|action)="(\/auth\/(?:linear|github|jira)[^"]*)"/g)) starts.push(['tracker sign-in', m[1]]);
  for (const m of html.matchAll(/<form\b[^>]*\baction="\/workspace\/new"/g)) starts.push(['blank form', m[0]]);
  return starts;
}

/** The account page with its Add a workspace part cut out: from the `#add-workspace` section to the Session section. */
function accountPageOutsideAddPart(html) {
  const start = html.indexOf('id="add-workspace"');
  assert.ok(start > 0, 'the account page has its Add a workspace section');
  const sectionStart = html.lastIndexOf('<section', start);
  const end = html.indexOf('data-testid="account-home-logout"', sectionStart);
  const sessionStart = end > 0 ? html.lastIndexOf('<section', end) : html.indexOf('</main>', sectionStart);
  return { outside: html.slice(0, sectionStart) + html.slice(sessionStart), inside: html.slice(sectionStart, sessionStart) };
}

const surfaces = (workspaces) => ({
  rail: () => renderRail({ urlKey: 'acme', workspaces }),
  'workspace-not-found': () => renderWorkspaceNotFoundPage('missing', workspaces),
  'Settings › Sources': () => renderSettingsPage('Acme', { area: 'sources', urlKey: 'acme', workspaces, githubEnabled: Boolean(process.env.GITHUB_APP_ID), jiraOAuthEnabled: Boolean(process.env.JIRA_CLIENT_ID) }),
});

describe('LIN-4705 census: a new workspace starts only on the account page\'s Add a workspace', () => {
  for (const [config, configure] of CONFIGS) {
    for (const [session, workspaces] of SESSIONS) {
      test(`${config} configured, ${session}: no other surface starts a new workspace`, () => {
        configure();
        for (const [name, render] of Object.entries(surfaces(workspaces))) {
          assert.deepEqual(newWorkspaceStarts(render()), [], `${name} draws its own start of a new workspace`);
        }
      });

      test(`${config} configured, ${session}: the rail and workspace-not-found link to Add a workspace`, () => {
        configure();
        const all = surfaces(workspaces);
        assert.match(all.rail(), new RegExp(`href="${ADD_WORKSPACE_HREF}"[^>]*data-testid="rail-workspace-add"`));
        assert.match(all['workspace-not-found'](), new RegExp(`href="${ADD_WORKSPACE_HREF}"[^>]*data-testid="workspace-not-found-add"`));
      });

      test(`${config} configured, ${session}: Sources posts only to this workspace's add`, () => {
        configure();
        const html = surfaces(workspaces)['Settings › Sources']();
        const section = html.match(/data-testid="settings-section-providers-add"[\s\S]*?<\/section>/)[0];
        const posts = [...section.matchAll(/<form\b[^>]*\baction="([^"]*)"/g)].map(m => m[1]);
        assert.ok(posts.every(a => a === '/workspace/acme/settings/providers/add'), `Sources posts elsewhere: ${posts.join(', ')}`);
        assert.match(section, new RegExp(`href="${ADD_WORKSPACE_HREF}"`), 'Sources points to Add a workspace for the other act');
      });

      test(`${config} configured, ${session}: the account page draws every start inside its Add a workspace part`, () => {
        configure();
        const html = renderAccountHomePage({ emails: ['a@x.io'], workspaces, activeWorkspaceId: 'w1' });
        const { outside, inside } = accountPageOutsideAddPart(html);
        assert.deepEqual(newWorkspaceStarts(outside), [], 'a start outside the Add a workspace part');
        const starts = newWorkspaceStarts(inside);
        assert.ok(starts.some(([kind]) => kind === 'blank form'), 'the blank workspace form is there');
        const trackers = starts.filter(([kind]) => kind === 'tracker sign-in').map(([, href]) => href.split('?')[0]);
        const expected = [
          ...(workspaces.some(w => w.isPAT) ? [] : ['/auth/linear']),
          ...(process.env.GITHUB_APP_ID ? ['/auth/github'] : []),
          ...(process.env.JIRA_CLIENT_ID ? ['/auth/jira/oauth'] : []),
        ];
        assert.deepEqual(trackers, expected);
      });
    }
  }

  test('workspace-not-found with no workspaces is unchanged: anyone can see it, so it keeps the blank form and no link', () => {
    const html = renderWorkspaceNotFoundPage('missing', []);
    assert.equal(newWorkspaceStarts(html).filter(([kind]) => kind === 'blank form').length, 1);
    assert.doesNotMatch(html, /workspace-not-found-add/);
  });

  test('each choice on Add a workspace says in one line what it makes', () => {
    configureGithub();
    configureJira();
    const html = renderAccountHomePage({ emails: ['a@x.io'] });
    for (const name of ['linear', 'github', 'jira']) {
      const row = html.match(new RegExp(`data-testid="account-home-add-${name}">([^<]+)<span class="settings-row-note">([^<]+)</span>`));
      assert.ok(row, `${name} has a choice with its line`);
      assert.match(row[2], /^A new workspace/, `${name}'s line says it makes a new workspace`);
    }
    assert.match(html, /If you already have a Jira workspace, this opens that one instead\./);
    assert.match(html, /A Linear organization is always a workspace of its own\./);
    assert.match(html, /data-testid="add-workspace-tracker-line">To add a tracker to a workspace you already have/);
  });
});

// ---------------------------------------------------------------------------
// Source scan
// ---------------------------------------------------------------------------

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs, out);
    else if (abs.endsWith('.js')) out.push(abs);
  }
  return out;
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;
const SOURCES = [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'routes')), ...walk(join(ROOT, 'public')), join(ROOT, 'server.js')]
  .map(abs => ({ file: relative(ROOT, abs), text: readFileSync(abs, 'utf8') }));

const ADDING_READER = 'lib/components/add-workspace.js';

// Files that read a provider's `entryCta.href` for something other than adding a workspace, each with why.
const SIGN_IN_READERS = {
  'lib/components/landing-hero.js': 'the signed-out sign-in doors (landing, previews\' band, agent guide)',
  'lib/render-pages.js': 'the signed-out login page\'s sign-in buttons',
  'routes/email-auth.js': 'the re-proof "Sign in again" target for a stale account conflict',
};

/** Code lines (not comments) that read `entryCta` for its href or makes. `isConfigured()` alone is a server-config gate. */
function entryCtaReads(files) {
  const reads = [];
  for (const { file, text } of files) {
    if (file.startsWith('lib/providers/')) continue; // the declarations
    text.split('\n').forEach((line, i) => {
      if (COMMENT_LINE.test(line) || !line.includes('entryCta')) return;
      const stripped = line.replace(/entryCta\??\.isConfigured\(\)/g, '');
      if (!stripped.includes('entryCta')) return;
      reads.push({ file, line: i + 1, text: line.trim(), makes: /entryCta\??\.makes/.test(line) });
    });
  }
  return reads;
}

function strayReads(files) {
  return entryCtaReads(files).filter(r => r.file !== ADDING_READER && (r.makes || !SIGN_IN_READERS[r.file]));
}

describe('LIN-4705 census: one reader of entryCta for adding', () => {
  test('entryCta is read for adding only in lib/components/add-workspace.js; the rest are named sign-in readers', () => {
    assert.deepEqual(strayReads(SOURCES), []);
    assert.ok(entryCtaReads(SOURCES).some(r => r.file === ADDING_READER && r.makes), 'the component reads the makes line');
  });

  test('the retired newWorkspaceVerb and the rail\'s per-tracker list are gone from code', () => {
    for (const { file, text } of SOURCES) {
      const code = text.split('\n').filter(l => !COMMENT_LINE.test(l)).join('\n');
      assert.doesNotMatch(code, /newWorkspaceVerb|workspaceAddProviders|accountHomeSourceCtas/, file);
    }
  });

  test('the tripwire: a fourth surface reading entryCta for adding is reported', () => {
    const planted = [
      { file: 'lib/render-new-surface.js', text: "const rows = getAllProviders().map(p => `<a href=\"${p.entryCta.href}\">+ ${p.name}</a>`);" },
      { file: 'lib/render-pages.js', text: 'const line = getProvider("jira").entryCta.makes;' },
      { file: 'lib/components/navbar.js', text: "const ok = getProvider('github')?.entryCta?.isConfigured();" },
    ];
    assert.deepEqual(strayReads(planted).map(r => r.file), ['lib/render-new-surface.js', 'lib/render-pages.js']);
  });
});
