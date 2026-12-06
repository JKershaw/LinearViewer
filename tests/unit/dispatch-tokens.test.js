// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-1397 — dispatch tokens now carry `createdBy` (Option A owner-resolution),
 * stamped at creation and returned from validateToken so the new broker-token
 * mint endpoint (routes/dispatch.js) can stamp a non-null owner onto the
 * bootstrap it mints for the stall-failsafe reaper.
 *
 * Additive/backward-compatible: a token created without a createdBy arg (the
 * pre-LIN-1397 shape) validates with `createdBy: null`, never fabricated.
 */
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DispatchTokenStore } from '../../lib/dispatch-tokens.js';

function createMockCollection() {
  let docs = [];
  return {
    async insertOne(doc) { docs.push({ ...doc }); return { insertedId: doc._id }; },
    async findOne(query) {
      return docs.find(d => Object.keys(query).every(k => d[k] === query[k])) || null;
    },
    async updateOne(query, update) {
      const idx = docs.findIndex(d => Object.keys(query).every(k => d[k] === query[k]));
      if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(docs[idx], update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    // Cursor-shaped, NOT async: the real driver's find() returns a cursor
    // synchronously and callers chain .toArray() off it directly
    // (lib/dispatch-tokens.js's listTokens). An `async find()` here returns a
    // promise with no .toArray, which listTokens swallows into an empty list —
    // so the mock has to match the real call shape for listTokens to be testable.
    find(query = {}) {
      const matched = docs.filter(d => Object.keys(query).every(k => d[k] === query[k]));
      return { async toArray() { return matched.slice(); } };
    },
    async deleteOne() { return { deletedCount: 0 }; },
    async deleteMany() { return { deletedCount: 0 }; }
  };
}

describe('LIN-1397 — DispatchTokenStore createdBy plumbing', () => {
  let store;
  beforeEach(() => {
    store = new DispatchTokenStore({ collection: createMockCollection() });
  });

  test('createToken stamps createdBy and validateToken returns it', async () => {
    const { token, tokenId } = await store.createToken('acme', 'my-label', 'account-A');
    const validated = await store.validateToken(token);
    // LIN-1952: tokenId is the token doc _id, so heartbeat storage can record the sender.
    assert.ok(tokenId && typeof tokenId === 'string');
    assert.deepEqual(validated, { urlKey: 'acme', label: 'my-label', createdBy: 'account-A', tokenId });
  });

  test('createToken with no createdBy arg -> validateToken returns createdBy: null (never fabricated)', async () => {
    const { token } = await store.createToken('acme', 'my-label');
    const validated = await store.validateToken(token);
    assert.equal(validated.createdBy, null);
  });

  // LIN-1448. The ticket's own removal precondition is "confirm zero legacy
  // tokens are still live — check dispatch-token records for any without an
  // owner". That was unanswerable from outside the database: listTokens returned
  // label/createdAt/lastUsedAt and nothing about ownership. It is also the exact
  // check that gates flipping DISPATCH_OWNERLESS_BROKER_COMPAT off, so it has to
  // be readable by the operator doing the flip.
  //
  // A boolean, never the accountId: the answer needed is "is this token
  // ownerless?", and listTokens is a metadata-only surface (no secrets, no ids)
  // — the same privacy discipline the rest of this store keeps.
  test('LIN-1448: listTokens reports hasOwner so ownerless legacy tokens are findable', async () => {
    await store.createToken('acme', 'owned', 'account-A');
    await store.createToken('acme', 'legacy-runner');

    const tokens = await store.listTokens('acme');
    const byLabel = Object.fromEntries(tokens.map(t => [t.label, t]));

    assert.equal(byLabel.owned.hasOwner, true);
    assert.equal(byLabel['legacy-runner'].hasOwner, false, 'a pre-LIN-1397 token is the thing being hunted');
    // Ownership is exposed as a verdict only — never the owning account id.
    const blob = JSON.stringify(tokens);
    assert.ok(!blob.includes('account-A'), `listTokens must not leak the owner id: ${blob}`);
    // Additive: the pre-existing metadata is untouched.
    assert.equal(byLabel.owned.urlKey, undefined);
    assert.ok(byLabel.owned.tokenId);
    assert.ok(byLabel.owned.createdAt);
  });

  test('label-only two-arg call (the pre-LIN-1397 call shape) still works byte-identically', async () => {
    const { token, label } = await store.createToken('acme', 'legacy-label');
    assert.equal(label, 'legacy-label');
    const validated = await store.validateToken(token);
    assert.equal(validated.urlKey, 'acme');
    assert.equal(validated.label, 'legacy-label');
    assert.equal(validated.createdBy, null);
  });
});

// LIN-3647: a consumer heartbeat is not a poll. `touch: false` validates without
// refreshing lastUsedAt. The write is fire-and-forget, so "did not touch" is only
// meaningful once a control row's write (same code path, touch default) has landed.
describe('LIN-3647 — DispatchTokenStore.validateToken touch option', () => {
  const lastUsed = async (store, token) =>
    (await store.collection.findOne({ tokenHash: store._hashToken(token) })).lastUsedAt;
  async function settle(store, control) {
    await store.validateToken(control);
    for (let i = 0; i < 200 && !(await lastUsed(store, control)); i++) {
      await new Promise(r => setTimeout(r, 5));
    }
    assert.ok(await lastUsed(store, control), 'control write landed');
  }

  test('touch: false leaves lastUsedAt null; the default still stamps it', async () => {
    const store = new DispatchTokenStore({ collection: createMockCollection() });
    const { token } = await store.createToken('acme', 'sd', 'account-A');
    const control = (await store.createToken('acme', 'control', 'account-A')).token;

    const validated = await store.validateToken(token, { touch: false });
    assert.equal(validated.urlKey, 'acme', 'still authenticates');
    await settle(store, control);
    assert.equal(await lastUsed(store, token), null, 'heartbeat validation did not touch');

    await store.validateToken(token);
    for (let i = 0; i < 200 && !(await lastUsed(store, token)); i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(await lastUsed(store, token), 'default validation still touches');
  });

  test('touch: false still rejects unknown tokens', async () => {
    const store = new DispatchTokenStore({ collection: createMockCollection() });
    assert.equal(await store.validateToken('nope', { touch: false }), null);
  });
});

describe('LIN-3795 — dispatch tokens carry the hbd_ prefix; unprefixed rows still validate', () => {
  let store;
  beforeEach(() => {
    store = new DispatchTokenStore({ collection: createMockCollection() });
  });

  test('createToken mints hbd_ + 43 base64url chars, and it validates', async () => {
    const { token } = await store.createToken('acme', 'x');
    assert.match(token, /^hbd_[A-Za-z0-9_-]{43}$/);
    assert.ok(await store.validateToken(token));
  });

  test('a pre-LIN-3795 unprefixed row still validates', async () => {
    const fresh = await store.createToken('acme', 'fresh');
    const row = await store.collection.findOne({ _id: fresh.tokenId });
    const legacy = randomBytes(32).toString('base64url');
    await store.collection.insertOne({
      ...row, _id: 'legacy-row', tokenHash: store._hashToken(legacy), label: 'legacy'
    });
    const validated = await store.validateToken(legacy);
    assert.ok(validated, 'unprefixed token must still authenticate');
    assert.equal(validated.label, 'legacy');
  });
});
