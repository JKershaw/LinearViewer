// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4678 — the Jira Basic API-token lane is add-source only, on the server.
 *
 * `POST /auth/jira/link` (routes/jira-auth.js) used to call
 * `establishAccount(..., 'jira', myself.accountId, ...)`, linking the TOKEN
 * OWNER's Jira identity onto whatever account the session held. Anyone holding
 * another person's API token could then claim that person's "Continue with
 * Jira" sign-in. It also ran before the account-wide OAuth 409 and the
 * conversion 503, so a refused link still left the identity linked.
 *
 * Now: the lane never creates, links or adopts an identity; the account comes
 * from the signed-in session (`resolveSessionAccount`, lib/account-session.js)
 * and a session with none is refused (403) before any probe; every refusal
 * runs before anything durable is written.
 *
 * Driven through the REAL handler over REAL MangoDB stores (the account, edge,
 * Connection and registry collections), so "nothing durable" is read from the
 * collections themselves.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MangoClient } from '@jkershaw/mangodb'
import { createJiraAuthRoutes } from '../../routes/jira-auth.js'
import { resolveSessionAccount } from '../../lib/account-session.js'
import { AccountStore } from '../../lib/account-store.js'
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js'
import { ConnectionStore } from '../../lib/connection-store.js'
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js'
import { WorkspaceStore } from '../../lib/workspace-store.js'
import { withResolver } from './lin-3382-resolver-harness.js'

const SITE = 'https://acme.atlassian.net'
// The person whose API token is presented: NOT the session's own human.
const VICTIM = { accountId: 'atl-victim', emailAddress: 'victim@acme.test', displayName: 'Victim' }

let dbDir
let client
let counter = 0
let quiet

before(async () => {
  dbDir = mkdtempSync(join(tmpdir(), 'lin4678-'))
  client = new MangoClient(dbDir)
  await client.connect()
  quiet = { log: console.log, error: console.error }
  console.log = console.error = () => {}
})
after(async () => {
  Object.assign(console, quiet)
  if (client?.close) await client.close()
  if (dbDir) rmSync(dbDir, { recursive: true, force: true })
})

function world({ probe } = {}) {
  const db = client.db(`w_${counter++}`)
  const w = {
    db,
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    workspaceStore: new WorkspaceStore({ collection: db.collection('workspaces') }),
    probes: 0,
  }
  const provider = {
    ui: { displayName: 'Jira' },
    validateCredential: async () => { w.probes++; return probe ? probe() : VICTIM },
  }
  const router = createJiraAuthRoutes({ ...withResolver(), provider, ...w })
  const find = (method, path) => {
    const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method])
    return layer.route.stack[layer.route.stack.length - 1].handle
  }
  w.link = find('post', '/auth/jira/link')
  w.form = find('get', '/auth/jira')
  w.post = async (session, body = {}) => {
    const res = makeRes()
    await w.link({ body: { workspace: 'acme', email: VICTIM.emailAddress, apiToken: 'victims-token', site: SITE, ...body }, session }, res)
    return res
  }
  w.count = name => db.collection(name).countDocuments({})
  w.jiraOwner = () => w.accountStore.findAccountByIdentity('jira', VICTIM.accountId)
  return w
}

function makeRes() {
  return {
    statusCode: 200, body: null, redirectedTo: null,
    status(code) { this.statusCode = code; return this },
    send(html) { this.body = html; return this },
    redirect(url) { this.redirectedTo = url; return this },
  }
}

const session = (over = {}) => ({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }], save(cb) { cb?.() }, ...over })

/** A visitor with a live account of their own (as `POST /workspace/new` makes): a local identity only. */
async function visitor(w) {
  const account = await w.accountStore.createAccount()
  await w.accountStore.linkIdentity(account._id, 'local', 'acme', {})
  return account._id
}

