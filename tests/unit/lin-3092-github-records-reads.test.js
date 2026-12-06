// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3092 (close-out of finding-29c33bcf): implementing issueDetail on GitHub turned on GitHub ticket reads that
 * no test drove: the records routes' readRecordsTicket (routes/proxy.js), reached when a record names a ticket
 * (`in`). Before, GitHub answered it with a NotImplementedError; now it gets an issue whose identifier is `#N`.
 *
 * Witness: through the REAL createProxyRoutes wiring and a real records store, over the GitHub provider on the fake
 * client, every records route a `#N` ref can reach answers a 2xx or a named refusal: never a 500, never a
 * NotImplementedError or 'no access' message.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-3092-github-records-reads.test.js
 */
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { READ_WRITE } from '../../lib/proxy-scopes.js';
import { GitHubProvider } from '../../lib/providers/github/index.js';
import { createFakeGitHubClient } from '../../lib/providers/github/fake-client.js';

const REPO = 'octocat/hello-world';
const harness = createMangoTmpdir('lin-3092-records-');
let server;
let base;
let recordsStore;

before(() => harness.connect());
after(() => harness.close());
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  server = null;
});

beforeEach(async () => {
  const db = harness.freshDb();
  for (const collection of [RECORDS_COLLECTION, REFS_COLLECTION]) {
    for (const spec of INDEX_SPECS.filter((x) => x.collection === collection && x.options?.unique)) {
      await db.collection(collection).createIndex(spec.keySpec, spec.options);
    }
  }
  recordsStore = new RecordsStore({ records: db.collection(RECORDS_COLLECTION), refs: db.collection(REFS_COLLECTION), queryLog: db.collection(QUERY_LOG_COLLECTION) });
  const fake = createFakeGitHubClient({
    [REPO]: {
      issues: [{
        number: 1, title: 'Add the thing', body: 'Make the thing work.', state: 'open', state_reason: null, closed_at: null,
        created_at: '2026-01-01T00:00:00Z', html_url: `https://github.com/${REPO}/issues/1`, labels: [], milestone: null,
      }],
    },
  });
  const provider = new GitHubProvider({ client: fake, repo: REPO, clientFactory: () => fake });
  const app = express();
  app.use(express.json());
  app.use(createProxyRoutes({
    proxyTokenStore: { validateToken: async () => ({ origin: 'person', createdBy: 'acct-1', urlKey: 'acme', scope: READ_WRITE, writes: null }) },
    proxyEventStore: { recordEvent: async () => {} },
    resolveWorkspaceAccess: async () => ({ token: REPO, reason: 'ok' }),
    getWorkspaceAccessToken: async () => REPO,
    getWorkspaceOpenRouterKey: async () => null,
    agentStatusStore: {},
    dispatchQueueStore: {},
    workspaceFromUrl: (req, res, next) => next(),
    workspacePreferencesStore: null,
    freeTierStore: { tryUse: async () => ({ allowed: true }) },
    provider,
    recordsStore,
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

async function send(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer any' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

// Which routes a `#N` ref reaches is itself the finding's answer: the records write's ticket reader takes only an
// upper-case team key and a number (`looksLikeTicket`), so a `#N` in `in`/`to` is refused by name before any
// tracker read, and a task `ref` is stored as given. The witness is that every route a `#N` can reach answers a
// 2xx or a named 4xx, with no 500 and no NotImplementedError text.
describe('LIN-3092 — a GitHub `#N` ref on the records routes: 2xx or a named refusal, never a 500', () => {
  const clean = (r) => {
    assert.ok(r.status < 500, `${r.status} ${r.text}`);
    assert.doesNotMatch(r.text, /NotImplementedError|not implemented|no access/i);
  };

  test('a record `in` #1 is a named 422 (only a task or LIN-n is a record\'s `in`)', async () => {
    const r = await send('POST', '/api/proxy/records', { kind: 'finding', to: 'project', in: '#1', says: 'x', how: 'y' });
    assert.equal(r.status, 422, r.text);
    assert.match(r.text, /must name a task/);
    clean(r);
  });

  test('a task whose ref is #1 is written, and its task page and the brief by #1 answer 200', async () => {
    const made = await send('POST', '/api/proxy/records', { kind: 'task', ref: '#1' });
    assert.equal(made.status, 201, made.text);
    clean(made);
    const filed = await send('POST', '/api/proxy/records', { kind: 'finding', to: 'project', in: made.body.id, says: 'A backlog item.', how: 'look' });
    assert.equal(filed.status, 201, filed.text);
    const records = await send('GET', `/api/proxy/tasks/${made.body.id}/records`);
    assert.equal(records.status, 200, records.text);
    clean(records);
    for (const ref of ['%231', '%2399']) {
      const brief = await send('GET', `/api/proxy/brief/${ref}`);
      assert.equal(brief.status, 200, brief.text);
      clean(brief);
    }
  });
});
