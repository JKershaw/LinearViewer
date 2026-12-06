// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4705 (witness 6): after adding a tracker to a workspace, Sources says which act it was: "Added GitHub Issues to
 * Acme." A new workspace lands in that workspace instead (named in the rail) and shows no notice here. The words are
 * built in `providerNoticeFromQuery` (routes/settings.js) from the one-shot post-bind flash, only when the flash names
 * the same provider as `provider_ok` and that provider's add binds onto this workspace; any other `provider_ok` keeps the
 * old words. The gating itself is pinned in tests/unit/lin-2803-settings-flash-census.test.js; the e2e walkthrough
 * (tests/e2e/lin-3125-held-connection.spec.js, its LIN-4705 walkthrough) drives it through the real route.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4705-add-source-notice.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { providerNoticeFromQuery } from '../../routes/settings.js';
import { getProvider } from '../../lib/providers/index.js';

describe('LIN-4705 — the add-source notice names the tracker and the workspace', () => {
  test('a GitHub add onto Acme reads "Added GitHub Issues to Acme." and keeps its Make active', () => {
    const notice = providerNoticeFromQuery({ provider_ok: 'github' }, { provider: 'github', scope: 'octo/repo' }, getProvider, 'Acme');
    assert.equal(notice.type, 'ok');
    assert.equal(notice.text, 'Added GitHub Issues to Acme.');
    assert.deepEqual(notice.activate, { provider: 'github', scope: 'octo/repo' });
  });

  test('a Jira add reads "Added Jira to …"; with no name given it says this workspace', () => {
    assert.equal(providerNoticeFromQuery({ provider_ok: 'jira' }, { provider: 'jira', scope: 'https://a.atlassian.net' }, getProvider, 'Ops').text, 'Added Jira to Ops.');
    assert.equal(providerNoticeFromQuery({ provider_ok: 'jira' }, { provider: 'jira', scope: 'https://a.atlassian.net' }, getProvider).text, 'Added Jira to this workspace.');
  });

  test('a Linear flash (its add makes a separate workspace) does not claim it was added here', () => {
    const notice = providerNoticeFromQuery({ provider_ok: 'linear' }, { provider: 'linear', scope: 'org-1' }, getProvider, 'Acme');
    assert.equal(notice.text, 'linear credentials are valid.');
    assert.equal(notice.activate, undefined);
  });

  test('no flash, or a flash for another provider, keeps the old words (a reload, another tab)', () => {
    assert.equal(providerNoticeFromQuery({ provider_ok: 'github' }, null, getProvider, 'Acme').text, 'github credentials are valid.');
    assert.equal(providerNoticeFromQuery({ provider_ok: 'github' }, { provider: 'jira', scope: 's' }, getProvider, 'Acme').text, 'github credentials are valid.');
  });
});
