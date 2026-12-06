// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4673: a copied prompt's token writes only to the ticket it was copied for.
 *
 * A task-page Copy sends `{ ticket, kind }` with its `prompt-proxy` bootstrap mint (public/common.js
 * `getOrCreateToken`, public/prompt-section.js `copyBindingOf`). The server derives the stamp
 * (routes/proxy-tokens-admin.js `copyStampOf`, lib/stage-writes.js `copyMintOptions`): a `work` stage stores `work`
 * WITH the ticket, which makes the token ticket-bound (`isTicketBoundStamp`); a reading stage keeps its own stamp on
 * that ticket. Both enforcement points honour it: the route gate allows only `TICKET_BOUND_OPS`, and the ticket match
 * (routes/proxy-writes.js `outsideStageTarget`) holds every one of them to the ticket. A create is allowed only as a
 * child of the ticket, in the provider's own child form (John's answer (b), decision-6f4c88b6).
 *
 * Dispatched runs are unchanged: their mints go through `stampMintOptions`, which stores no target for `work`
 * (tests/unit/dispatch-entrance-mint-sweep.test.js, and the table test below).
 *
 * The by-id writes (comment edit and delete, relation delete) and the census loop over every ticket write live with
 * the census, in tests/unit/lin-4468-stage-write-allowance.test.js.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import {
  STAGE_WRITE_OPS,
  TICKET_BOUND_OPS,
  stageWriteAllows,
  isTicketBoundStamp,
  isHeldToTarget,
  copyMintOptions,
  stampMintOptions,
  dispatchMintOptions
} from '../../lib/stage-writes.js';
import { copyStampOf } from '../../routes/proxy-tokens-admin.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';
import { copyBindingOf } from '../../public/prompt-section.js';
import { BASE_DEPS, buildApp, call, makeFakeProvider, ACME } from './lib/proxy-fake-deps.js';

// Real UUIDs, so the UUID-only `parentId` rule (LIN-4451) lets a Linear-shaped create through to the child check.
const U9 = '99999999-9999-4999-8999-999999999999';
const U10 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LABEL_ID = '6f1c2a3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b';
const STATE_ID = '11111111-1111-4111-8111-111111111111';

