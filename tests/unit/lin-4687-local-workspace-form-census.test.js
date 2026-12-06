// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (for LIN-4677): the places census for the local-workspace form.
 *
 * Four places render a form that POSTs to the create route: the login page, workspace-not-found (with no workspaces),
 * account home (its Add a workspace section) and the signed-out previews' band (Swipe, Swim, Ship). The signed-in rail
 * drew a fifth until LIN-4705, which replaced it with one "Add workspace" link to account home (pinned by
 * tests/unit/lin-2802-workspace-add-rows.test.js and tests/unit/lin-4705-add-workspace-census.test.js). The route refuses a POST without a valid
 * form nonce (lib/form-nonce.js), so every one of them must render from the one spec
 * (lib/components/local-workspace-form.js), which mints a fresh nonce per render.
 *
 * Two halves:
 *   1. Render each place; exactly one such form, carrying a nonce the route's verifier accepts, minted at render time.
 *   2. Scan lib/, public/ and server.js for the route's literal path. Every hit is in the spec module, or on a comment
 *      line of a named file, or the one named non-form use (the signed-out gate's row). So a hand-written fifth form
 *      fails here. Repeatable by hand: `grep -rn "workspace/new" lib public server.js`. routes/ is out of scope on
 *      purpose: it holds the route itself and the test seams (routes/test.js), and posts nothing.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-local-workspace-form-census.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyFormNonce, WORKSPACE_NEW_NONCE_PURPOSE } from '../../lib/form-nonce.js';
import { renderLoginPage, renderWorkspaceNotFoundPage } from '../../lib/render-pages.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { renderSwimPage } from '../../lib/render-swim.js';
import { renderSwipePage } from '../../lib/render-swipe.js';
import { renderShipPage } from '../../lib/render-ship.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const ROUTE = '/workspace/new';
const SPEC_MODULE = 'lib/components/local-workspace-form.js';

// Files allowed to name the route in a comment only, each with why it names it.
const COMMENT_ALLOWLIST = {
  'lib/account-session.js': 'names the route as an example of a session that signs in',
  'lib/abandoned-local-accounts.js': 'the sweep of the accounts this route makes (LIN-4686)',
  'lib/form-nonce.js': 'names the form its purpose constant is for',
  'lib/providers/local/index.js': 'says Local onboards through this route, not addProvider',
  'lib/providers/interface.js': 'says Local onboards through this route, not addProvider',
};
// The one non-form use: the signed-out gate's row for the route.
const ROW_ALLOWLIST = {
  'lib/public-routes.js': /path: '\/workspace\/new'/,
};

const EMPTY = { projectTrees: [], inProgressTrees: [], recentActivityTrees: [] };
const WS = { id: 'ws-1', urlKey: 'acme-1234abcd', name: 'Acme' };

const PLACES = {
  'login page': () => renderLoginPage(),
  'workspace-not-found': () => renderWorkspaceNotFoundPage('missing-key', []),
  'account home': () => renderAccountHomePage({ emails: ['someone@example.com'] }),
  'preview band (Swim)': () => renderSwimPage(EMPTY, { isLanding: true }),
  'preview band (Swipe)': () => renderSwipePage(EMPTY, { isLanding: true }),
  'preview band (Ship)': () => renderShipPage(EMPTY, { isLanding: true }),
  'account home, with a workspace': () => renderAccountHomePage({ emails: ['someone@example.com'], workspaces: [WS], activeWorkspaceId: WS.id }),
};

/** Every form posting to the route in `html`, with its nonce field's value (or null). */
function createForms(html) {
  const forms = [...html.matchAll(/<form\b[^>]*\baction="\/workspace\/new"[^>]*>([\s\S]*?)<\/form>/g)];
  return forms.map((m) => {
    const nonce = /<input type="hidden" name="nonce" value="([^"]*)">/.exec(m[1]);
    return { html: m[0], nonce: nonce ? nonce[1] : null };
  });
}

