// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for the extracted PR-state reader and the fail-open wrapper
// (LIN-3247), plus the slug guard that replaced the retired repo allowlist
// (LIN-3333).
//
// Run with: node --test tests/unit/github-pr-status.test.js
//
// `lib/github-pr-status.js` is a verbatim extraction of the `get_pr_status`
// reader that lived in `lib/chat-tools.js` (LIN-2624). This file covers the
// fail-open wrapper the run-evidence route calls: a throw (403 rate limit,
// timeout) or a `readable:false` read yields `state:'unknown'` ("not checked"),
// and a readable result passes through unchanged. LIN-3333 deleted the repo
// allowlist; `isGitHubRepoSlug` is the safety check that keeps a comment- or
// model-supplied string out of the api.github.com path.

import { test, describe } from 'node:test';
import assert from 'node:assert';
import { readPrStatusFailOpen, fetchPrStatus, isGitHubRepoSlug, primeFailOpenPrStatus, clearFailOpenPrStatus } from '../../lib/github-pr-status.js';

const REPO = 'JKershaw/LinearViewer';
const SHA = 'abc1234abc1234abc1234abc1234abc1234abcd';

// A fetch fake that records every call and answers a fixed script of GitHub
// REST responses keyed by path. Unset paths 404.
function makeFakeFetch(responses = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const path = url.replace('https://api.github.com', '');
    const entry = responses[path];
    if (!entry) return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    return { ok: entry.status >= 200 && entry.status < 300, status: entry.status, json: async () => entry.body };
  };
  impl.calls = calls;
  return impl;
}

const SUCCESS_RESPONSES = {
  [`/repos/${REPO}`]: { status: 200, body: { private: false } },
  [`/repos/${REPO}/pulls/42`]: {
    status: 200,
    body: {
      state: 'open', merged: false, mergeable: true,
      head: { ref: 'feature-x', sha: SHA }, base: { ref: 'main' },
    },
  },
  [`/repos/${REPO}/commits/${SHA}/check-runs`]: {
    status: 200, body: { check_runs: [{ name: 'unit', conclusion: 'success' }] },
  },
  [`/repos/${REPO}/commits/${SHA}/status`]: {
    status: 200, body: { statuses: [{ context: 'ci-success', state: 'success' }] },
  },
};

describe('isGitHubRepoSlug (LIN-3333)', () => {
  test('accepts owner/name with the characters GitHub allows', () => {
    for (const repo of [REPO, 'a/b', 'A-1_.x/B-2_.y', 'owner/repo.with.dots']) {
      assert.strictEqual(isGitHubRepoSlug(repo), true, repo);
    }
  });

  test('refuses anything that is not exactly two safe, non-empty segments', () => {
    for (const repo of [
      '../x/y', 'a/..', 'a/b/c', 'owner/', '/name', '', 'owner', 'owner /name',
      'a b/c', 'a/b c', './a', 'a/.', null, undefined, 42, {}, 'a//b',
    ]) {
      assert.strictEqual(isGitHubRepoSlug(repo), false, JSON.stringify(repo));
    }
  });
});