// ─────────────────────────────────────────────────────────────────────────────
// 1. The table and the stamp
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4673: the ticket-bound allowance (lib/stage-writes.js)', () => {
  test('TICKET_BOUND_OPS is exactly the ticket-checked writes plus records, and every name is a known operation', () => {
    for (const op of TICKET_BOUND_OPS) assert.ok(STAGE_WRITE_OPS.includes(op), op);
    assert.deepEqual([...TICKET_BOUND_OPS].sort(), [
      'addLabel', 'appendDescription', 'attachment', 'createComment', 'createIssue', 'createRelation',
      'recordWrite', 'removeLabel', 'replaceDescription', 'updateIssue'
    ]);
  });

  test('a work stamp with a ticket allows exactly TICKET_BOUND_OPS; the by-id and non-ticket writes are refused', () => {
    for (const op of STAGE_WRITE_OPS) {
      assert.equal(stageWriteAllows('work', op, { target: 'LIN-9', origin: 'person' }), TICKET_BOUND_OPS.includes(op), op);
    }
    for (const op of ['deleteComment', 'updateComment', 'deleteRelation', 'dispatch', 'kickoff', 'haltSet', 'haltClear', 'modelRouting', 'agentStatus', 'periodicalMint']) {
      assert.equal(stageWriteAllows('work', op, { target: 'LIN-9' }), false, op);
    }
  });

  test('a work stamp with no ticket (every dispatched run) keeps every operation, as before', () => {
    for (const target of [undefined, null, '', '   ']) {
      for (const op of STAGE_WRITE_OPS) assert.equal(stageWriteAllows('work', op, { target }), true, `${String(target)} ${op}`);
    }
  });

  test('ticket-bound is work plus a non-empty ticket; a restricted stamp is held to its target as before', () => {
    assert.equal(isTicketBoundStamp('work', 'LIN-9'), true);
    assert.equal(isTicketBoundStamp('work', ''), false);
    assert.equal(isTicketBoundStamp('work', null), false);
    assert.equal(isTicketBoundStamp(null, 'LIN-9'), false, 'unstamped stays unrestricted');
    assert.equal(isTicketBoundStamp('none', 'LIN-9'), false, 'a restricted stamp is not "work"');
    assert.equal(isHeldToTarget('none', 'LIN-9'), true);
    assert.equal(isHeldToTarget('work', 'LIN-9'), true);
    assert.equal(isHeldToTarget('work', null), false);
    assert.equal(isHeldToTarget(null, 'LIN-9'), false);
  });

  test('the Copy stamp: work (or an unknown stage) stores work WITH the ticket; a restricted stage keeps its own stamp', () => {
    assert.deepEqual(copyMintOptions('work', 'LIN-9'), { writes: 'work', writesTarget: 'LIN-9' });
    assert.deepEqual(copyMintOptions(undefined, 'LIN-9'), { writes: 'work', writesTarget: 'LIN-9' });
    assert.deepEqual(copyMintOptions('none', 'LIN-9'), { writes: 'none', writesTarget: 'LIN-9' });
    assert.deepEqual(copyMintOptions('ticket-fields', 'LIN-9'), { writes: 'ticket-fields', writesTarget: 'LIN-9' });
  });

  test('dispatched mints are unchanged: stampMintOptions and dispatchMintOptions store no target for work', () => {
    assert.deepEqual(stampMintOptions('work', 'LIN-9'), {});
    assert.deepEqual(dispatchMintOptions({ writes: 'work', writesTarget: 'LIN-9', passId: 'run-1' }), { origin: 'dispatch', passId: 'run-1' });
  });
});