describe('LIN-4678: the Basic lane never creates, links or adopts a sign-in identity', () => {
  test('a link with someone else\'s token lands the source on the visitor\'s account and claims NO Jira identity', async () => {
    const w = world()
    const me = await visitor(w)
    const s = session({ accountId: me })

    const res = await w.post(s)

    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body)
    assert.equal(await w.jiraOwner(), null, 'the token owner\'s Jira identity is linked to no account')
    const account = await w.accountStore.getAccount(me)
    assert.deepEqual(account.identities.map(i => i.provider), ['local'], 'the visitor\'s account gained no identity')
    assert.equal(await w.count('accounts'), 1, 'no account minted')
    assert.equal(s.accountId, me, 'the session keeps its own account')
    assert.equal(s.workspaces[0].bindings[0].connectionId, `${me}::jira::${SITE}`, 'the Connection is the session account\'s')
    assert.deepEqual(await w.accountWorkspaceStore.listWorkspacesForAccount(me), ['ws-1'])
    assert.equal(await w.count('workspaces'), 1, 'the registry row is written on success')
  })

  test('an identity another account already owns is neither a conflict nor touched: the link is add-source only', async () => {
    const w = world()
    const owner = await w.accountStore.createAccount()
    await w.accountStore.linkIdentity(owner._id, 'jira', VICTIM.accountId, {})
    const me = await visitor(w)
    const s = session({ accountId: me })

    const res = await w.post(s)

    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body)
    assert.equal((await w.jiraOwner())._id, owner._id, 'the identity stays with its owner')
    assert.equal(s.accountId, me)
    assert.equal(s.pendingMerge, undefined, 'no merge offer')
  })

  test('a signed-out session is refused (403) before the probe, and nothing durable is written', async () => {
    const w = world()
    const s = session()

    const res = await w.post(s)

    assert.equal(res.statusCode, 403)
    assert.match(res.body, /Sign In Required/)
    assert.equal(w.probes, 0, 'the token is never probed')
    assert.equal(s.accountId, undefined, 'no account established')
    assert.equal(s.workspaces[0].bindings, undefined, 'no binding')
    for (const name of ['accounts', 'account-workspaces', 'connections', 'workspaces']) {
      assert.equal(await w.count(name), 0, `${name}: nothing written`)
    }
  })

  test('the form itself is refused (403) to a signed-out session', async () => {
    const w = world()
    const res = makeRes()
    await w.form({ query: { workspace: 'acme' }, session: session() }, res)
    assert.equal(res.statusCode, 403)
    assert.match(res.body, /Sign In Required/)
  })

  test('the form and the link share one rule: a session account that no longer exists is refused at the form too', async () => {
    const w = world()
    const res = makeRes()
    const s = session({ accountId: 'acct-DELETED' })
    await w.form({ query: { workspace: 'acme' }, session: s }, res)
    assert.equal(res.statusCode, 403)
    assert.equal(s.accountId, undefined, 'cleared, as the POST clears it')
  })

  test('a session whose account no longer exists is cleared and refused, writing nothing', async () => {
    const w = world()
    const s = session({ accountId: 'acct-DELETED', identityAuthenticatedAt: Date.now(), oauthState: 'st', oauthIntent: { mode: 'add-source' } })

    const res = await w.post(s)

    assert.equal(res.statusCode, 403)
    assert.equal(w.probes, 0)
    assert.equal(s.accountId, undefined, 'the dead id is cleared so a fresh sign-in can follow')
    assert.equal(s.identityAuthenticatedAt, undefined)
    // LIN-4691: only the callback's take consumes OAuth state; a later request leaves a round trip alone
    assert.equal(s.oauthState, 'st', 'OAuth state left alone (LIN-4691)')
    assert.deepEqual(s.oauthIntent, { mode: 'add-source' }, 'OAuth intent left alone (LIN-4691)')
    for (const name of ['accounts', 'account-workspaces', 'connections', 'workspaces']) {
      assert.equal(await w.count(name), 0, `${name}: nothing written`)
    }
  })

  test('the account-wide OAuth 409 refuses before the probe and leaves no identity, edge or registry row', async () => {
    const w = world()
    const me = await visitor(w)
    await w.connectionStore.link(me, 'jira', SITE, { token: 'oauth-access', authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 }, { urlKey: 'elsewhere', provider: 'jira', scope: SITE })
    const s = session({ accountId: me })

    const res = await w.post(s)

    assert.equal(res.statusCode, 409)
    assert.match(res.body, /already connected through OAuth/)
    assert.equal(w.probes, 0, 'refused before the probe')
    assert.equal(await w.jiraOwner(), null, 'no Jira identity linked by a refused link')
    assert.equal(await w.count('account-workspaces'), 0, 'no edge')
    assert.equal(await w.count('workspaces'), 0, 'no registry row')
    assert.equal(s.workspaces[0].bindings, undefined)
  })

  test('the conversion 503 leaves no identity, edge or registry row', async () => {
    const w = world()
    const me = await visitor(w)
    const s = session({ accountId: me })
    const prev = process.env.CONNECTION_BACKED_WRITES
    process.env.CONNECTION_BACKED_WRITES = 'off'
    let res
    try {
      res = await w.post(s)
    } finally {
      if (prev === undefined) delete process.env.CONNECTION_BACKED_WRITES
      else process.env.CONNECTION_BACKED_WRITES = prev
    }

    assert.equal(res.statusCode, 503)
    assert.equal(await w.jiraOwner(), null, 'no Jira identity linked by a refused link')
    assert.equal(await w.count('account-workspaces'), 0, 'no edge')
    assert.equal(await w.count('workspaces'), 0, 'no registry row')
    assert.equal(await w.count('connections'), 0, 'no Connection')
  })

  test('an account read that throws answers 503 (connection retry) on the form and the link, writing nothing', async () => {
    const w = world()
    const me = await visitor(w)
    w.accountStore.getAccount = async () => { throw new Error('datastore down') }

    const formRes = makeRes()
    await w.form({ query: { workspace: 'acme' }, session: session({ accountId: me }) }, formRes)
    assert.equal(formRes.statusCode, 503)

    const res = await w.post(session({ accountId: me }))
    assert.equal(res.statusCode, 503)
    assert.equal(w.probes, 0, 'the token is never probed')
    assert.equal(await w.jiraOwner(), null, 'no Jira identity linked')
    assert.equal(await w.count('account-workspaces'), 0, 'no edge')
    assert.equal(await w.count('workspaces'), 0, 'no registry row')
  })

  test('a failed probe writes nothing', async () => {
    const w = world({ probe: () => { throw Object.assign(new Error('unauthorized'), { status: 401 }) } })
    const me = await visitor(w)
    const s = session({ accountId: me })

    const res = await w.post(s)

    assert.equal(res.statusCode, 400)
    assert.equal(await w.count('account-workspaces'), 0)
    assert.equal(await w.count('connections'), 0)
    assert.equal(await w.count('workspaces'), 0)
  })

  test('a merged-away session account resolves to its canonical account, and the source lands there', async () => {
    const w = world()
    const canonical = await visitor(w)
    const merged = (await w.accountStore.createAccount())._id
    const outcome = await w.accountStore.mergeAccounts(canonical, merged)
    assert.equal(outcome.ok, true)
    const s = session({ accountId: merged })

    const res = await w.post(s)

    assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body)
    assert.equal(s.accountId, canonical, 'the session id is canonicalized in place')
    assert.equal(s.workspaces[0].bindings[0].connectionId, `${canonical}::jira::${SITE}`)
    assert.deepEqual(await w.accountWorkspaceStore.listWorkspacesForAccount(canonical), ['ws-1'])
  })
})

describe('resolveSessionAccount (lib/account-session.js)', () => {
  test('signed-out, unknown, missing store and live each answer as documented, writing nothing', async () => {
    const w = world()
    assert.deepEqual(await resolveSessionAccount({}, w.accountStore), { ok: false, reason: 'signed-out' })
    const kept = { accountId: 'acct-x' }
    assert.deepEqual(await resolveSessionAccount(kept, undefined), { ok: false, reason: 'unknown-account' })
    assert.equal(kept.accountId, 'acct-x', 'with no store to read, the id is not cleared')
    const dead = { accountId: 'acct-gone' }
    assert.deepEqual(await resolveSessionAccount(dead, w.accountStore), { ok: false, reason: 'unknown-account' })
    assert.equal(dead.accountId, undefined)
    const me = (await w.accountStore.createAccount())._id
    assert.deepEqual(await resolveSessionAccount({ accountId: me }, w.accountStore), { ok: true, accountId: me })
    assert.equal(await w.count('accounts'), 1, 'it only reads')
  })
})