describe('readPrStatusFailOpen', () => {
  test('a readable result passes through unchanged — the PR state field still means open/merged/closed', async () => {
    const result = await readPrStatusFailOpen({
      repo: REPO, number: 42, sha: SHA,
      doFetch: makeFakeFetch(SUCCESS_RESPONSES), cache: new Map(),
    });
    assert.deepStrictEqual(result, {
      repo: REPO,
      readable: true,
      number: 42,
      state: 'open',
      merged: false,
      head: { ref: 'feature-x', sha: SHA },
      base: { ref: 'main' },
      mergeable: true,
      // LIN-3713: a PR body without the forge times reads as null/null
      created_at: null,
      merged_at: null,
      ref: SHA,
      checks: [
        { name: 'unit', conclusion: 'success' },
        { name: 'ci-success', conclusion: 'success' },
      ],
    });
  });

  test('LIN-3713: created_at and merged_at come through from the PR', async () => {
    const responses = {
      ...SUCCESS_RESPONSES,
      [`/repos/${REPO}/pulls/42`]: {
        status: 200,
        body: {
          state: 'closed', merged: true, mergeable: null,
          created_at: '2026-06-01T08:00:00Z', merged_at: '2026-06-01T10:30:00Z',
          head: { ref: 'feature-x', sha: SHA }, base: { ref: 'main' },
        },
      },
    };
    const result = await fetchPrStatus(makeFakeFetch(responses), { repo: REPO, number: 42, sha: SHA });
    assert.strictEqual(result.created_at, '2026-06-01T08:00:00Z');
    assert.strictEqual(result.merged_at, '2026-06-01T10:30:00Z');
    assert.strictEqual(result.merged, true);
  });

  test('a thrown read (403 rate limit) yields state unknown instead of throwing', async () => {
    const doFetch = makeFakeFetch({
      [`/repos/${REPO}`]: { status: 403, body: { message: 'API rate limit exceeded' } },
    });
    const result = await readPrStatusFailOpen({
      repo: REPO, number: 42, doFetch, cache: new Map(),
    });
    assert.strictEqual(result.readable, false);
    assert.strictEqual(result.state, 'unknown');
    assert.match(result.reason, /HTTP 403/);
  });

  test('a readable:false read (repo probe 404s) yields state unknown', async () => {
    const doFetch = makeFakeFetch({});
    const result = await readPrStatusFailOpen({
      repo: REPO, number: 42, doFetch, cache: new Map(),
    });
    assert.deepStrictEqual(result, {
      repo: REPO,
      readable: false,
      state: 'unknown',
      reason: 'not readable: private or unknown repository',
    });
  });

  test('a non-slug repo is never fetched and reads unknown', async () => {
    const doFetch = makeFakeFetch(SUCCESS_RESPONSES);
    const result = await readPrStatusFailOpen({
      repo: '../x/y', number: 42, doFetch, cache: new Map(),
    });
    assert.strictEqual(result.readable, false);
    assert.strictEqual(result.state, 'unknown');
    assert.strictEqual(doFetch.calls.length, 0, 'a non-slug repo must never reach a GitHub fetch');
  });

  test('fetchPrStatus refuses a non-slug before the fetch seam is touched', async () => {
    const doFetch = makeFakeFetch(SUCCESS_RESPONSES);
    for (const repo of ['../x/y', 'a/..', 'a/b/c', 'owner/']) {
      await assert.rejects(() => fetchPrStatus(doFetch, { repo, number: 42 }), /Invalid GitHub repo/);
    }
    assert.strictEqual(doFetch.calls.length, 0, 'no path was built for a non-slug');
  });

  test('its own 60-second cache answers a repeated read without another fetch', async () => {
    const doFetch = makeFakeFetch(SUCCESS_RESPONSES);
    const cache = new Map();
    const args = { repo: REPO, number: 42, sha: SHA, doFetch, cache };
    await readPrStatusFailOpen(args);
    const callsAfterFirst = doFetch.calls.length;
    assert.ok(callsAfterFirst > 0);
    await readPrStatusFailOpen(args);
    assert.strictEqual(doFetch.calls.length, callsAfterFirst, 'the second read must be served from the wrapper cache');
  });
});

describe('primeFailOpenPrStatus seed (LIN-3634)', () => {
  const primed = { repo: REPO, readable: true, number: 42, state: 'open', merged: false, head: { ref: null, sha: 'seeded' }, ref: 'seeded', checks: [] };
  const throwingFetch = () => { throw new Error('live GitHub must not be reached'); };

  test('a primed value answers a read with a FRESH cache and a fetch that throws', async () => {
    clearFailOpenPrStatus();
    primeFailOpenPrStatus({ repo: REPO, number: 42, value: primed });
    const got = await readPrStatusFailOpen({ repo: REPO, number: 42, doFetch: throwingFetch, cache: new Map() });
    assert.strictEqual(got, primed);
    clearFailOpenPrStatus();
  });

  test('a primed value does not expire with the prime\'s ttl', async () => {
    clearFailOpenPrStatus();
    primeFailOpenPrStatus({ repo: REPO, number: 42, value: primed, ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const got = await readPrStatusFailOpen({ repo: REPO, number: 42, doFetch: throwingFetch, cache: new Map() });
    assert.strictEqual(got, primed);
    clearFailOpenPrStatus();
  });

  test('after clearFailOpenPrStatus the read goes to the fetch', async () => {
    primeFailOpenPrStatus({ repo: REPO, number: 42, value: primed });
    clearFailOpenPrStatus();
    let fetched = false;
    const got = await readPrStatusFailOpen({ repo: REPO, number: 42, doFetch: () => { fetched = true; throw new Error('x'); }, cache: new Map() });
    assert.ok(fetched, 'the fetch is called once the seed is cleared');
    assert.strictEqual(got.readable, false);
  });

  test('with no prime a read is unchanged', async () => {
    clearFailOpenPrStatus();
    const doFetch = makeFakeFetch(SUCCESS_RESPONSES);
    const got = await readPrStatusFailOpen({ repo: REPO, number: 42, sha: SHA, doFetch, cache: new Map() });
    assert.ok(doFetch.calls.length > 0);
    assert.strictEqual(got.readable, true);
  });
});