describe('LIN-4673: the mint derives the stamp from ticket and kind, never from the body (copyStampOf)', () => {
  test('a plan or research Copy is work, bound to its ticket', () => {
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'plan' }).options, { writes: 'work', writesTarget: 'LIN-9' });
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'research' }).options, { writes: 'work', writesTarget: 'LIN-9' });
  });

  test('a reading stage keeps its narrower stamp on the ticket; triage keeps ticket-fields', () => {
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'look-into' }).options, { writes: 'none', writesTarget: 'LIN-9' });
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'context' }).options, { writes: 'one-comment', writesTarget: 'LIN-9' });
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'triage' }).options, { writes: 'ticket-fields', writesTarget: 'LIN-9' });
  });

  test('an unknown or missing kind is work, still bound', () => {
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'no-such-stage' }).options, { writes: 'work', writesTarget: 'LIN-9' });
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9' }).options, { writes: 'work', writesTarget: 'LIN-9' });
  });

  test('a body writes or writesTarget is never read: the stamp comes from ticket only', () => {
    assert.deepEqual(copyStampOf({ ticket: 'LIN-9', kind: 'look-into', writes: 'work', writesTarget: 'LIN-10' }).options, { writes: 'none', writesTarget: 'LIN-9' });
    assert.deepEqual(copyStampOf({ writes: 'work', writesTarget: 'LIN-10' }).options, {}, 'no ticket: no stamp, whatever the body says');
  });

  test('no ticket mints as before; a malformed ticket or kind is refused', () => {
    assert.deepEqual(copyStampOf({}).options, {});
    assert.deepEqual(copyStampOf({ ticket: '' }).options, {});
    assert.deepEqual(copyStampOf(undefined).options, {});
    assert.match(copyStampOf({ ticket: 'LIN 9; drop' }).error, /ticket must be/);
    assert.match(copyStampOf({ ticket: { $ne: null } }).error, /ticket must be/);
    assert.match(copyStampOf({ ticket: 'LIN-9', kind: 7 }).error, /kind must be/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Over HTTP, end to end: the real mint route, the real store, the exchange, the writes
// ─────────────────────────────────────────────────────────────────────────────

function inMemoryCollection() {
  const docs = [];
  const matches = (doc, query) => Object.keys(query).every(k => (typeof query[k] === 'object' && query[k] !== null) || doc[k] === query[k]);
  return {
    _docs: docs,
    async insertOne(doc) { docs.push({ ...doc }); return { insertedId: doc._id }; },
    async findOne(query) { const doc = docs.find(d => matches(d, query)); return doc ? { ...doc } : null; },
    async updateOne(query, update) {
      const doc = docs.find(d => matches(d, query));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(doc, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne() { return { deletedCount: 0 }; },
    async deleteMany() { return { deletedCount: 0 }; },
    find() { return { toArray: async () => [...docs] }; },
    async countDocuments() { return docs.length; }
  };
}

/** A Linear-shaped provider: LIN-9 and LIN-10, each by identifier and by UUID. Records every write. */
function linearProvider() {
  const ids = { 'LIN-9': U9, [U9]: U9, 'LIN-10': U10, [U10]: U10 };
  const calls = { createComment: [], updateIssue: [], createIssue: [], updateIssueLabels: [], createRelation: [] };
  const base = makeFakeProvider();
  return {
    calls,
    provider: {
      ...base,
      issueWriteGuard: async (_token, id) => {
        const uuid = ids[/^LIN-/i.test(id) ? id.toUpperCase() : id.toLowerCase()];
        return uuid ? { id: uuid, trashed: false, team: { id: 't1' } } : null;
      },
      issueDescription: async (_token, id) => {
        const uuid = ids[/^LIN-/i.test(id) ? id.toUpperCase() : id.toLowerCase()];
        return uuid ? { id: uuid, description: 'old', trashed: false, team: { id: 't1' } } : null;
      },
      issueLabels: async (_token, id) => {
        const uuid = ids[/^LIN-/i.test(id) ? id.toUpperCase() : id.toLowerCase()];
        return uuid ? { id: uuid, trashed: false, labels: { nodes: [] } } : null;
      },
      createComment: async (_token, issueId, body) => { calls.createComment.push(issueId); return { success: true, comment: { id: 'c1', body, createdAt: new Date().toISOString(), user: { name: 'Fake' } } }; },
      updateIssue: async (_token, issueId, input) => { calls.updateIssue.push({ issueId, input }); return { issue: { id: 'i1' }, success: true }; },
      createIssue: async (_token, input) => { calls.createIssue.push(input); return { issue: { id: 'new1', identifier: 'LIN-11' }, success: true }; },
      updateIssueLabels: async (_token, issueId, labelIds) => { calls.updateIssueLabels.push({ issueId, labelIds }); return { issue: { id: 'i1', labels: { nodes: [] } }, success: true }; },
      createRelation: async (_token, issueId, opts) => { calls.createRelation.push({ issueId, opts }); return { id: 'r1' }; }
    }
  };
}

/** One app with the real mint route, the real token store and the given provider. */
function copyWorld(provider) {
  const proxyTokenStore = new ProxyTokenStore({ collection: inMemoryCollection() });
  const app = buildApp({
    proxyTokenStore,
    provider,
    workspaceFromUrl: (req, res, next) => {
      req.workspace = { urlKey: ACME, id: 'ws-acme' };
      req.session = { accountId: 'u1', features: { proxy: true } };
      next();
    }
  });
  return { app, proxyTokenStore };
}

/** Mint a Copy bootstrap through the real route, exchange it, and return the working token. */
async function copyToken(world, body) {
  const minted = await call(world.app, 'POST', `/workspace/${ACME}/api/proxy/tokens`, { body });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const exchanged = await call(world.app, 'POST', '/api/proxy/token', { headers: { Authorization: `Bearer ${minted.body.token}` } });
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  return exchanged.body.token;
}

const COPY = { label: 'prompt-proxy', scope: 'readWrite', bootstrap: true };
const as = (token) => ({ Authorization: `Bearer ${token}` });

describe('LIN-4673: over HTTP, a plan Copy writes to its ticket and nowhere else', () => {
  test('the working token carries work and the ticket, copied from the bootstrap', async () => {
    const world = copyWorld(linearProvider().provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    const doc = await world.proxyTokenStore.validateToken(token);
    assert.equal(doc.writes, 'work');
    assert.equal(doc.writesTarget, 'LIN-9');
    assert.equal(doc.origin, 'person', 'still a person\'s mint');
  });

  test('a comment, a label, a status change, a description append and a relation on the ticket succeed, by identifier and by UUID', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    for (const id of ['LIN-9', U9]) {
      const writes = [
        await call(world.app, 'POST', `/api/proxy/issues/${id}/comments`, { headers: as(token), body: { body: `on ${id}` } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/labels`, { headers: as(token), body: { labelId: LABEL_ID } }),
        await call(world.app, 'PATCH', `/api/proxy/issues/${id}`, { headers: as(token), body: { stateId: STATE_ID } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/description/append`, { headers: as(token), body: { block: 'more' } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/relations`, { headers: as(token), body: { relatedIssueId: 'LIN-10', type: 'blocks' } })
      ];
      for (const res of writes) assert.ok(res.status < 300, `${id}: ${res.status} ${JSON.stringify(res.body)}`);
    }
    assert.deepEqual(calls.createComment, ['LIN-9', U9]);
    assert.equal(calls.updateIssueLabels.length, 2);
    assert.equal(calls.createRelation.length, 2);
  });

  test('the same writes on another ticket are refused 403, naming the ticket it may write to, and nothing is written', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    for (const id of ['LIN-10', U10]) {
      const writes = [
        await call(world.app, 'POST', `/api/proxy/issues/${id}/comments`, { headers: as(token), body: { body: 'elsewhere' } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/labels`, { headers: as(token), body: { labelId: LABEL_ID } }),
        await call(world.app, 'PATCH', `/api/proxy/issues/${id}`, { headers: as(token), body: { stateId: STATE_ID } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/description/append`, { headers: as(token), body: { block: 'more' } }),
        await call(world.app, 'POST', `/api/proxy/issues/${id}/relations`, { headers: as(token), body: { relatedIssueId: 'LIN-9', type: 'blocks' } })
      ];
      for (const res of writes) {
        assert.equal(res.status, 403, `${id}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.error, `This stage may write only to LIN-9; ${id} is outside its allowance.`);
      }
    }
    assert.deepEqual(calls.createComment, []);
    assert.deepEqual(calls.updateIssue, []);
    assert.deepEqual(calls.updateIssueLabels, []);
    assert.deepEqual(calls.createRelation, []);
  });

  test('records writes pass the stage gate', async () => {
    const world = copyWorld(linearProvider().provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    const res = await call(world.app, 'POST', '/api/proxy/records', { headers: as(token), body: { kind: 'lesson', says: 'x' } });
    assert.doesNotMatch(String(res.body?.error ?? ''), /write allowance/, JSON.stringify(res.body));
  });

  test('dispatch, kickoff, halt, model routing and agent status are refused at the gate, naming the operation', async () => {
    const world = copyWorld(linearProvider().provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    const rows = [
      ['POST', '/api/proxy/dispatch', 'dispatch'],
      ['POST', '/api/proxy/recommend-and-dispatch', 'dispatch'],
      ['POST', '/api/proxy/autopilot/kickoff', 'kickoff'],
      ['POST', '/api/proxy/dispatch/halt', 'haltSet'],
      ['DELETE', '/api/proxy/dispatch/halt', 'haltClear'],
      ['POST', '/api/proxy/model-routing/jobs/j1', 'modelRouting'],
      ['POST', '/api/proxy/agent/status', 'agentStatus']
    ];
    for (const [method, path, op] of rows) {
      const res = await call(world.app, method, path, { headers: as(token), body: { prompt: 'x', status: 'working' } });
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, new RegExp(`^This stage's write allowance \\(work, ticket LIN-9\\) does not permit ${op}\\. A copied prompt's token writes only to LIN-9`));
    }
  });

  test('a ticket-bound token is refused a PATCH of another ticket\'s parent or description, before any write', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan' });
    for (const body of [{ parentId: U9 }, { description: 'rewritten' }]) {
      const res = await call(world.app, 'PATCH', '/api/proxy/issues/LIN-10', { headers: as(token), body });
      assert.equal(res.status, 403, JSON.stringify(res.body));
    }
    assert.deepEqual(calls.updateIssue, []);
  });

  test('before the binding: a Copy that names no ticket mints as before and writes anywhere (the ticketless surfaces)', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, COPY);
    const doc = await world.proxyTokenStore.validateToken(token);
    assert.equal(doc.writes, null);
    assert.equal(doc.writesTarget, null);
    const res = await call(world.app, 'POST', '/api/proxy/issues/LIN-10/comments', { headers: as(token), body: { body: 'anywhere' } });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.deepEqual(calls.createComment, ['LIN-10']);
  });

  test('a body writes or writesTarget cannot widen or move the stamp', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'plan', writes: 'work', writesTarget: 'LIN-10' });
    const doc = await world.proxyTokenStore.validateToken(token);
    assert.equal(doc.writesTarget, 'LIN-9');
    const res = await call(world.app, 'POST', '/api/proxy/issues/LIN-10/comments', { headers: as(token), body: { body: 'x' } });
    assert.equal(res.status, 403);
    assert.deepEqual(calls.createComment, []);
  });

  test('a malformed ticket is refused 400 and nothing is minted', async () => {
    const world = copyWorld(linearProvider().provider);
    const res = await call(world.app, 'POST', `/workspace/${ACME}/api/proxy/tokens`, { body: { ...COPY, ticket: 'LIN 9' } });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal((await world.proxyTokenStore.listTokens(ACME)).length, 0);
  });

  test('a reading stage\'s Copy (look-into) keeps its narrower stamp: records yes, a comment on its own ticket no', async () => {
    const { provider, calls } = linearProvider();
    const world = copyWorld(provider);
    const token = await copyToken(world, { ...COPY, ticket: 'LIN-9', kind: 'look-into' });
    const doc = await world.proxyTokenStore.validateToken(token);
    assert.equal(doc.writes, 'none');
    assert.equal(doc.writesTarget, 'LIN-9');
    const record = await call(world.app, 'POST', '/api/proxy/records', { headers: as(token), body: { kind: 'lesson', says: 'x' } });
    assert.doesNotMatch(String(record.body?.error ?? ''), /write allowance/, JSON.stringify(record.body));
    const comment = await call(world.app, 'POST', '/api/proxy/issues/LIN-9/comments', { headers: as(token), body: { body: 'x' } });
    assert.equal(comment.status, 403);
    assert.equal(comment.body.error, "This stage's write allowance (none) does not permit createComment.");
    assert.deepEqual(calls.createComment, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Creating a ticket: only as a child of the ticket, in each provider's own child form
// ─────────────────────────────────────────────────────────────────────────────

/** A proxy app whose token is a ticket-bound Copy on `target`, over `provider`. */
function boundApp(provider, target) {
  const identity = { tokenId: 't1', urlKey: ACME, label: 'prompt-proxy', scope: 'readWrite', createdBy: 'u1', grants: [], workspaceId: 'ws-acme', writes: 'work', writesTarget: target, origin: 'person' };
  return buildApp({ proxyTokenStore: { ...BASE_DEPS().proxyTokenStore, validateToken: async () => identity }, provider });
}

describe('LIN-4673: a Linear-shaped Copy creates only children of its ticket (parentId)', () => {
  test('parentId = the ticket\'s id creates; another parent, no parent or a project alone is 403, and nothing is created', async () => {
    const { provider, calls } = linearProvider();
    const app = boundApp(provider, 'LIN-9');
    const child = await call(app, 'POST', '/api/proxy/issues', { body: { teamId: 'LIN', title: 'child', parentId: U9 } });
    assert.equal(child.status, 201, JSON.stringify(child.body));
    assert.equal(calls.createIssue.length, 1);
    assert.equal(calls.createIssue[0].parentId, U9);
    for (const body of [
      { teamId: 'LIN', title: 'other parent', parentId: U10 },
      { teamId: 'LIN', title: 'no parent' },
      { teamId: 'LIN', title: 'project alone', projectId: '22222222-2222-4222-8222-222222222222' }
    ]) {
      const res = await call(app, 'POST', '/api/proxy/issues', { body });
      assert.equal(res.status, 403, `${body.title}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, "A copied prompt's token may create a ticket only as a child of LIN-9: send parentId as LIN-9's id.");
      assert.equal(res.body.code, 'COPY_CREATE_OUTSIDE_TICKET');
    }
    assert.equal(calls.createIssue.length, 1, 'only the child was created');
  });

  test('a non-UUID parentId is the provider contract\'s own 400, before the child check', async () => {
    const { provider } = linearProvider();
    const res = await call(boundApp(provider, 'LIN-9'), 'POST', '/api/proxy/issues', { body: { teamId: 'LIN', title: 'x', parentId: 'LIN-9' } });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error, 'parentId must be a UUID');
  });

  test('an unrestricted token still creates with no parent (dispatched runs and ticketless Copies unchanged)', async () => {
    const { provider, calls } = linearProvider();
    const identity = { tokenId: 't1', urlKey: ACME, label: 'stage', scope: 'readWrite', createdBy: 'u1', writes: 'work', writesTarget: null, origin: 'dispatch', passId: 'run-1' };
    const app = buildApp({ proxyTokenStore: { ...BASE_DEPS().proxyTokenStore, validateToken: async () => identity }, provider });
    const res = await call(app, 'POST', '/api/proxy/issues', { body: { teamId: 'LIN', title: 'free' } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(calls.createIssue.length, 1);
  });
});

describe('LIN-4673: a Jira-shaped Copy creates only under its epic (projectId, review finding-2024f296)', () => {
  /** Jira's write contract: `projectId` is the epic (an issue), and there is no `parentId`. */
  function jiraProvider() {
    const ids = { 'PROJ-12': '10012', '10012': '10012', 'PROJ-13': '10013', '10013': '10013' };
    const created = [];
    const base = makeFakeProvider();
    return {
      created,
      provider: {
        ...base,
        name: 'jira',
        createFields: () => ['title', 'description', 'teamId'],
        apiWriteFields: () => ['title', 'description', 'teamId', 'projectId'],
        fetchProjectsList: async () => ([{ id: '10012', name: 'Epic Twelve' }, { id: '10013', name: 'Epic Thirteen' }]),
        issueWriteGuard: async (_token, id) => (ids[id] ? { id: ids[id], identifier: id, trashed: false, team: { id: 'PROJ' } } : null),
        createIssue: async (_token, input) => { created.push(input); return { issue: { id: '10020', identifier: 'PROJ-20' }, success: true }; }
      }
    };
  }

  test('under epic X (by its id or its name) creates; another epic or none is 403; parentId is the provider\'s own 400', async () => {
    const { provider, created } = jiraProvider();
    const app = boundApp(provider, 'PROJ-12');
    for (const projectId of ['10012', 'Epic Twelve']) {
      const ok = await call(app, 'POST', '/api/proxy/issues', { body: { teamId: 'LIN', title: 'story', projectId } });
      assert.equal(ok.status, 201, `${projectId}: ${JSON.stringify(ok.body)}`);
    }
    assert.deepEqual(created.map(c => c.projectId), ['10012', '10012']);
    for (const body of [{ teamId: 'LIN', title: 'other epic', projectId: '10013' }, { teamId: 'LIN', title: 'no epic' }]) {
      const res = await call(app, 'POST', '/api/proxy/issues', { body });
      assert.equal(res.status, 403, `${body.title}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error, "A copied prompt's token may create a ticket only as a child of PROJ-12: send projectId as PROJ-12's id.");
    }
    const parent = await call(app, 'POST', '/api/proxy/issues', { body: { teamId: 'LIN', title: 'x', parentId: '10012' } });
    assert.equal(parent.status, 400, JSON.stringify(parent.body));
    assert.equal(parent.body.error, 'parentId is not supported by this provider');
    assert.equal(created.length, 2, 'only the two stories under epic X were created');
  });
});

describe('LIN-4673: a provider with no child form (GitHub-shaped) refuses a Copy create', () => {
  test('a create is 403 and says there is no child form', async () => {
    const base = makeFakeProvider();
    const created = [];
    const provider = {
      ...base,
      createFields: () => ['title', 'description'],
      apiWriteFields: () => ['title', 'description'],
      issueWriteGuard: async () => ({ id: '12', trashed: false, team: { id: 'repo' } }),
      createIssue: async (_token, input) => { created.push(input); return { issue: { id: '13' }, success: true }; }
    };
    const res = await call(boundApp(provider, '#12'), 'POST', '/api/proxy/issues', { body: { title: 'x' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /this provider has no child form/);
    assert.deepEqual(created, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. The agent is told
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4673: the instructions page names the ticket a Copy token is held to', () => {
  test('a ticket-bound token reads its ticket and the writes closed to it; a dispatched work token reads the catalog unchanged', () => {
    const plain = buildInstructions({ baseUrl: 'https://h', scope: 'readWrite' });
    assert.equal(buildInstructions({ baseUrl: 'https://h', scope: 'readWrite', writes: 'work', writesTarget: null }), plain);
    const bound = buildInstructions({ baseUrl: 'https://h', scope: 'readWrite', writes: 'work', writesTarget: 'LIN-9' });
    assert.match(bound, /Your stage write allowance: work, held to ticket LIN-9\. You may write to LIN-9 only, create a ticket only as its child, and write records\. The proxy refuses any other write with a 403 that names it/);
    // The open operations live once (TICKET_BOUND_OPS); the page names the allowance and never lists them.
    for (const op of ['deleteComment', 'updateComment', 'deleteRelation']) assert.doesNotMatch(bound.split('\n## ')[0], new RegExp(op));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. The client sends what the page knows
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4673: the task page binds a Copy to its prompt\'s ticket (copyBindingOf)', () => {
  const opened = { identifier: 'LIN-1' };

  test('a template prompt is for the opened task, under its template label', () => {
    assert.deepEqual(copyBindingOf({ label: 'plan', name: 'Plan', raw: 'x' }, opened), { ticket: 'LIN-1', kind: 'plan' });
  });

  test('a prompt Harbour wrote for a subtask is for that subtask, under the stage it names', () => {
    const result = { label: '__ai__', raw: 'x', target: { identifier: 'LIN-7', kind: 'research', deferredVia: ['LIN-1'] } };
    assert.deepEqual(copyBindingOf(result, opened), { ticket: 'LIN-7', kind: 'research' });
  });

  test('an AI prompt with no stage on its target sends no kind (the server reads it as work)', () => {
    assert.deepEqual(copyBindingOf({ label: '__ai__', raw: 'x', target: { identifier: 'LIN-1' } }, opened), { ticket: 'LIN-1', kind: null });
  });

  test('an entry kind wins over its label', () => {
    assert.deepEqual(copyBindingOf({ label: 'x', kind: 'look-into', raw: 'x' }, opened), { ticket: 'LIN-1', kind: 'look-into' });
  });
});

// The toggle-path mint body (public/common.js, a classic script) is pinned in the classic suite that already loads it:
// tests/unit/lin-2944-p3-proxy-toggle-post.test.js (the classic-loader census ratchet).
