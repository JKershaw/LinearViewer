// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The rail workspace menu's add control (LIN-2802, rewritten by LIN-4705).
 *
 * LIN-2802 drew one "+ <displayName>" row per configured provider plus "+ Local workspace". LIN-4705 replaced them with
 * ONE "Add workspace" link to the account page's Add a workspace section (`/account#add-workspace`,
 * lib/components/add-workspace.js): a row per tracker blurred making a new workspace with adding a tracker to this one.
 * So, for every provider-config combination (GitHub and Jira on and off, PAT mode), the menu has exactly one add
 * control, linking there, no `rail-workspace-add-<provider>` row and no local form. The switch list stays.
 *
 * Reuses the env-toggle pattern from tests/unit/lin-1890-jira-entry-surfaces.test.js
 * (the house convention for proving the configured path without mutating the
 * shared Playwright webServer's process-global env).
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { renderRail } from '../../lib/components/frame.js';

const renderWorkspaceOptions = (workspaces, urlKey) => renderRail({ urlKey, workspaces });

const JIRA_ENV_KEYS = ['JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET', 'JIRA_REDIRECT_URI'];
const GITHUB_ENV_KEYS = ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'];
const ENV_KEYS = [...JIRA_ENV_KEYS, ...GITHUB_ENV_KEYS];
let saved;

const configureJira = () => {
  process.env.JIRA_CLIENT_ID = 'client-id-1';
  process.env.JIRA_CLIENT_SECRET = 'secret-1';
  process.env.JIRA_REDIRECT_URI = 'https://harbour.example/auth/jira/oauth/callback';
};
const unconfigureJira = () => { for (const k of JIRA_ENV_KEYS) delete process.env[k]; };

const { privateKey: VALID_GITHUB_PEM } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const VALID_GITHUB_PEM_STR = VALID_GITHUB_PEM.export({ type: 'pkcs1', format: 'pem' });

const configureGithub = () => {
  process.env.GITHUB_CLIENT_ID = 'gh-client-id-1';
  process.env.GITHUB_CLIENT_SECRET = 'gh-secret-1';
  process.env.GITHUB_APP_ID = '123456';
  process.env.GITHUB_APP_PRIVATE_KEY = VALID_GITHUB_PEM_STR;
  process.env.GITHUB_APP_SLUG = 'harbour-test';
};
const unconfigureGithub = () => { for (const k of GITHUB_ENV_KEYS) delete process.env[k]; };

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  unconfigureGithub();
  unconfigureJira();
});
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const WORKSPACES = [{ urlKey: 'acme', name: 'Acme' }, { urlKey: 'beta', name: 'Beta' }];
const PAT_WORKSPACES = [{ urlKey: 'acme', name: 'Acme', isPAT: true }];

const CONFIGS = [
  ['none configured', () => {}],
  ['GitHub configured', configureGithub],
  ['Jira configured', configureJira],
  ['GitHub and Jira configured', () => { configureGithub(); configureJira(); }],
];

/** The add list of the menu: everything inside `<ul … aria-label="Add a workspace">`. */
const addList = (html) => {
  const m = html.match(/<ul class="frame-menu__list" aria-label="Add a workspace">([\s\S]*?)<\/ul>/);
  assert.ok(m, 'the menu has its add list');
  return m[1];
};

describe('LIN-4705 — the rail menu has one Add workspace control, for every config', () => {
  for (const [name, configure] of CONFIGS) {
    for (const [kind, workspaces] of [['OAuth workspaces', WORKSPACES], ['a PAT workspace', PAT_WORKSPACES]]) {
      test(`${name}, ${kind}: exactly one add control, to /account#add-workspace`, () => {
        configure();
        const html = renderWorkspaceOptions(workspaces, 'acme');
        const list = addList(html);
        const controls = list.match(/<(?:a|button|form)\b[^>]*>/g) || [];
        assert.equal(controls.length, 1, `one control, got:\n${controls.join('\n')}`);
        assert.match(list, /^<li><a href="\/account#add-workspace" class="frame-menu__row frame-menu__add" data-testid="rail-workspace-add">Add workspace<\/a><\/li>$/);
        assert.doesNotMatch(html, /rail-workspace-add-[a-z]/, 'no per-tracker row and no local row');
        assert.doesNotMatch(html, /action="\/workspace\/new"/, 'no local form in the rail');
        assert.doesNotMatch(html, /\/auth\/(linear|github|jira)/, 'no tracker sign-in in the rail');
      });
    }
  }

  test('the switch list stays: one row per workspace, the active one marked', () => {
    const html = renderWorkspaceOptions(WORKSPACES, 'acme');
    assert.match(html, /data-testid="rail-workspace-acme" aria-current="true"/);
    assert.match(html, /data-testid="rail-workspace-beta"/);
  });

  test('the add control is not a place: no frame-rail__item class, no data-place (front-end-pages Lesson, LIN-4697)', () => {
    const control = renderWorkspaceOptions(WORKSPACES, 'acme').match(/<a [^>]*data-testid="rail-workspace-add"[^>]*>/)[0];
    assert.doesNotMatch(control, /frame-rail__item|data-place|role="option"/);
  });
});