describe('every place renders the one form, carrying a valid nonce', () => {
  for (const [place, render] of Object.entries(PLACES)) {
    test(`${place}: one create form, and its nonce passes the route's verifier`, () => {
      const forms = createForms(render());
      assert.strictEqual(forms.length, 1, `${place} renders exactly one create form`);
      assert.ok(forms[0].nonce, `${place}: the form carries a nonce field`);
      const verdict = verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, forms[0].nonce, { now: Date.now() });
      assert.strictEqual(verdict.ok, true, `${place}: nonce refused (${verdict.reason})`);
    });

    test(`${place}: the nonce is minted at render time, not once per process`, (t) => {
      let clock = 1_800_000_000_000;
      t.mock.method(Date, 'now', () => clock);
      const first = createForms(render())[0];
      clock += 60 * 60 * 1000;
      const second = createForms(render())[0];
      assert.ok(first?.nonce && second?.nonce, `${place}: both renders carry a nonce`);
      assert.notStrictEqual(first.nonce, second.nonce, 'a later render carries a later nonce');
      for (const [nonce, at] of [[first.nonce, clock - 60 * 60 * 1000], [second.nonce, clock]]) {
        const verdict = verifyFormNonce(WORKSPACE_NEW_NONCE_PURPOSE, nonce, { now: clock });
        assert.strictEqual(verdict.ok, true, `${place}: a render's nonce verifies (${verdict.reason})`);
        assert.strictEqual(verdict.issuedAt, at, 'issued at the render');
      }
    });
  }
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|<!--|#)/;

/** Hits of the route's literal outside what the census allows: `[{ file, line, text, why }]`. */
function strayHits(files) {
  const stray = [];
  for (const { file, text } of files) {
    if (file === SPEC_MODULE) continue;
    text.split('\n').forEach((line, i) => {
      if (!line.includes(ROUTE)) return;
      const at = { file, line: i + 1, text: line.trim() };
      if (ROW_ALLOWLIST[file]?.test(line)) return;
      if (COMMENT_ALLOWLIST[file]) {
        if (!COMMENT_LINE.test(line)) stray.push({ ...at, why: 'code in a comment-only file' });
        return;
      }
      stray.push({ ...at, why: 'not the spec module and not allowlisted' });
    });
  }
  return stray;
}

function scanned() {
  const files = [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'public')), join(ROOT, 'server.js')];
  return files
    .filter((abs) => /\.(js|mjs|html|txt|css)$/.test(abs))
    .map((abs) => ({ file: relative(ROOT, abs), text: readFileSync(abs, 'utf8') }));
}

describe('no form posts to the route except from the one spec', () => {
  test('every literal hit in lib/, public/ and server.js is the spec module or allowlisted', () => {
    const stray = strayHits(scanned());
    assert.deepStrictEqual(stray, [], `hand-written route literals:\n${stray.map((h) => `  ${h.file}:${h.line} (${h.why}) ${h.text}`).join('\n')}`);
  });

  test('the spec module exists and names the route', () => {
    assert.ok(readFileSync(join(ROOT, SPEC_MODULE), 'utf8').includes(ROUTE));
  });

  test('the allowlists are not stale: each named file still names the route', () => {
    for (const file of [...Object.keys(COMMENT_ALLOWLIST), ...Object.keys(ROW_ALLOWLIST)]) {
      assert.ok(readFileSync(join(ROOT, file), 'utf8').includes(ROUTE), `${file} no longer names the route: drop it from the allowlist`);
    }
  });

  test('the tripwire: a hand-written fifth form, or code in a comment-only file, is reported', () => {
    const sixth = { file: 'lib/components/new-band.js', text: 'const f = `<form action="/workspace/new" method="POST"><button>+</button></form>`;' };
    const codeInCommentFile = { file: 'lib/form-nonce.js', text: "export const ACTION = '/workspace/new';" };
    const comment = { file: 'lib/form-nonce.js', text: '/** The purpose of the form posting to `POST /workspace/new`. */' };
    assert.deepStrictEqual(strayHits([sixth, codeInCommentFile, comment]).map((h) => [h.file, h.why]), [
      ['lib/components/new-band.js', 'not the spec module and not allowlisted'],
      ['lib/form-nonce.js', 'code in a comment-only file'],
    ]);
  });
});
