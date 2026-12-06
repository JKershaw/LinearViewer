// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4759 close-out (findings a8b31820, 1e2eba43, b27d26fb): the places that name a workspace use `workspaceLabel`
 * (name, else urlKey; a name of only spaces counts as none), and the "same workspace" rule (id or urlKey) is spelled once
 * for the reconnect lines, in lib/session-codec.js.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4759-label-one-spelling.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderAccountHomePage } from '../../lib/render-account-home.js';
import { sameWorkspace } from '../../lib/session-codec.js';

const read = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');
const SPELLING = /\.name\s*\|\|\s*[\w.?]*(?:urlKey|organizationName)/;

describe('LIN-4759: one spelling of a workspace label', () => {
  test('the account page body names a spaces-only-named workspace by its urlKey, as its band does', () => {
    const html = renderAccountHomePage({ workspaces: [{ id: 'w1', urlKey: 'acme', name: '  ' }], activeWorkspaceId: 'w1' });
    assert.match(html, /You are in acme\./);
    assert.match(html, /data-testid="account-home-workspace-acme"[^>]*>[\s\S]*?acme/);
  });

  for (const file of ['lib/render-account-home.js', 'lib/components/add-workspace.js', 'routes/live-console.js', 'routes/ship-biscuit.js']) {
    test(`${file} does not spell its own name-else-urlKey fallback`, () => {
      const lines = read(file).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l) && SPELLING.test(l));
      assert.deepEqual(lines, []);
    });
  }

  test('sameWorkspace matches by id or urlKey, and frame.js uses the codec\'s, not its own copy', () => {
    assert.equal(sameWorkspace({ id: 'a', urlKey: 'x' }, { id: 'a', urlKey: 'y' }), true);
    assert.equal(sameWorkspace({ id: 'a', urlKey: 'x' }, { id: 'b', urlKey: 'x' }), true);
    assert.equal(sameWorkspace({ id: 'a', urlKey: 'x' }, { id: 'b', urlKey: 'y' }), false);
    assert.equal(sameWorkspace({ id: null, urlKey: null }, { id: null, urlKey: null }), false);
    const frame = read('lib/components/frame.js');
    assert.match(frame, /import \{[^}]*\bsameWorkspace\b[^}]*\} from '\.\.\/session-codec\.js'/);
    assert.doesNotMatch(frame, /const same = /);
  });
});
