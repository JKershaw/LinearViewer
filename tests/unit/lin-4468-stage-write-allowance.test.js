// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4468 (piece 4 of LIN-4448, behaviour D): the proxy refuses a stage's writes outside its
 * allowance. A reading stage cannot make a tracker write it is not allowed to make.
 *
 * Two enforcement points share one table (lib/stage-writes.js):
 *   1. the route-level gate (lib/stage-write-gate.js) names each mount's operation and refuses a
 *      stamped token whose allowance does not list it, before any provider read;
 *   2. the ticket match (routes/proxy-writes.js guardTarget), after the provider read, refuses a
 *      restricted stamp a write to any ticket but its one target.
 *
 * Covered here:
 *   - the table, as plain data (every writes value x every operation);
 *   - the stamp through the token store (mint, exchange, validate), with a REAL ProxyTokenStore;
 *   - the census of every proxy write route: classified, and carrying the gate it claims;
 *   - over HTTP, a `none` token is refused by every write mount, and one-comment / ticket-fields
 *     tokens are held to their operation and their ticket, in each identifier form.
 *
 * The broker refire witness (a `none` row's re-minted token refused a comment) lives beside the
 * broker tests, in tests/unit/lin-3135-broker-refire-declared.test.js; every mint origin stamping a
 * restricted stage is World S of tests/unit/dispatch-entrance-mint-sweep.test.js.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { ProxyTokenStore } from '../../lib/proxy-tokens.js';
import { provisionBootstrapToken, buildProxyContextPreamble } from '../../lib/proxy-preamble.js';
import {
  WRITES,
  STAGE_WRITE_OPS,
  TICKET_BOUND_OPS,
  TICKET_FIELDS_UPDATE,
  ISSUE_PATCH_FIELDS,
  stageWriteAllows,
  normalizeWritesStamp,
  isRestrictedStamp,
  sameTicketKey,
  stampMintOptions,
  isStageRunToken
} from '../../lib/stage-writes.js';
import { requireWriteScope, requireStageWrite } from '../../lib/stage-write-gate.js';
import { createProxyRoutes } from '../../routes/proxy.js';
import { SPEC_OPERATIONS } from '../../routes/proxy-writes.js';
import { BASE_DEPS, buildApp, call, makeFakeProvider, ACME } from './lib/proxy-fake-deps.js';
import { enumerateRoutes, PROXY_ALLOWED_LAYERS } from './lib/entrance-route-sweep.js';
import { buildInstructions } from '../../lib/proxy-instructions.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ─────────────────────────────────────────────────────────────────────────────
// 1. The table, as plain data
// ─────────────────────────────────────────────────────────────────────────────

describe('LIN-4468 — the allowance table (lib/stage-writes.js)', () => {
  test('every SPEC operation name is a known write operation, and the list has no duplicates', () => {
    assert.ok(SPEC_OPERATIONS.length > 0, 'SPEC names operations');
    for (const op of SPEC_OPERATIONS) assert.ok(STAGE_WRITE_OPS.includes(op), `${op} is classified`);
    assert.equal(new Set(STAGE_WRITE_OPS).size, STAGE_WRITE_OPS.length);
  });

  // LIN-4493: recordWrite is the one operation every stamp may perform (any actor may write any record kind).
  test('none refuses every ticket operation, and allows only recordWrite (LIN-4493)', () => {
    for (const op of STAGE_WRITE_OPS) assert.equal(stageWriteAllows('none', op), op === 'recordWrite', `none ${op}`);
  });

  for (const writes of ['one-comment', 'blind-comment']) {
    test(`${writes} allows recordWrite and nothing else: it posts no comment (LIN-4533)`, () => {
      for (const op of STAGE_WRITE_OPS) {
        assert.equal(stageWriteAllows(writes, op), op === 'recordWrite', `${writes} ${op}`);
      }
    });
  }

  test('ticket-fields allows the triage operations, and no comment, description, create or relation write (LIN-4533)', () => {
    const allowed = ['updateIssue', 'addLabel', 'removeLabel', 'recordWrite'];
    for (const op of STAGE_WRITE_OPS) {
      assert.equal(stageWriteAllows('ticket-fields', op), allowed.includes(op), `ticket-fields ${op}`);
    }
  });

  test('ticket-fields may set only state, project and priority on an issue update', () => {
    assert.deepEqual([...TICKET_FIELDS_UPDATE].sort(), ['priority', 'priorityLevel', 'projectId', 'stateId']);
    for (const field of TICKET_FIELDS_UPDATE) {
      assert.equal(stageWriteAllows('ticket-fields', 'updateIssue', { fields: [field] }), true, field);
    }
    for (const field of ['description', 'title', 'assigneeId', 'parentId', 'cycleId']) {
      assert.equal(stageWriteAllows('ticket-fields', 'updateIssue', { fields: [field] }), false, field);
    }
    assert.equal(stageWriteAllows('ticket-fields', 'updateIssue', { fields: ['stateId', 'description'] }), false, 'a mixed body is refused whole');
  });

  test('work and an unstamped token keep today\'s behaviour: every operation', () => {
    for (const op of STAGE_WRITE_OPS) {
      assert.equal(stageWriteAllows(WRITES.WORK, op), true, `work ${op}`);
      assert.equal(stageWriteAllows(null, op), true, `unstamped ${op}`);
      assert.equal(stageWriteAllows(undefined, op), true, `undefined ${op}`);
    }
  });

  // LIN-4533: the work stamp is shared by every dispatched run, so the one comment it may not post is a stage run's: a
  // dispatch token that names its run. A person's token, and a dispatch token with no run, keep it.
  test('LIN-4533: a stage run\'s work token posts no comment; every other operation it keeps; a person or runless token keeps the comment', () => {
    const run = { origin: 'dispatch', passId: 'run-1' };
    assert.equal(isStageRunToken(run), true);
    assert.equal(stageWriteAllows(WRITES.WORK, 'createComment', run), false, 'a run posts no comment');
    assert.equal(stageWriteAllows(WRITES.WORK, 'updateIssue', { ...run, fields: ['title'] }), true, 'a run keeps every other operation');
    assert.equal(stageWriteAllows(WRITES.WORK, 'createComment', { origin: 'person', passId: null }), true, 'a person comments');
    assert.equal(stageWriteAllows(WRITES.WORK, 'createComment', { origin: 'dispatch', passId: null }), true, 'a dispatch token with no run keeps the comment');
    assert.equal(stageWriteAllows(null, 'createComment', run), true, 'an unstamped token is unrestricted');
    assert.equal(isStageRunToken({ origin: 'dispatch', passId: '' }), false);
  });

  // LIN-4533 (finding f24adf95): the text a work stage reads says write records, never comment. The stamp refuses the
  // comment (above); the words must not invite it.
  test('LIN-4533: the work-stage preamble asks for no tracker comment', () => {
    const text = buildProxyContextPreamble({ baseUrl: 'https://host', token: 'T', issueIdentifier: 'LIN-42', writes: 'work', passId: 'run-1' });
    assert.doesNotMatch(text, /open PRs, comment|status, comments, labels|post (?:a|the|its|your) (?:closing )?comment/i);
    assert.match(text, /write records/);
  });

  test('a stamp outside WRITES_VALUES fails closed to none, including prototype names', () => {
    assert.equal(normalizeWritesStamp('bogus'), WRITES.NONE);
    assert.equal(normalizeWritesStamp('constructor'), WRITES.NONE);
    assert.equal(normalizeWritesStamp(42), WRITES.NONE);
    assert.equal(normalizeWritesStamp(null), null);
    assert.equal(normalizeWritesStamp(undefined), null);
    for (const op of STAGE_WRITE_OPS) assert.equal(stageWriteAllows('constructor', op), op === 'recordWrite', `unknown ${op}`);
  });

  test('only a stamp other than unstamped and work narrows anything', () => {
    assert.equal(isRestrictedStamp(null), false);
    assert.equal(isRestrictedStamp('work'), false);
    for (const writes of ['none', 'one-comment', 'blind-comment', 'ticket-fields', 'bogus']) {
      assert.equal(isRestrictedStamp(writes), true, writes);
    }
  });

  test('ticket identity compares case-insensitively and trims; a non-string or empty reference never matches', () => {
    assert.equal(sameTicketKey('LIN-9', 'lin-9'), true);
    assert.equal(sameTicketKey(' LIN-9 ', 'LIN-9'), true);
    assert.equal(sameTicketKey('LIN-9', 'LIN-10'), false);
    assert.equal(sameTicketKey('', ''), false);
    assert.equal(sameTicketKey(undefined, 'LIN-9'), false);
    assert.equal(sameTicketKey('LIN-9', null), false);
  });

  test('a mint stamp adds nothing for an unrestricted stamp, and both keys for a restricted one', () => {
    assert.deepEqual(stampMintOptions(null, 'LIN-9'), {});
    assert.deepEqual(stampMintOptions('work', 'LIN-9'), {});
    assert.deepEqual(stampMintOptions('none', 'LIN-9'), { writes: 'none', writesTarget: 'LIN-9' });
    assert.deepEqual(stampMintOptions('one-comment', undefined), { writes: 'one-comment', writesTarget: null });
  });

  test('the gates refuse an operation they do not know, at mount', () => {
    assert.throws(() => requireWriteScope('dsipatch'), /unknown write operation "dsipatch"/);
    assert.throws(() => requireStageWrite(undefined), /unknown write operation/);
    assert.equal(typeof requireWriteScope('createComment'), 'function');
    assert.equal(requireWriteScope('createComment').name, 'requireWriteScope:createComment');
    assert.equal(requireStageWrite('runnerTake').name, 'requireStageWrite:runnerTake');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The stamp through the token store (a REAL ProxyTokenStore)
// ─────────────────────────────────────────────────────────────────────────────

function createMockCollection() {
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
    async deleteOne(query) {
      const idx = docs.findIndex(d => matches(d, query));
      if (idx === -1) return { deletedCount: 0 };
      docs.splice(idx, 1);
      return { deletedCount: 1 };
    },
    async deleteMany() { return { deletedCount: 0 }; },
    find() { return { toArray: async () => [...docs] }; },
    async countDocuments() { return docs.length; }
  };
}

function newStore() {
  const collection = createMockCollection();
  const store = new ProxyTokenStore({ collection });
  return { store, collection };
}

describe('LIN-4468 — the stamp is minted, exchanged and validated (ProxyTokenStore)', () => {
  test('an unstamped mint validates with writes and writesTarget both null (unrestricted, as before)', async () => {
    const { store } = newStore();
    const { token } = await store.createToken(ACME, { label: 'plain', scope: 'readWrite' });
    const doc = await store.validateToken(token);
    assert.equal(doc.writes, null);
    assert.equal(doc.writesTarget, null);
  });

  test('a stamped mint carries its allowance and its one ticket onto the validated identity', async () => {
    const { store } = newStore();
    const { token } = await store.createToken(ACME, { label: 'stage', scope: 'readWrite', writes: 'one-comment', writesTarget: 'LIN-9' });
    const doc = await store.validateToken(token);
    assert.equal(doc.writes, 'one-comment');
    assert.equal(doc.writesTarget, 'LIN-9');
  });

  test('an unknown stamp is stored as none, never widened', async () => {
    const { store } = newStore();
    const { token } = await store.createToken(ACME, { label: 'stage', scope: 'readWrite', writes: 'everything' });
    assert.equal((await store.validateToken(token)).writes, 'none');
  });

  test('the exchange copies the bootstrap\'s stamp verbatim onto the working token', async () => {
    const { store } = newStore();
    const { token: bootstrap } = await store.createToken(ACME, {
      kind: 'bootstrap', scope: 'readWrite', label: 'handoff', createdBy: 'u1', writes: 'ticket-fields', writesTarget: 'LIN-9'
    });
    const working = await store.exchangeBootstrapToken(bootstrap);
    assert.ok(working?.token, 'the bootstrap exchanges');
    const doc = await store.validateToken(working.token);
    assert.equal(doc.writes, 'ticket-fields');
    assert.equal(doc.writesTarget, 'LIN-9');
  });

  test('a grant-bearing bootstrap carries its stamp through mintGrantBootstrap and the exchange', async () => {
    const { store } = newStore();
    store.setOwnerCheck(async () => ({ status: 'owner' }));
    const minted = await store.mintGrantBootstrap({
      urlKey: ACME, workspaceId: 'ws-acme', ownerAccountId: 'u1', grants: ['dispatch'], label: 'declared',
      writes: 'none', writesTarget: 'LIN-9'
    });
    const working = await store.exchangeBootstrapToken(minted.token);
    assert.ok(working?.token, 'the grant bootstrap exchanges');
    const doc = await store.validateToken(working.token);
    assert.equal(doc.writes, 'none');
    assert.equal(doc.writesTarget, 'LIN-9');
    assert.deepEqual(doc.grants, ['dispatch']);
  });

  test('the mint helper forwards a restricted stamp to createToken, and none for an unrestricted one', async () => {
    const seen = [];
    const proxyTokenStore = {
      createToken: async (urlKey, opts) => { seen.push(opts); return { token: 'tok', expiresAt: null }; }
    };
    await provisionBootstrapToken({ proxyTokenStore, urlKey: ACME, baseUrl: 'https://h', createdBy: 'u1', writes: 'one-comment', writesTarget: 'LIN-9' });
    await provisionBootstrapToken({ proxyTokenStore, urlKey: ACME, baseUrl: 'https://h', createdBy: 'u1', writes: 'work', writesTarget: 'LIN-9' });
    assert.equal(seen[0].writes, 'one-comment');
    assert.equal(seen[0].writesTarget, 'LIN-9');
    assert.equal('writes' in seen[1], false, 'a work stamp leaves the mint shape untouched');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. The route census: every proxy write route is classified, and carries its claimed gate
// ─────────────────────────────────────────────────────────────────────────────

const WRITE_VERBS = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * The census. Each write route is one of:
 *   scoped          the readWrite scope gate names its operation: requireWriteScope:<op>
 *   gated           a grant-gated write, the stage allowance named: requireStageWrite:<op>
 *   not-ticket      a write that is not a tracker write, with the reason (no stage gate)
 *   exempt          authenticated by something other than a proxy bearer, with the reason
 *   session         a session-authenticated route, never reached by a proxy bearer
 *
 * LIN-4673: each ticket write (routes/proxy-writes.js) also says how it is tied to a ticket (`tie`):
 *   guard-target    the route reads the ticket it writes to and compares it with the token's target (`guardTarget`)
 *   create-parent   a create: the parent it names must be the target (`refusedByCopyParent`)
 *   by-id           keyed on another object's own id (a comment, a relation); the route never reads a ticket
 * A ticket-bound Copy token (lib/stage-writes.js TICKET_BOUND_OPS) may not hold a `by-id` operation, and the loop
 * below sends every tied row at another ticket, so a row whose claim is wrong fails on what the route does.
 */
const CENSUS = [
  // Ticket writes (routes/proxy-writes.js; SPEC keys)
  { m: 'POST', p: '/api/proxy/issues', kind: 'scoped', op: 'createIssue', tie: 'create-parent' },
  { m: 'PATCH', p: '/api/proxy/issues/:issueId', kind: 'scoped', op: 'updateIssue', tie: 'guard-target' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/description/append', kind: 'scoped', op: 'appendDescription', tie: 'guard-target' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/description/replace', kind: 'scoped', op: 'replaceDescription', tie: 'guard-target' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/comments', kind: 'scoped', op: 'createComment', tie: 'guard-target' },
  { m: 'POST', p: '/api/proxy/comments/:issueId', kind: 'scoped', op: 'createComment', tie: 'guard-target' },
  { m: 'DELETE', p: '/api/proxy/issues/:issueId/comments/:commentId', kind: 'scoped', op: 'deleteComment', tie: 'by-id' },
  { m: 'PATCH', p: '/api/proxy/issues/:issueId/comments/:commentId', kind: 'scoped', op: 'updateComment', tie: 'by-id' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/attachments', kind: 'scoped', op: 'attachment', tie: 'guard-target' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/relations', kind: 'scoped', op: 'createRelation', tie: 'guard-target' },
  { m: 'DELETE', p: '/api/proxy/issues/:issueId/relations/:relationId', kind: 'scoped', op: 'deleteRelation', tie: 'by-id' },
  { m: 'POST', p: '/api/proxy/issues/:issueId/labels', kind: 'scoped', op: 'addLabel', tie: 'guard-target' },
  { m: 'DELETE', p: '/api/proxy/issues/:issueId/labels/:labelId', kind: 'scoped', op: 'removeLabel', tie: 'guard-target' },
  // LIN-3092: a label catalog write names no ticket at all ('repo-wide'), so like a by-id write a Copy may not hold it.
  { m: 'POST', p: '/api/proxy/labels', kind: 'scoped', op: 'createLabel', tie: 'repo-wide' },
  // Agent status, halt, model routing, kickoff, dispatch
  { m: 'POST', p: '/api/proxy/agent/status', kind: 'scoped', op: 'agentStatus' },
  { m: 'POST', p: '/api/proxy/foreman/status', kind: 'scoped', op: 'agentStatus' },
  { m: 'POST', p: '/api/proxy/dispatch/halt', kind: 'scoped', op: 'haltSet' },
  { m: 'DELETE', p: '/api/proxy/dispatch/halt', kind: 'scoped', op: 'haltClear' },
  { m: 'POST', p: '/api/proxy/model-routing/jobs/:jobId', kind: 'scoped', op: 'modelRouting' },
  { m: 'POST', p: '/api/proxy/model-routing/groups/:group', kind: 'scoped', op: 'modelRouting' },
  { m: 'POST', p: '/api/proxy/model-routing/presets/:presetId/apply', kind: 'scoped', op: 'modelRouting' },
  { m: 'POST', p: '/api/proxy/model-routing/log/:entryId/undo', kind: 'scoped', op: 'modelRouting' },
  { m: 'POST', p: '/api/proxy/autopilot/kickoff', kind: 'scoped', op: 'kickoff' },
  { m: 'POST', p: '/api/proxy/dispatch', kind: 'scoped', op: 'dispatch' },
  { m: 'POST', p: '/api/proxy/recommend-and-dispatch', kind: 'scoped', op: 'dispatch' },
  { m: 'POST', p: '/api/proxy/periodicals/:id/mint', kind: 'scoped', op: 'periodicalMint' },
  // LIN-4493: the records routes (routes/proxy-records.js). Any actor may write any kind, so every stamp is allowed.
  { m: 'POST', p: '/api/proxy/records', kind: 'scoped', op: 'recordWrite' },
  { m: 'POST', p: '/api/proxy/records/:id/revise', kind: 'scoped', op: 'recordWrite' },
  { m: 'POST', p: '/api/proxy/records/:id/end', kind: 'scoped', op: 'recordWrite' },
  { m: 'POST', p: '/api/proxy/records/:id/link', kind: 'scoped', op: 'recordWrite' },
  // Runner writes: grant-gated at the mount, the stage allowance named on each route
  { m: 'POST', p: '/api/proxy/runner/heartbeat', kind: 'gated', op: 'runnerHeartbeat' },
  { m: 'POST', p: '/api/proxy/runner/take/:id', kind: 'gated', op: 'runnerTake' },
  { m: 'POST', p: '/api/proxy/runner/feedback/:id', kind: 'gated', op: 'runnerFeedback' },
  { m: 'POST', p: '/api/proxy/runner/usage/:id', kind: 'gated', op: 'runnerUsage' },
  // Not tracker writes
  // (LIN-4537 retired POST /api/proxy/recap/:identifier and POST /api/proxy/brief/:identifier, and their rows.)
  { m: 'POST', p: '/api/proxy/flight-companion/turn', kind: 'not-ticket', reason: 'a chat turn that returns a proposal; a proposal is not a write (routes/proxy-flight-companion.js)' },
  // Exempt and session-authenticated
  { m: 'POST', p: '/api/proxy/token', kind: 'exempt', reason: 'exchanges a bootstrap for a working token; authenticates by the bootstrap, not a proxy bearer' },
  { m: 'POST', p: '/workspace/:urlKey/api/proxy/tokens', kind: 'session', reason: 'Settings token mint, session-authenticated (workspaceFromUrl)' },
  { m: 'DELETE', p: '/workspace/:urlKey/api/proxy/tokens/:tokenId', kind: 'session', reason: 'Settings token revoke, session-authenticated (workspaceFromUrl)' }
];

/**
 * The census verdicts for a list of routes. Pure, so a planted route can be judged the same way.
 * @returns {string[]} violations; empty when the census holds
 */
function censusViolations(routes, census = CENSUS) {
  const violations = [];
  const writes = routes.filter(r => WRITE_VERBS.includes(r.method));
  const rowOf = (r) => census.find(c => c.m === r.method && c.p === r.path);
  for (const r of writes) {
    const row = rowOf(r);
    if (!row) { violations.push(`unclassified: ${r.method} ${r.path} (${r.chain.join(' > ')})`); continue; }
    if (row.kind === 'scoped' && !r.chain.includes(`requireWriteScope:${row.op}`)) {
      violations.push(`scoped without requireWriteScope:${row.op}: ${r.method} ${r.path}`);
    }
    if (row.kind === 'gated' && !r.chain.includes(`requireStageWrite:${row.op}`)) {
      violations.push(`gated without requireStageWrite:${row.op}: ${r.method} ${r.path}`);
    }
    if (row.kind === 'not-ticket' || row.kind === 'exempt' || row.kind === 'session') {
      const gated = r.chain.some(n => n.startsWith('requireWriteScope') || n.startsWith('requireStageWrite'));
      if (gated) violations.push(`${row.kind} route carries a stage gate: ${r.method} ${r.path}`);
    }
  }
  for (const c of census) {
    if (!writes.some(r => r.method === c.m && r.path === c.p)) violations.push(`stale census row: ${c.m} ${c.p}`);
  }
  return violations;
}

/** Every proxy route with its middleware names, from the shared walker (path-scoped layers audited once there). */
function proxyRoutes() {
  return enumerateRoutes(createProxyRoutes(BASE_DEPS()), { allowedLayers: PROXY_ALLOWED_LAYERS, withChain: true });
}

describe('LIN-4468 — route census: every proxy write route is classified and carries its gate', () => {
  test('the live router matches the census: no unclassified, no stale row, every gate present', () => {
    assert.deepEqual(censusViolations(proxyRoutes()), []);
  });

  test('every operation the census names is a known write operation, and each one is used', () => {
    const used = new Set(CENSUS.filter(c => c.op).map(c => c.op));
    for (const op of used) assert.ok(STAGE_WRITE_OPS.includes(op), `${op} is known`);
    for (const op of STAGE_WRITE_OPS) assert.ok(used.has(op), `${op} is mounted somewhere`);
  });

  test('mutation: a new ungated write route is unclassified', () => {
    const routes = [...proxyRoutes(), { method: 'POST', path: '/api/proxy/new-write', chain: ['authenticateProxyToken', '<anonymous>'] }];
    assert.deepEqual(censusViolations(routes), ['unclassified: POST /api/proxy/new-write (authenticateProxyToken > <anonymous>)']);
  });

  test('mutation: a route classified as scoped that lost its gate fails the census', () => {
    const routes = proxyRoutes().map(r => (r.method === 'POST' && r.path === '/api/proxy/dispatch'
      ? { ...r, chain: r.chain.filter(n => n !== 'requireWriteScope:dispatch') }
      : r));
    assert.ok(censusViolations(routes).includes('scoped without requireWriteScope:dispatch: POST /api/proxy/dispatch'));
  });

  test('mutation: a runner write that lost its stage gate fails the census', () => {
    const routes = proxyRoutes().map(r => (r.path === '/api/proxy/runner/take/:id'
      ? { ...r, chain: r.chain.filter(n => !n.startsWith('requireStageWrite')) }
      : r));
    assert.ok(censusViolations(routes).some(v => v.startsWith('gated without requireStageWrite:runnerTake')));
  });

  test('mutation: a not-ticket write that carries a stage gate fails the census', () => {
    // LIN-4537: planted on flight-companion/turn, the not-ticket row left once POST /brief was retired.
    const routes = proxyRoutes().map(r => (r.method === 'POST' && r.path === '/api/proxy/flight-companion/turn'
      ? { ...r, chain: [...r.chain, 'requireWriteScope:createComment'] }
      : r));
    assert.ok(censusViolations(routes).includes('not-ticket route carries a stage gate: POST /api/proxy/flight-companion/turn'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Over HTTP: the allowance refuses the write, and the ticket match holds
// ─────────────────────────────────────────────────────────────────────────────

const UUID_OF = { 'LIN-9': 'uuid-9', 'uuid-9': 'uuid-9', 'LIN-10': 'uuid-10', 'uuid-10': 'uuid-10' };
// A label id in UUID form: the label resolver passes a UUID through, where a bare name would need the provider's label list.
const LABEL_ID = '6f1c2a3e-4b5d-4e6f-8a9b-0c1d2e3f4a5b';

/**
 * A provider whose ticket resolution is real enough to test the match: an identifier and its UUID
 * resolve to one id, another ticket to another. Records every write it is asked to make.
 */
function targetProvider() {
  const calls = { createComment: [], updateIssue: [], createIssue: [], updateIssueLabels: [], createRelation: [] };
  const base = makeFakeProvider();
  const key = (id) => (/^LIN-/i.test(id) ? id.toUpperCase() : id.toLowerCase());
  return {
    calls,
    provider: {
      ...base,
      issueWriteGuard: async (_token, id) => {
        const uuid = UUID_OF[key(id)];
        return uuid ? { id: uuid, trashed: false, team: { id: 't1' } } : null;
      },
      // LIN-4673: the description and label reads resolve the ticket too, so the census loop reaches the ticket match.
      issueDescription: async (_token, id) => {
        const uuid = UUID_OF[key(id)];
        return uuid ? { id: uuid, description: 'old text', trashed: false, team: { id: 't1' } } : null;
      },
      issueLabels: async (_token, id) => {
        const uuid = UUID_OF[key(id)];
        return uuid ? { id: uuid, trashed: false, labels: { nodes: [] } } : null;
      },
      createComment: async (_token, issueId, body) => {
        calls.createComment.push(issueId);
        return { success: true, comment: { id: 'c1', body, createdAt: new Date().toISOString(), user: { name: 'Fake' } } };
      },
      updateIssue: async (_token, issueId, input) => { calls.updateIssue.push({ issueId, input }); return { issue: { id: 'i1' }, success: true }; },
      createIssue: async (_token, input) => { calls.createIssue.push(input); return { issue: { id: 'new1', identifier: 'LIN-2' }, success: true }; },
      updateIssueLabels: async (_token, issueId, labelIds) => { calls.updateIssueLabels.push({ issueId, labelIds }); return { issue: { id: 'i1', labels: { nodes: [] } }, success: true }; },
      createRelation: async (_token, issueId, opts) => { calls.createRelation.push({ issueId, opts }); return { id: 'r1' }; }
    }
  };
}

/** An app whose proxy token resolves to the given stamp, on the given provider. */
function stageApp({ writes, writesTarget, scope = 'readWrite', grants = ['take', 'dispatch'], origin, passId } = {}) {
  const { provider, calls } = targetProvider();
  const identity = { tokenId: 't1', urlKey: ACME, label: 'stage', scope, createdBy: 'u1', grants, workspaceId: 'ws-acme', writes, writesTarget, origin, passId };
  const proxyTokenStore = { ...BASE_DEPS().proxyTokenStore, validateToken: async () => identity };
  return { app: buildApp({ proxyTokenStore, provider }), calls };
}

/** A concrete path for a census route: each parameter filled with a value its handler accepts. */
function fill(path) {
  const values = { issueId: 'LIN-9', commentId: 'c1', relationId: 'r1', labelId: 'l1', decisionId: 'd1', jobId: 'j1',
    group: 'g1', presetId: 'p1', entryId: 'e1', identifier: 'LIN-9', urlKey: ACME, tokenId: 't1' };
  return path.replace(/:(\w+)/g, (_, name) => values[name] ?? crypto.randomUUID());
}

// LIN-4493: recordWrite is allowed to every stamp, so the records routes are tested apart (below), not as refused.
const STAGE_WRITE_ROUTES = CENSUS.filter(c => (c.kind === 'scoped' || c.kind === 'gated') && c.op !== 'recordWrite');

describe('LIN-4468 — over HTTP: a none token is refused by every write mount', () => {
  for (const row of STAGE_WRITE_ROUTES) {
    test(`${row.m} ${row.p} (${row.op}) -> 403 naming the stage's allowance`, async () => {
      const { app, calls } = stageApp({ writes: 'none', writesTarget: 'LIN-9' });
      const res = await call(app, row.m, fill(row.p), { body: { body: 'x', title: 'x', prompt: 'x', labelId: 'l1', teamId: 't1', text: 'x' } });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error, `This stage's write allowance (none) does not permit ${row.op}.`);
      assert.deepEqual(calls.createComment, []);
      assert.deepEqual(calls.updateIssue, []);
      assert.deepEqual(calls.createIssue, []);
    });
  }
});

describe('LIN-4493 — over HTTP: a none token may write a record (recordWrite is allowed to every stamp)', () => {
  for (const row of CENSUS.filter(c => c.op === 'recordWrite')) {
    test(`${row.m} ${row.p} passes the stage gate for a none token`, async () => {
      const { app } = stageApp({ writes: 'none', writesTarget: 'LIN-9' });
      const res = await call(app, row.m, fill(row.p), { body: { kind: 'lesson', says: 'x' } });
      // The gate let it through: the refusal that answers is the writer's (this token carries no origin, so it
      // predates run identity), not the stage allowance's.
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body?.reason, 'predates-run-identity', JSON.stringify(res.body));
    });
  }
});

describe('LIN-4468 — over HTTP: a stage outside its ticket learns nothing from the blind-read check', () => {
  const BLIND = '## Blind read\nVerdict: better. The change gave the parser one owner in `lib/a.js`.\n\nRead: https://github.com/o/r/pull/1 at `abc` against `def`.\n\n### Inside the area, fix-sized\nNone.';

  test('a blind-comment token posting a blind read to another ticket gets the 403 before its comment trail is read', async () => {
    const { provider, calls } = targetProvider();
    const trailReads = [];
    // Another ticket's trail cites a different PR, so an un-gated blind-read check would answer 422 with it.
    provider.fetchIssueComments = async (_token, id) => {
      trailReads.push(id);
      return [{ id: 'k1', body: 'Landing: https://github.com/o/r/pull/99', createdAt: '2026-01-01T00:00:00Z' }];
    };
    const app = stageAppOn(provider, { writes: 'blind-comment', writesTarget: 'LIN-9' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: BLIND } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /does not permit createComment/);
    assert.equal(res.body.expected, undefined, 'no landing PRs of the other ticket in the answer');
    assert.deepEqual(trailReads, [], "the other ticket's comment trail is not read");
    assert.deepEqual(calls.createComment, []);
  });
});

describe('LIN-4468 — over HTTP: one-comment posts no comment, on its ticket or any other (LIN-4533)', () => {
  test('a comment on the stage\'s own ticket is refused by operation, and nothing is written', async () => {
    const { app, calls } = stageApp({ writes: 'one-comment', writesTarget: 'LIN-9' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-9/comments', { body: { body: 'a finding' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /does not permit createComment/);
    assert.deepEqual(calls.createComment, [], 'nothing written');
  });

  test('a comment on another ticket is refused the same way', async () => {
    const { app, calls } = stageApp({ writes: 'one-comment', writesTarget: 'LIN-9' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: 'wrong ticket' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.deepEqual(calls.createComment, [], 'nothing written');
  });

  test('a description edit, a label add and an issue update are refused by operation', async () => {
    const { app, calls } = stageApp({ writes: 'one-comment', writesTarget: 'LIN-9' });
    const description = await call(app, 'POST', '/api/proxy/issues/LIN-9/description/append', { body: { text: 'x' } });
    const label = await call(app, 'POST', '/api/proxy/issues/LIN-9/labels', { body: { labelId: 'l1' } });
    const update = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body: { stateId: 's1' } });
    assert.equal(description.status, 403);
    assert.equal(label.status, 403);
    assert.equal(update.status, 403);
    assert.deepEqual(calls.updateIssue, []);
    assert.deepEqual(calls.updateIssueLabels, []);
  });
});

describe('LIN-4468 — over HTTP: ticket-fields holds the triage PATCH to its fields and ticket', () => {
  test('a PATCH of description is refused, even alongside an allowed field', async () => {
    const { app, calls } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body: { description: 'rewritten', stateId: 's1' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error, "This stage's write allowance (ticket-fields) does not permit updateIssue.");
    assert.deepEqual(calls.updateIssue, []);
  });

  test('a triage PATCH of assigneeId is refused 403 before the UUID check would answer 400', async () => {
    const { app } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body: { assigneeId: 'bob' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
  });

  test('a title, parent or cycle change is refused the same way', async () => {
    const { app } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    for (const body of [{ title: 'renamed' }, { parentId: 'p' }, { cycleId: 'c' }]) {
      const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body });
      assert.equal(res.status, 403, `${Object.keys(body)[0]}: ${JSON.stringify(res.body)}`);
    }
  });

  test('a state change on the stage\'s own ticket passes the gate', async () => {
    const { app } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body: { stateId: 's1' } });
    assert.ok(!(res.status === 403 && /allowance/.test(res.body.error ?? '')), JSON.stringify(res.body));
  });

  test('a label add on another ticket is refused, a label add on its own ticket is allowed', async () => {
    const { app, calls } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    const other = await call(app, 'POST', '/api/proxy/issues/LIN-10/labels', { body: { labelId: LABEL_ID } });
    assert.equal(other.status, 403);
    assert.match(other.body.error, /may write only to LIN-9/);
    const own = await call(app, 'POST', '/api/proxy/issues/LIN-9/labels', { body: { labelId: LABEL_ID } });
    assert.ok(own.status < 300, JSON.stringify(own.body));
    assert.equal(calls.updateIssueLabels.length, 1);
  });

  test('creating an issue and a description append are refused by operation', async () => {
    const { app, calls } = stageApp({ writes: 'ticket-fields', writesTarget: 'LIN-9' });
    const create = await call(app, 'POST', '/api/proxy/issues', { body: { title: 'new', teamId: 't1' } });
    const append = await call(app, 'POST', '/api/proxy/issues/LIN-9/description/append', { body: { text: 'x' } });
    assert.equal(create.status, 403);
    assert.equal(append.status, 403);
    assert.deepEqual(calls.createIssue, []);
  });
});

describe('LIN-4468 — over HTTP: a stamp that is absent, work, or unknown', () => {
  test('an unstamped token writes to any ticket, as before', async () => {
    const { app, calls } = stageApp({});
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: 'anywhere' } });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.deepEqual(calls.createComment, ['LIN-10']);
  });

  test('a work token writes to any ticket and any operation, as before', async () => {
    const { app, calls } = stageApp({ writes: 'work' });
    const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-10', { body: { title: 'renamed' } });
    assert.ok(res.status < 300, JSON.stringify(res.body));
    assert.equal(calls.updateIssue.length, 1);
  });

  test('a stamp outside the vocabulary refuses every write, the way none does', async () => {
    const { app, calls } = stageApp({ writes: 'bogus', writesTarget: 'LIN-9' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-9/comments', { body: { body: 'x' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(res.body.error, "This stage's write allowance (none) does not permit createComment.");
    assert.deepEqual(calls.createComment, []);
  });

  test('LIN-4533: over HTTP, a stage run\'s work token is refused a comment, with its reason, on any ticket', async () => {
    const { app, calls } = stageApp({ writes: 'work', origin: 'dispatch', passId: 'run-1' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: 'report' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /does not permit createComment\. A run posts no tracker comment: its report goes into records/);
    assert.deepEqual(calls.createComment, [], 'nothing written');
    const patched = await call(app, 'PATCH', '/api/proxy/issues/LIN-10', { body: { title: 'renamed' } });
    assert.ok(patched.status < 300, 'the same run keeps its other writes');
  });

  test('LIN-4533: over HTTP, a person\'s work token, and a runless dispatch token, still post a comment', async () => {
    const person = stageApp({ writes: 'work', origin: 'person', passId: null });
    const personRes = await call(person.app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: 'a person writes' } });
    assert.ok(personRes.status < 300, JSON.stringify(personRes.body));
    const runless = stageApp({ writes: 'work', origin: 'dispatch', passId: null });
    const runlessRes = await call(runless.app, 'POST', '/api/proxy/issues/LIN-10/comments', { body: { body: 'a runless dispatch writes' } });
    assert.ok(runlessRes.status < 300, JSON.stringify(runlessRes.body));
    assert.deepEqual(runless.calls.createComment, ['LIN-10']);
  });

  test('a read-scoped token is still refused by the scope gate, whatever its stamp', async () => {
    const { app } = stageApp({ writes: 'work', scope: 'read' });
    const res = await call(app, 'POST', '/api/proxy/issues/LIN-9/comments', { body: { body: 'x' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.error, 'This endpoint requires a read-write token');
  });

  test('a restricted stamp with no ticket refuses every ticket write, and says it names none', async () => {
    const { app, calls } = stageApp({ writes: 'ticket-fields', writesTarget: null });
    const res = await call(app, 'PATCH', '/api/proxy/issues/LIN-9', { body: { stateId: 's1' } });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.match(res.body.error, /names no ticket/);
    assert.deepEqual(calls.updateIssue, []);
  });
});

describe('LIN-4468 — the edges: the PATCH field list and the instructions page', () => {
  const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');

  test('the PATCH handler reads exactly ISSUE_PATCH_FIELDS, so the triage gate sees every field it can write', () => {
    const src = readFileSync(join(REPO, 'routes/proxy-writes.js'), 'utf8');
    const handler = src.slice(src.indexOf("router.patch('/api/proxy/issues/:issueId',"));
    const destructured = /const \{([^}]+)\} = req\.body;/.exec(handler);
    assert.ok(destructured, 'the PATCH handler destructures its body');
    const names = destructured[1].split(',').map(n => n.trim()).filter(Boolean);
    assert.deepEqual([...names].sort(), [...ISSUE_PATCH_FIELDS].sort());
  });

  // LIN-4673: a work token WITH a ticket is a Copy, held to it, and is told so (tests/unit/lin-4673-copy-token-ticket-bound.test.js).
  test('a restricted token is told its allowance under its scope; unstamped and (dispatched, ticketless) work tokens see the catalog unchanged', () => {
    const plain = buildInstructions({ baseUrl: 'https://h', scope: 'readWrite' });
    assert.equal(buildInstructions({ baseUrl: 'https://h', scope: 'readWrite', writes: 'work', writesTarget: null }), plain);
    assert.doesNotMatch(plain, /stage write allowance/);
    const stamped = buildInstructions({ baseUrl: 'https://h', scope: 'readWrite', writes: 'one-comment', writesTarget: 'LIN-9' });
    assert.match(stamped, /Your stage write allowance: one-comment \(ticket LIN-9\)\. The proxy refuses any write the allowance does not list/);
  });

  test('over HTTP, GET /api/proxy/instructions names a none token\'s allowance', async () => {
    const { app } = stageApp({ writes: 'none', writesTarget: 'LIN-9' });
    const res = await call(app, 'GET', '/api/proxy/instructions');
    assert.equal(res.status, 200);
    assert.match(res.body, /Your stage write allowance: none \(ticket LIN-9\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// LIN-4468 review, Finding 3: the Jira and GitHub identifier forms, over HTTP
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A provider whose ticket resolution maps each identifier form to one ticket id, as the real Jira and
 * GitHub issue-write guards do: a Jira key and its numeric id, a GitHub `owner/repo#N`, `#N` and `N`.
 * `aliases` maps every form to the canonical id. An unknown form resolves to nothing.
 */
function formProvider(aliases) {
  const calls = { createComment: [], updateIssue: [] };
  const base = makeFakeProvider();
  return {
    calls,
    provider: {
      ...base,
      issueWriteGuard: async (_token, id) => {
        const canonical = Object.prototype.hasOwnProperty.call(aliases, id) ? aliases[id] : null;
        return canonical ? { id: canonical, trashed: false, team: { id: 't1' } } : null;
      },
      createComment: async (_token, issueId, body) => {
        calls.createComment.push(issueId);
        return { success: true, comment: { id: 'c1', body, createdAt: new Date().toISOString(), user: { name: 'Fake' } } };
      },
      updateIssue: async (_token, issueId) => { calls.updateIssue.push(issueId); return { issue: { id: 'i1' }, success: true }; }
    }
  };
}

/** A proxy app whose token is a one-comment stage on `writesTarget`, over the given provider. */
function stageAppOn(provider, { writes, writesTarget }) {
  const identity = { tokenId: 't1', urlKey: ACME, label: 'stage', scope: 'readWrite', createdBy: 'u1', grants: ['take', 'dispatch'], workspaceId: 'ws-acme', writes, writesTarget };
  const proxyTokenStore = { ...BASE_DEPS().proxyTokenStore, validateToken: async () => identity };
  return buildApp({ proxyTokenStore, provider });
}

describe('LIN-4468 — over HTTP: a Jira-shaped ticket is held to its one ticket, by key and by numeric id', () => {
  const JIRA = { 'PROJ-12': '10012', '10012': '10012', 'PROJ-13': '10013', '10013': '10013' };

  test('the stamped key, and the same issue by its numeric id, are allowed', async () => {
    const { provider, calls } = formProvider(JIRA);
    const app = stageAppOn(provider, { writes: 'ticket-fields', writesTarget: 'PROJ-12' });
    const byKey = await call(app, 'PATCH', '/api/proxy/issues/PROJ-12', { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
    const byId = await call(app, 'PATCH', '/api/proxy/issues/10012', { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
    assert.ok(byKey.status < 300, JSON.stringify(byKey.body));
    assert.ok(byId.status < 300, JSON.stringify(byId.body));
    assert.deepEqual(calls.updateIssue, ['PROJ-12', '10012']);
  });

  test('another Jira ticket, by key or by numeric id, is refused and names the ticket it may write to', async () => {
    const { provider, calls } = formProvider(JIRA);
    const app = stageAppOn(provider, { writes: 'ticket-fields', writesTarget: 'PROJ-12' });
    for (const id of ['PROJ-13', '10013']) {
      const res = await call(app, 'PATCH', `/api/proxy/issues/${id}`, { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
      assert.equal(res.status, 403, `${id}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /may write only to PROJ-12; /, id);
    }
    assert.deepEqual(calls.updateIssue, [], 'nothing written');
  });
});

describe('LIN-4468 — over HTTP: a GitHub-shaped ticket is held to its one ticket, by #N and N', () => {
  // The stamped target is the stored identifier, `owner/repo#N`; the proxy path takes `#N` or `N` (ISSUE_ID_REGEX).
  const GITHUB = { 'owner/repo#12': '12', '#12': '12', '12': '12', '#13': '13', '13': '13' };
  // A `#` in a path segment is percent-encoded, as a client must send it.
  const path = (id) => `/api/proxy/issues/${encodeURIComponent(id)}`;

  test('the stamped owner/repo#N target is resolved, and the same issue as #N or N is allowed', async () => {
    const { provider, calls } = formProvider(GITHUB);
    const app = stageAppOn(provider, { writes: 'ticket-fields', writesTarget: 'owner/repo#12' });
    for (const id of ['#12', '12']) {
      const res = await call(app, 'PATCH', path(id), { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
      assert.ok(res.status < 300, `${id}: ${JSON.stringify(res.body)}`);
    }
    assert.deepEqual(calls.updateIssue, ['#12', '12']);
  });

  test('another GitHub issue, as #N or N, is refused and names the ticket it may write to', async () => {
    const { provider, calls } = formProvider(GITHUB);
    const app = stageAppOn(provider, { writes: 'ticket-fields', writesTarget: 'owner/repo#12' });
    for (const id of ['#13', '13']) {
      const res = await call(app, 'PATCH', path(id), { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
      assert.equal(res.status, 403, `${id}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /may write only to owner\/repo#12; /, id);
    }
    assert.deepEqual(calls.updateIssue, [], 'nothing written');
  });

  test('owner/repo#N is not a path form the proxy accepts: refused at the format check, before any gate or write', async () => {
    const { provider, calls } = formProvider(GITHUB);
    const app = stageAppOn(provider, { writes: 'ticket-fields', writesTarget: 'owner/repo#12' });
    const res = await call(app, 'PATCH', path('owner/repo#13'), { body: { stateId: '11111111-1111-4111-8111-111111111111' } });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.error, 'Invalid issue ID format');
    assert.deepEqual(calls.updateIssue, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// LIN-4673: a ticket-bound Copy token (work + its ticket), against the census
// ─────────────────────────────────────────────────────────────────────────────

const TIED_ROWS = CENSUS.filter(c => c.tie);
// A 1x1 PNG, so the attachment route reaches its ticket check.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
// A body each ticket write accepts, so the request reaches the ticket check rather than a 400.
const TIED_BODY = { body: 'x', block: 'x', oldString: 'old', newString: 'new', image: PNG, relatedIssueId: 'LIN-9', type: 'blocks', labelId: LABEL_ID, stateId: '11111111-1111-4111-8111-111111111111' };

describe('LIN-4673 — the census says how each ticket write is tied to a ticket', () => {
  test('every SPEC operation has a tied census row, and every tie is one of the four', () => {
    for (const op of SPEC_OPERATIONS) assert.ok(TIED_ROWS.some(r => r.op === op), `${op} has a tie`);
    for (const row of TIED_ROWS) assert.ok(['guard-target', 'create-parent', 'by-id', 'repo-wide'].includes(row.tie), `${row.m} ${row.p}`);
  });

  test('a ticket-bound token holds no by-id or repo-wide operation, and every ticket write it holds is tied by a check', () => {
    for (const row of TIED_ROWS) {
      if (row.tie === 'by-id') assert.ok(!TICKET_BOUND_OPS.includes(row.op), `${row.op} is keyed on another id, so a Copy may not hold it`);
      if (row.tie === 'repo-wide') assert.ok(!TICKET_BOUND_OPS.includes(row.op), `${row.op} names no ticket, so a Copy may not hold it`);
    }
    for (const op of TICKET_BOUND_OPS.filter(o => SPEC_OPERATIONS.includes(o))) {
      assert.ok(TIED_ROWS.filter(r => r.op === op).every(r => r.tie !== 'by-id' && r.tie !== 'repo-wide'), op);
    }
  });

  test('the guard-target rows are exactly the routes that call guardTarget (read from the source)', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../routes/proxy-writes.js'), 'utf8');
    const OP_OF_MOUNT = /router\.(post|patch|delete)\((?:\[[^\]]*\]|'[^']*'),\s*\.\.\.writeAuth\('(\w+)'\)/g;
    // A registration runs to the next top-level statement of the factory (another mount, a helper or a doc comment).
    const NEXT = /\n  (?:router\.|\/\*\*|\/\/|async function |function |const )/g;
    const span = (at) => { NEXT.lastIndex = at + 1; const m = NEXT.exec(src); return src.slice(at, m ? m.index : src.length); };
    // The helpers that reach guardTarget (editDescription, changeLabels...), found by name, to a fixed point.
    const helpers = [...src.matchAll(/\n  (?:async )?function (\w+)\(/g)].map(m => ({ name: m[1], body: span(m.index) }));
    const guarding = new Set(['guardTarget']);
    for (let grew = true; grew;) {
      grew = false;
      for (const h of helpers) {
        if (!guarding.has(h.name) && [...guarding].some(g => h.body.includes(`${g}(`))) { guarding.add(h.name); grew = true; }
      }
    }
    const mounts = [...src.matchAll(OP_OF_MOUNT)].map(m => ({ op: m[2], body: span(m.index) }));
    const guarded = new Set();
    for (const mount of mounts) {
      if ([...guarding].some(g => mount.body.includes(`${g}(`))) guarded.add(mount.op);
    }
    const claimed = new Set(TIED_ROWS.filter(r => r.tie === 'guard-target').map(r => r.op));
    assert.deepEqual([...guarded].sort(), [...claimed].sort());
  });
});

describe('LIN-4673 — over HTTP: a ticket-bound Copy token is refused every ticket write on another ticket', () => {
  for (const row of TIED_ROWS.filter(r => r.tie !== 'create-parent')) {
    test(`${row.m} ${row.p} (${row.op}, ${row.tie}) at LIN-10 -> 403, nothing written`, async () => {
      const { app, calls } = stageApp({ writes: 'work', writesTarget: 'LIN-9', origin: 'person' });
      const path = row.p.replace(':issueId', 'LIN-10').replace(/:(\w+)/g, (_, name) => ({ commentId: 'c1', relationId: 'r1', labelId: LABEL_ID })[name]);
      const res = await call(app, row.m, path, { body: TIED_BODY });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      const expected = row.tie === 'by-id' || row.tie === 'repo-wide'
        ? new RegExp(`^This stage's write allowance \\(work, ticket LIN-9\\) does not permit ${row.op}\\.`)
        : /^This stage may write only to LIN-9; LIN-10 is outside its allowance\.$/;
      assert.match(res.body.error, expected);
      for (const list of Object.values(calls)) assert.deepEqual(list, []);
    });
  }
});

describe('LIN-4673 — over HTTP: the by-id writes are refused even under the bound ticket (review finding-14304d76)', () => {
  // The routes act on the comment's or relation's own id; :issueId is decoration. A comment or relation on another
  // ticket sent under LIN-9 must not land.
  for (const [method, path, op] of [
    ['PATCH', '/api/proxy/issues/LIN-9/comments/comment-on-LIN-10', 'updateComment'],
    ['DELETE', '/api/proxy/issues/LIN-9/comments/comment-on-LIN-10', 'deleteComment'],
    ['DELETE', '/api/proxy/issues/LIN-9/relations/relation-LIN-10-LIN-11', 'deleteRelation']
  ]) {
    test(`${method} ${path} -> 403 at the gate, naming ${op}`, async () => {
      const deleted = [];
      const { provider } = targetProvider();
      provider.updateComment = async (_t, id) => { deleted.push(['update', id]); return { id }; };
      provider.deleteComment = async (_t, id) => { deleted.push(['delete', id]); return { success: true }; };
      provider.deleteRelation = async (_t, id) => { deleted.push(['relation', id]); return { success: true }; };
      const app = stageAppOn(provider, { writes: 'work', writesTarget: 'LIN-9' });
      const res = await call(app, method, path, { body: { body: 'rewritten' } });
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.match(res.body.error, new RegExp(`does not permit ${op}\\. A copied prompt's token writes only to LIN-9`));
      assert.deepEqual(deleted, []);
    });
  }

  test('a dispatched work token (no ticket) keeps the by-id writes, as before', async () => {
    const { app } = stageApp({ writes: 'work', origin: 'dispatch', passId: 'run-1' });
    const res = await call(app, 'DELETE', '/api/proxy/issues/LIN-9/comments/c1');
    assert.doesNotMatch(String(res.body?.error ?? ''), /write allowance/, JSON.stringify(res.body));
  });
});
