// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3098 S4 — the runner setup page, `GET /workspace/:urlKey/runner`
 * (routes/runner-setup.js, lib/render-runner-setup.js).
 *
 * The page is where a workspace owner mints the runner credential from the UI
 * (John's 29 Sep requirement: through "○ set up ›", usable from a phone) and
 * copies the served runner prompt plus the credential in two taps.
 *
 * Pinned here:
 *   - every state renders 200 and never redirects: proxy off, not the owner,
 *     no recorded owner, owner check unavailable, owner with dispatch off,
 *     owner with both on;
 *   - the mint button and `data-account-id` appear in the owner states only;
 *   - the owner state comes from `checkWorkspaceOwner` (NB7), which
 *     canonicalises a merged account, and is never asked when proxy is off;
 *   - the served prompt is on the page (a person without a runner token can
 *     still get it: S3 ledger item 6), escaped;
 *   - the honesty copy, consistent with the S3 prompt;
 *   - no token anywhere in the HTML.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderRunnerSetupPage, RUNNER_SETUP_STATES, RUNNER_WITNESS_RUNBOOK_URL } from '../../lib/render-runner-setup.js';
import { renderDispatchPage } from '../../lib/render-dispatch.js';
import { createRunnerSetupRoutes } from '../../routes/runner-setup.js';
import { buildRunnerKickoff } from '../../lib/prompts/runner-kickoff.js';
import { RUNNER_BOOTSTRAP_TTL_SECONDS, RUNNER_WORKING_TTL_SECONDS } from '../../lib/proxy-scopes.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE = 'https://harbour.example';
const PROMPT = buildRunnerKickoff({ baseUrl: BASE });
const OWNER = 'acct-owner-1';

const render = (state, over = {}) => renderRunnerSetupPage(
  { state, urlKey: 'acme', accountId: OWNER, prompt: PROMPT, baseUrl: BASE, ...over },
  { featureFlags: {} }
);

const has = (html, testid) => html.includes(`data-testid="${testid}"`);

