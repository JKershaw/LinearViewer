// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 (LIN-4736 piece B, plan-daaaf032 witness 5): the owner of a workspace always gets the owner's view. A
 * workspace the session holds that has no account-workspace edge at all (a legacy sign-in's, or one whose first bind
 * never landed) is shown to its viewer with the owner's rail (the Set up group, `rail-setup`) after one page navigation.
 *
 * It depends on piece A (LIN-4758, merged as 650e97b27): the navigation's reconcile binds the viewer to an edgeless
 * session workspace as its first binder, so its owner (lib/account-workspace-restore.js `bindEdgelessWorkspaces`). This
 * witness walks the chain a page walks, every piece real: the restore's middleware as server.js mounts it (the
 * email-auth harness with `restore: true`), the owner seam (`createWorkspaceOwnerCheck`, lib/workspace-owner.js), the
 * run-control flags (`createRunControlsResolver`, lib/run-controls.js) and the frame (`renderFrame`). No key of any kind
 * exists: the rail gates on `owner` alone (LIN-4735).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-owner-view-one-navigation.test.js
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmailAuthHarness } from '../fixtures/email-auth-harness.js';
import { renderFrame, frameViewerContext } from '../../lib/components/frame.js';
import { createWorkspaceOwnerCheck } from '../../lib/workspace-owner.js';
import { createRunControlsResolver } from '../../lib/run-controls.js';
import { storesFor } from './helpers/run-flags.js';

function mountOwnerAwarePage(app, stores) {
  const resolve = createRunControlsResolver({
    ownerCheck: createWorkspaceOwnerCheck({ accountWorkspaceStore: stores.accountWorkspaceStore, accountStore: stores.accountStore }),
    ...storesFor({ keys: 'no key' }),
  });
  app.get('/workspace/:urlKey/page', frameViewerContext, async (req, res) => {
    const workspace = (req.session.workspaces || []).find(w => w.urlKey === req.params.urlKey);
    if (!workspace) return res.status(404).send('no such workspace');
    const featureFlags = await resolve({ workspace, accountId: req.session.accountId });
    res.send(renderFrame({ place: 'home', urlKey: workspace.urlKey, workspaces: req.session.workspaces, featureFlags }));
  });
}

describe('LIN-4759 witness 5: a session workspace with no edges gets the owner view after one navigation', () => {
  let harness;
  before(async () => { harness = await startEmailAuthHarness({ restore: true, mount: mountOwnerAwarePage }); });
  after(async () => { await harness?.close(); });

  test('the first page shows the owner\'s Set up group, and the viewer is recorded as the workspace\'s owner', async () => {
    const s = harness.stores;
    const browser = harness.browser();
    // An account with no workspace, then a workspace in its session that no edge names (anyone's).
    const signIn = await browser.post('/__test/sign-in', { provider: 'linear', scope: 'org-edgeless' });
    assert.equal(signIn.status, 200, signIn.text.slice(0, 200));
    await browser.post('/__test/plant-workspaces', { workspaceId: 'ws-edgeless', urlKey: 'edgeless-ws' });
    const { accountId } = JSON.parse((await browser.get('/__test/session', { headers: { Accept: 'application/json' } })).text);
    assert.ok(accountId, 'the session has an account');
    assert.equal(await s.accountWorkspaceStore.getWorkspaceOwnerAccountId('ws-edgeless', s.accountStore), null, 'no owner on record to start with');
    await browser.post('/__test/reset-reconcile-stamp', {});

    const page = await browser.get('/workspace/edgeless-ws/page');
    assert.equal(page.status, 200, page.text.slice(0, 200));
    assert.match(page.text, /data-testid="rail-setup"/, 'the owner\'s Set up group is drawn on the first navigation');
    assert.equal(await s.accountWorkspaceStore.getWorkspaceOwnerAccountId('ws-edgeless', s.accountStore), accountId, 'the viewer is the owner on record');
  });
});
