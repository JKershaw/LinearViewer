// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4690 (LIN-4675 piece C), the sign-out wording: the three sign-out controls (Settings ›
 * Account, Account home, the public band) carry one label and one note saying that signing out
 * ends only this browser's session, and that it does not revoke keys or copied prompts (they are
 * revoked in Agent access). Sign-out behaviour does not change (decision-6866a0c7):
 * each control still POSTs to /logout (LIN-4682).
 *
 * The switch-account exits (the email-flow and error-page "Log out") are not these controls and
 * keep their wording; the last test pins that they carry no note.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SIGN_OUT_LABEL, SIGN_OUT_NOTE } from '../../lib/components/sign-out.js';
import { accountBody } from '../../lib/render-settings-you.js';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { renderPublicFrame } from '../../lib/components/frame.js';
import { renderEmailSignedInPage, renderEmailConfirmSignedInRefusedPage } from '../../lib/render-email-auth.js';
import { escapeHtml } from '../../lib/utils/html.js';

const NOTE = "Ends this browser's session. It does not revoke keys or copied prompts; revoke them in Agent access.";

/** The one `<form ...>...</form>` holding the control with this test id. */
function controlForm(html, testid) {
  const at = html.indexOf(`data-testid="${testid}"`);
  assert.ok(at !== -1, `${testid} is drawn`);
  const open = html.lastIndexOf('<form', at);
  const close = html.indexOf('</form>', at);
  return html.slice(open, close + '</form>'.length);
}

const CONTROLS = {
  'Settings › Account': () => controlForm(accountBody({ urlKey: 'acme', workspaces: [{ urlKey: 'acme', name: 'Acme' }] }), 'settings-logout'),
  'Account home': () => controlForm(renderAccountHomePage({ emails: ['a@example.com'] }), 'account-home-logout'),
  'public band': () => controlForm(renderPublicFrame({ title: 'Library', viewer: { signedIn: true, homeHref: '/workspace/acme/' } }), 'frame-sign-out')
};

describe('LIN-4690 — every sign-out control says it revokes no keys', () => {
  test('the note is the plan\'s wording, written once', () => {
    assert.equal(SIGN_OUT_NOTE, NOTE);
    assert.equal(SIGN_OUT_LABEL, 'Sign out');
  });

  for (const [where, form] of Object.entries(CONTROLS)) {
    test(`${where}: the note renders on the control, its label is "Sign out", and it still POSTs to /logout`, () => {
      const html = form();
      assert.ok(html.includes(escapeHtml(NOTE)), `${where} carries the note`);
      assert.match(html, /<form[^>]*method="post"[^>]*action="\/logout"|<form[^>]*action="\/logout"[^>]*method="POST"/i, 'still a POST to /logout');
      const label = html.replace(/<span[^>]*>[^<]*<\/span>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      assert.equal(label, SIGN_OUT_LABEL, `${where} reads "Sign out"`);
    });
  }

  test('PAT mode keeps its own label: sign-out does not stick there (tests/e2e/pat-auth.spec.js)', () => {
    const html = controlForm(accountBody({ urlKey: 'acme', workspaces: [{ urlKey: 'acme', isPAT: true }] }), 'settings-logout');
    assert.match(html, /refresh session/);
  });

  test('the switch-account exits keep "Log out" and carry no note: they sign out to sign in as someone else', () => {
    for (const [html, testid] of [
      [renderEmailSignedInPage(), 'email-signed-in-logout'],
      [renderEmailConfirmSignedInRefusedPage({ email: 'b@example.com' }), 'email-confirm-signed-in-refused-logout']
    ]) {
      const form = controlForm(html, testid);
      assert.match(form, />Log out</);
      assert.equal(form.includes(escapeHtml(NOTE)), false, `${testid} carries no note`);
    }
  });

  test('a signed-out band draws no sign-out control and no note', () => {
    const html = renderPublicFrame({ title: 'Library' });
    assert.equal(html.includes('frame-sign-out'), false);
    assert.equal(html.includes(escapeHtml(NOTE)), false);
  });
});