describe('the page\'s states', () => {
  test('the state set', () => {
    assert.deepEqual([...RUNNER_SETUP_STATES].sort(), ['no-owner', 'not-owner', 'owner', 'unavailable']);
  });

  for (const state of RUNNER_SETUP_STATES) {
    test(`${state}: renders, names its state, carries the url key`, () => {
      const html = render(state);
      assert.match(html, new RegExp(`data-state="${state}"`));
      assert.match(html, /data-url-key="acme"/);
      assert.ok(has(html, 'runner-setup-page'));
    });
  }

  for (const state of ['owner']) {
    test(`${state}: the mint button, the copy target and the owner's account id`, () => {
      const html = render(state);
      assert.ok(has(html, 'runner-setup-mint'));
      assert.ok(has(html, 'runner-setup-copy'));
      assert.ok(has(html, 'runner-setup-output'));
      assert.match(html, new RegExp(`data-account-id="${OWNER}"`));
      assert.match(html, new RegExp(`data-base-url="${BASE}"`));
      assert.match(html, /<textarea[^>]*data-testid="runner-setup-output"[^>]*readonly/);
    });
  }

  for (const state of ['not-owner', 'no-owner', 'unavailable']) {
    test(`${state}: a notice, and no mint button or account id`, () => {
      const html = render(state);
      assert.ok(has(html, 'runner-setup-notice'));
      assert.ok(!has(html, 'runner-setup-mint'));
      assert.ok(!has(html, 'runner-setup-copy'));
      assert.doesNotMatch(html, /data-account-id=/);
    });
  }

  test('not-owner: only the owner can set one up', () => {
    assert.match(render('not-owner'), /Only this workspace's owner/);
  });

  test('no-owner and unavailable say what is wrong', () => {
    assert.match(render('no-owner'), /no recorded owner/i);
    assert.match(render('unavailable'), /try again/i);
  });

  test('LIN-3849: no state tells anyone to turn on a Settings switch, and the old states are gone', () => {
    for (const state of RUNNER_SETUP_STATES) {
      const html = render(state);
      assert.ok(!has(html, 'runner-setup-dispatch-note'), state);
      assert.doesNotMatch(html, /Linear API proxy|workspace API access, which is off/, state);
      assert.doesNotMatch(html, /Dispatch queue/, state);
    }
    assert.ok(!RUNNER_SETUP_STATES.includes('proxy-off'));
    assert.ok(!RUNNER_SETUP_STATES.includes('owner-dispatch-off'));
  });

  test('every state shows the served prompt, escaped, in a disclosure', () => {
    for (const state of RUNNER_SETUP_STATES) {
      const html = render(state);
      assert.ok(has(html, 'runner-setup-prompt'), state);
      assert.ok(html.includes('# Harbour runner (Claude Code)'), state);
    }
    const hostile = render('owner', { prompt: '<script>alert(1)</script>' });
    assert.ok(!hostile.includes('<script>alert(1)</script>'));
    assert.ok(hostile.includes('&lt;script&gt;'));
  });

  // LIN-4698: the runner key is listed and revoked under Settings › Taking work, beside Simple Dispatcher's.
  test('links to Settings › Taking work, where the credential is checked and revoked', () => {
    const html = render('owner');
    assert.match(html, /<a href="\/workspace\/acme\/settings\/taking-work" data-testid="runner-setup-revoke-link">/);
    assert.doesNotMatch(html, /settings\/agent-access/);
  });

  test('names itself the Claude Code runner, not Simple Dispatcher, and says where that key is made', () => {
    const html = render('owner');
    assert.match(html, /This is the Claude Code runner, not Simple Dispatcher\./);
    assert.match(html, /data-testid="runner-setup-taking-work-link"/);
  });

  test('the page loads the shared common.js (getRunnerBootstrap) and its own script', () => {
    const html = render('owner');
    assert.match(html, /<script src="\/common\.js"><\/script>/);
    assert.match(html, /<script src="\/runner-setup\.js"><\/script>/);
  });
});

describe('the honesty copy, consistent with the S3 prompt', () => {
  const html = render('owner');
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  test('Claude Code only, Node 18+, macOS or Linux', () => {
    assert.match(text, /Claude Code only/);
    assert.match(text, /opencode has no subagents/i);
    assert.match(text, /Node 18\+/);
    assert.match(text, /macOS or Linux/);
  });
  test('laptop sleep and close, with the orphan truth (LIN-3163: no 30-day claim)', () => {
    assert.match(text, /laptop sleeps/i);
    assert.match(text, /laptop closes/i);
    assert.match(text, /stay taken/);
    assert.doesNotMatch(text, /30 days/i, 'history is lifetime-retained (LIN-3163); no 30-day expiry claim');
    assert.match(text, /project's lifetime/i);
    assert.match(text, /re-dispatch/i);
  });
  test('the credential lifetimes: the bootstrap window and the working life, from source', () => {
    assert.match(text, new RegExp(`${RUNNER_BOOTSTRAP_TTL_SECONDS / 3600}h`));
    assert.match(text, new RegExp(`${RUNNER_WORKING_TTL_SECONDS / 3600}h`));
    assert.match(text, /mint again/i);
  });
  test('the owner-only rule, permanently', () => {
    assert.match(text, /only items the workspace owner enqueued/i);
    assert.doesNotMatch(text, /(before|until|after|once) T3/i);
    assert.match(text, /owner-only rule is permanent/i);
  });
  test('the same-user boundary, stated plainly', () => {
    assert.match(text, /same OS user/i);
    assert.match(text, /subagents included/i);
    assert.match(text, /credential file/i);
    assert.match(text, /live broker/i);
  });
  test('no token-shaped string in any state', () => {
    for (const state of RUNNER_SETUP_STATES) {
      // The kit's sha256 pins and the shell's own base64 image data URIs are
      // not credentials; anything else token-shaped would be.
      const t = render(state).replace(/[0-9a-f]{64}/g, '').replace(/data:[a-z/+]+;base64,[A-Za-z0-9+/=]+/g, '');
      assert.doesNotMatch(t, /[A-Za-z0-9_-]{40,}/, state);
    }
  });
});

describe('the route', () => {
  function app({ features = { proxy: true, dispatch: true }, accountId = OWNER, ownerCheck, stores } = {}) {
    const calls = [];
    const a = express();
    a.use(createRunnerSetupRoutes({
      workspaceFromUrl: (req, res, next) => {
        req.workspace = { id: 'ws-1', urlKey: req.params.urlKey, name: 'Acme Works' };
        // LIN-4759: the session holds the workspace it opened; the frame names it from that list.
        req.session = { features, accountId, workspaces: [req.workspace] };
        next();
      },
      getOpenRouterSource: () => null,
      getDeployInfo: () => ({}),
      ...(stores || {}),
      ...(ownerCheck ? { ownerCheck: async (args) => { calls.push(args); return ownerCheck(args); } } : {})
    }));
    return { app: a, calls };
  }

  async function get(a, path = '/workspace/acme/runner') {
    const server = a.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { redirect: 'manual' });
      return { status: res.status, body: await res.text() };
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  const rows = [
    ['owner', {}, () => ({ status: 'owner' }), 'owner'],
    ['owner with stale proxy / dispatch switches off (LIN-3849: ignored)', { features: { proxy: false, dispatch: false } }, () => ({ status: 'owner' }), 'owner'],
    ['not the owner', {}, () => ({ status: 'not-owner' }), 'not-owner'],
    ['no recorded owner', {}, () => ({ status: 'no-owner' }), 'no-owner'],
    ['the owner check throws', {}, () => { throw new Error('corrupt merge chain'); }, 'unavailable'],
    ['the owner check throws null (LIN-3654)', {}, () => { throw null; }, 'unavailable'],
    ['the owner check throws undefined (LIN-3654)', {}, () => { throw undefined; }, 'unavailable']
  ];
  for (const [name, over, ownerCheck, want] of rows) {
    test(`${name} → 200, ${want}, never a redirect`, async () => {
      const { app: a } = app({ ...over, ownerCheck });
      const r = await get(a);
      assert.equal(r.status, 200);
      assert.match(r.body, new RegExp(`data-state="${want}"`));
    });
  }

  // LIN-4566: the page sits in the frame, whose tab title names the workspace (LIN-4759: from the session's list).
  test('the tab names the page and the workspace (the frame\'s `<Page> · <Workspace>`)', async () => {
    const { app: a } = app({ ownerCheck: () => ({ status: 'owner' }) });
    const r = await get(a);
    assert.match(r.body, /<title>Claude Code runner · Acme Works<\/title>/);
  });

  test('LIN-3648: an unrecognised answer is "unavailable", with one fixed-tail warn and no raw answer in it', async () => {
    const fn = Object.assign(() => {}, { status: 'owner' });
    const throwingGetterFn = Object.defineProperty(() => {}, 'status', { get() { throw new Error('getter'); } });
    const answers = [fn, throwingGetterFn, null, undefined, 5, { status: 'weird' }, { status: 'unavailable' }, {}];
    for (const answer of answers) {
      const warns = [];
      const orig = console.warn;
      console.warn = (...a) => warns.push(a.join(' '));
      let r;
      try { r = await get(app({ ownerCheck: () => answer }).app); } finally { console.warn = orig; }
      assert.match(r.body, /data-state="unavailable"/);
      assert.deepEqual(warns, ['Runner setup: owner check unavailable (urlKey=acme): unrecognised owner answer']);
    }
  });

  test('LIN-3673: a seam throw is "unavailable" with its own warn text (the thrown message, not the unrecognised-answer tail)', async () => {
    const getterThrows = { get status() { throw new Error('getter down'); } };
    const rows = [
      ['rejected Error', () => Promise.reject(new Error('seam down')), 'seam down'],
      ['sync Error', () => { throw new Error('sync down'); }, 'sync down'],
      ['status getter throw', () => getterThrows, 'getter down'],
      ['thrown string', () => Promise.reject('plain string'), 'plain string'],
      ['thrown null (LIN-3654)', () => Promise.reject(null), 'null'],
      ['thrown undefined', () => Promise.reject(undefined), 'undefined']
    ];
    for (const [label, ownerCheck, text] of rows) {
      const warns = [];
      const orig = console.warn;
      console.warn = (...a) => warns.push(a.join(' '));
      let r;
      try { r = await get(app({ ownerCheck }).app); } finally { console.warn = orig; }
      assert.match(r.body, /data-state="unavailable"/, label);
      assert.deepEqual(warns, [`Runner setup: owner check unavailable (urlKey=acme): ${text}`], label);
    }
  });

  test('LIN-3648: a recognised answer does not warn', async () => {
    const warns = [];
    const orig = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      for (const status of ['owner', 'not-owner', 'no-owner']) await get(app({ ownerCheck: () => ({ status }) }).app);
    } finally { console.warn = orig; }
    assert.deepEqual(warns, []);
  });

  test('the owner check is asked with this workspace and the session account', async () => {
    const { app: a, calls } = app({ ownerCheck: () => ({ status: 'owner' }) });
    await get(a);
    assert.deepEqual(calls, [{ workspaceId: 'ws-1', accountId: OWNER }]);
  });

  test('NB7: by default it is checkWorkspaceOwner, so a merged-away account resolves to its survivor', async () => {
    const stores = {
      accountWorkspaceStore: { getWorkspaceOwnerAccountId: async (workspaceId) => (workspaceId === 'ws-1' ? 'acct-survivor' : null) },
      accountStore: { resolveCanonicalAccountId: async (id) => (id === 'acct-merged' ? 'acct-survivor' : id) }
    };
    const merged = await get(app({ accountId: 'acct-merged', stores }).app);
    assert.match(merged.body, /data-state="owner"/);
    const stranger = await get(app({ accountId: 'acct-stranger', stores }).app);
    assert.match(stranger.body, /data-state="not-owner"/);
  });

  test('the prompt on the page is built for this request\'s base URL', async () => {
    const r = await get(app({ ownerCheck: () => ({ status: 'owner' }) }).app);
    assert.match(r.body, /http:\/\/127\.0\.0\.1:\d+\/runner-kit\/runner\.mjs/);
  });

  test('routes/runner-setup.js uses checkWorkspaceOwner, not getWorkspaceOwnerAccountId directly (NB7)', () => {
    const src = readFileSync(join(ROOT, 'routes', 'runner-setup.js'), 'utf8');
    assert.match(src, /import \{[^}]*checkWorkspaceOwner[^}]*\} from '\.\.\/lib\/workspace-owner\.js'/);
    assert.doesNotMatch(src, /getWorkspaceOwnerAccountId/);
  });

  test('server.js mounts the setup page', () => {
    const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
    assert.match(src, /app\.use\(createRunnerSetupRoutes\(\{/);
  });
});

describe('the Dispatch page links to where each way is set up (B2 entry point)', () => {
  // LIN-4698: one pointer to Settings › Taking work, which offers both ways and links here for the runner.
  test('one line in its What takes the work section, and no link straight to the runner page', () => {
    const html = renderDispatchPage({ urlKey: 'acme' });
    const section = html.slice(html.indexOf('>What takes the work<'));
    assert.match(section, /<a href="\/workspace\/acme\/settings\/taking-work" data-testid="dispatch-taking-work-link">Settings › Taking work \u203A<\/a>/);
    assert.doesNotMatch(html, /href="\/workspace\/acme\/runner"/);
  });
});

describe('the witness runbook link (LIN-3098 S5)', () => {
  test('points at the runbook file on GitHub main, and that file exists', () => {
    assert.equal(RUNNER_WITNESS_RUNBOOK_URL, 'https://github.com/JKershaw/LinearViewer/blob/main/docs/runbooks/runner-hosted-witness.md');
    assert.ok(existsSync(join(ROOT, 'docs', 'runbooks', 'runner-hosted-witness.md')));
  });

  for (const state of ['owner']) {
    test(`${state}: the page links to it`, () => {
      const html = render(state);
      assert.match(html, /<a href="https:\/\/github\.com\/JKershaw\/LinearViewer\/blob\/main\/docs\/runbooks\/runner-hosted-witness\.md"[^>]*data-testid="runner-setup-runbook-link"[^>]*>witness runbook<\/a>/);
    });
  }

  test('the runbook carries the post-T3 Autopilot re-witness step (LIN-3098 S6)', () => {
    const runbook = readFileSync(join(ROOT, 'docs', 'runbooks', 'runner-hosted-witness.md'), 'utf8');
    assert.match(runbook, /post-T3/i);
    assert.match(runbook, /Autopilot/);
    assert.match(runbook, /DISPATCH_GRANT_REQUIRED/);
    assert.match(runbook, /re-witness|re-launch|re-dispatch/i);
  });
});
