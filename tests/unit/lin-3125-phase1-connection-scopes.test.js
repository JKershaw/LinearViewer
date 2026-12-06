// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3125 Phase 1 — held-connection scope enumeration.
 *
 * `listConnectionScopes(credentials)` enumerates the scopes a HELD connection
 * can reach from the connection's OWN stored credential, so adding a source
 * needs no user OAuth token and no auth/install round trip. These tests drive
 * the REAL provider methods over the existing fakes and COUNT the seams:
 *   - github: `listRepos` (the per-installation read) is used; `listUserInstallations`
 *     (the user-token enumeration) is never called; the client is built with the
 *     installation token only.
 * plus the pure `heldScopeView` mapper and the LIN-2820 `.truncated` carry.
 *
 * Run with: node --test tests/unit/lin-3125-phase1-connection-scopes.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubProvider } from '../../lib/providers/github/index.js';
import { createFakeGitHubClient } from '../../lib/providers/github/fake-client.js';

describe('LIN-3125 Phase 1 — GitHub listConnectionScopes (held)', () => {
  test('enumerates from the installation token via listRepos; never listUserInstallations; no auth/install round trip', async () => {
    const provider = new GitHubProvider();
    const counts = { listRepos: 0, listUserInstallations: 0, tokens: [] };
    const fake = createFakeGitHubClient({
      _repos: [
        { full_name: 'octocat/hello-world', private: false },
        { full_name: 'octocat/secret', private: true },
      ],
    });
    const realListRepos = fake.listRepos.bind(fake);
    fake.listRepos = async (...args) => { counts.listRepos++; return realListRepos(...args); };
    fake.listUserInstallations = async (...args) => { counts.listUserInstallations++; return []; };
    provider._clientForToken = (token) => { counts.tokens.push(token); return fake; };

    const rows = await provider.listConnectionScopes({ token: 'ghs_inst', installationId: 77 });

    assert.equal(counts.listRepos, 1, 'one per-installation repository read');
    assert.equal(counts.listUserInstallations, 0, 'the user-token enumeration is never reached');
    assert.deepEqual(counts.tokens, ['ghs_inst'], 'the client is built with the installation token only');
    assert.deepEqual(rows, [
      { slug: 'octocat/hello-world', name: 'octocat/hello-world', private: false, installationId: '77' },
      { slug: 'octocat/secret', name: 'octocat/secret', private: true, installationId: '77' },
    ]);
  });

  test('preserves the .truncated carry (LIN-2820)', async () => {
    const provider = new GitHubProvider();
    const fake = createFakeGitHubClient({ _repos: [{ full_name: 'a/b', private: false }] });
    const realListRepos = fake.listRepos.bind(fake);
    fake.listRepos = async () => { const r = await realListRepos(); r.truncated = true; return r; };
    provider._clientForToken = () => fake;

    const rows = await provider.listConnectionScopes({ token: 'ghs_inst', installationId: 5 });

    assert.equal(rows.truncated, true, 'an aggregate truncated read stays truncated');
  });

  test('heldScopeView maps a row to the minimal held-picker view', () => {
    const provider = new GitHubProvider();
    assert.deepEqual(
      provider.heldScopeView({ slug: 'a/b', name: 'a/b', private: true, installationId: '77' }),
      { scope: 'a/b', label: 'a/b', detail: 'private', installationId: '77' },
    );
    assert.deepEqual(
      provider.heldScopeView({ slug: 'a/c', name: 'a/c', private: false, installationId: '77' }),
      { scope: 'a/c', label: 'a/c', installationId: '77' },
    );
  });
});
