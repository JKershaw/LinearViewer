// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for routes/jira-auth.js (LIN-1885, Phase 1 of LIN-275).
 *
 * The Jira link flow is synchronous validate-then-link (no OAuth round-trip),
 * so unlike GitHub there is no callback/state-guard surface to
 * test — just GET (render the form for a workspace) and POST (probe via the
 * fake client, then write the binding). Never live Jira: the router is driven
 * against a JiraProvider whose clientFactory returns lib/providers/jira/
 * fake-client.js.
 *
 * Run with: node --test tests/unit/jira-auth.test.js
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MangoClient } from '@jkershaw/mangodb'
import { createJiraAuthRoutes, normalizeJiraSite } from '../../routes/jira-auth.js'
import { JiraProvider } from '../../lib/providers/jira/index.js'
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js'
import { AccountStore } from '../../lib/account-store.js'
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js'
import { ConnectionStore } from '../../lib/connection-store.js'
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js'
import { isCredentialEnvelope } from '../../lib/credential-envelope.js'
import { CONNECTION_RETRY_TITLE } from '../../lib/connection-credential.js'
import { withResolver } from './lin-3382-resolver-harness.js';
import { stampSeededOAuthState } from './helpers/oauth-state-seed.js';

const SITE = 'https://acme.atlassian.net'

function workingProvider() {
  const client = createFakeJiraClient({})
  client.getMyself = async () => ({ accountId: 'jira-acct-1', emailAddress: 'ada@acme.com', displayName: 'Ada Lovelace' })
  return new JiraProvider({ clientFactory: () => client })
}

function badCredentialProvider() {
  const client = createFakeJiraClient({})
  client.getMyself = async () => { throw Object.assign(new Error('Jira API GET /rest/api/3/myself failed: unauthorized'), { status: 401 }) }
  return new JiraProvider({ clientFactory: () => client })
}

function getHandler(router, method, path) {
  const layer = router.stack.find(l => l.route?.path === path && l.route.methods[method])
  assert.ok(layer, `${method.toUpperCase()} ${path} route is registered`)
  return layer.route.stack[layer.route.stack.length - 1].handle
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this },
    send(html) { this.body = html; return this },
    redirect(url) { this.redirectedTo = url; return this },
  }
}

function makeSession(initial = {}) {
  return stampSeededOAuthState(makeSessionUnstamped(initial), initial);
}

function makeSessionUnstamped(initial = {}) {
  return {
    ...initial,
    save(cb) { if (cb) cb() },
  }
}

describe('routes/jira-auth.js', () => {
  let dbClient
  let dbDir
  let acctCounter = 0

  before(async () => {
    dbDir = mkdtempSync(join(tmpdir(), 'jira-auth-route-'))
    dbClient = new MangoClient(dbDir)
    await dbClient.connect()
  })
  after(async () => {
    if (dbClient?.close) await dbClient.close()
    if (dbDir) rmSync(dbDir, { recursive: true, force: true })
  })
  function freshAccountStores() {
    const db = dbClient.db(`acct_${acctCounter++}`)
    return {
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    }
  }
  // LIN-4678: the Basic lane is add-source only, so every POST that gets past the
  // signed-out refusal needs a session holding a live account of its own.
  async function signedIn(accountStore, initial = {}) {
    const { _id } = await accountStore.createAccount()
    return makeSession({ accountId: _id, ...initial })
  }
  // LIN-4663: the Basic seam lands connection-backed or fails, so a successful link needs the durable stores.
  function freshStores() {
    const db = dbClient.db(`acct_${acctCounter++}`)
    return {
      db,
      accountStore: new AccountStore({ collection: db.collection('accounts') }),
      accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
      connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
      ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    }
  }

  describe('GET /auth/jira', () => {
    test('400s with no ?workspace', async () => {
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...stores })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      await handler({ query: {}, session: await signedIn(stores.accountStore, { workspaces: [] }) }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /No Workspace Selected/)
    })

    test('400s when the named workspace is not in this session', async () => {
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...stores })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      await handler({ query: { workspace: 'acme' }, session: await signedIn(stores.accountStore, { workspaces: [] }) }, res)
      assert.equal(res.statusCode, 400)
    })

    test('renders the link form, carrying the target workspace as a hidden field', async () => {
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...stores })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      const session = await signedIn(stores.accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ query: { workspace: 'acme' }, session }, res)
      assert.equal(res.statusCode, 200)
      assert.match(res.body, /data-testid="jira-link-form"/)
      assert.match(res.body, /name="workspace" value="acme"/)
    })

    test('403s a signed-out session before anything else (LIN-4678: add-source only)', async () => {
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      await handler({ query: { workspace: 'acme' }, session: makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] }) }, res)
      assert.equal(res.statusCode, 403)
      assert.match(res.body, /Sign In Required/)
    })
  })

  describe('POST /auth/jira/link', () => {
    test('400s when email/apiToken/site are missing', async () => {
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...stores })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(stores.accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com' }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /required/)
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
    })

    test('rejects a non-atlassian.net site BEFORE ever probing it (SSRF guard, LIN-1885 re-review blocker)', async () => {
      // provider.validateCredential throwing on any call proves the network
      // probe never happens — the site is rejected purely by validation.
      const spyProvider = { validateCredential: () => { throw new Error('must not be called for a rejected site') } }
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, ...stores })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(stores.accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com', apiToken: 't', site: 'http://169.254.169.254' }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /Jira Cloud URL/)
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
    })

    test('refuses a second Jira site with the plain message, before any probe or write (LIN-3334 R1)', async () => {
      // A provider whose probe throws on any call proves the refusal fires
      // BEFORE validateCredential — no network, no durable write.
      const spyProvider = { ui: { displayName: 'Jira' }, validateCredential: () => { throw new Error('must not probe a refused add') } }
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, accountStore, accountWorkspaceStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(accountStore, { workspaces: [{
        id: 'ws-1', name: 'Acme', urlKey: 'acme', provider: 'jira', accessToken: 'api',
        bindings: [{ provider: 'jira', scope: SITE, credentials: { token: 'api', email: 'a@b.c', tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
      }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com', apiToken: 't', site: 'https://other.atlassian.net' }, session }, res)
      assert.equal(res.statusCode, 409)
      assert.match(res.body, /already has a Jira source \(https:\/\/acme\.atlassian\.net\)/)
      assert.match(res.body, /one ticket source of each kind/)
      assert.equal(session.workspaces[0].bindings.length, 1, 'no second source written')
      assert.equal(await accountStore.findAccountByIdentity('jira', 'jira-acct-1'), null, 'no identity written')
    })

    test('400s when the target workspace is not in this session', async () => {
      const stores = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...stores })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(stores.accountStore, { workspaces: [] })
      await handler({ body: { workspace: 'nope', email: 'a@b.com', apiToken: 't', site: SITE }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /No Active Workspace/)
    })

    test('a failed credential probe 400s and writes NO binding (validate-before-link)', async () => {
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: badCredentialProvider(), accountStore, accountWorkspaceStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      const accountId = session.accountId
      await handler({ body: { workspace: 'acme', email: 'a@b.com', apiToken: 'bad-token', site: SITE }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /Could not authenticate with Jira/)
      assert.equal(session.workspaces[0].provider, undefined)
      assert.equal(session.accountId, accountId, 'the session keeps its own account')
      assert.deepEqual(await accountWorkspaceStore.listWorkspacesForAccount(accountId), [], 'no edge written')
    })

    test('a successful probe lands the binding connection-backed: the token is sealed in the Connection row, never in the session (LIN-4663)', async () => {
      const { db, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      const accountId = session.accountId

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: `${SITE}/` }, session }, res)

      assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira')

      const ws = session.workspaces[0]
      assert.equal(ws.provider, 'jira')
      // Trailing slash stripped before it becomes the binding scope; the binding carries no credential.
      const connectionId = `${session.accountId}::jira::${SITE}`
      assert.deepEqual(ws.bindings, [{ provider: 'jira', scope: SITE, connectionId }])
      assert.deepEqual(ws.activeBinding, { provider: 'jira', scope: SITE })
      assert.equal(ws.accessToken, undefined, 'no scalar mirror token')
      assert.equal(ws.credentials, undefined)
      assert.ok(!JSON.stringify(session).includes('tok-123'), 'the session holds no copy of the API token')

      // The Connection row is the one copy: sealed at rest, opening to the token, with email and the never-expires stamp.
      const raw = await db.collection('connections').findOne({ _id: connectionId })
      assert.ok(isCredentialEnvelope(raw.credentials.token), 'stored as an envelope')
      assert.deepEqual(raw.referents, [{ urlKey: 'acme', provider: 'jira', scope: SITE }])
      const row = await connectionStore.readConnectionById(connectionId)
      assert.equal(row.credentials.token, 'tok-123')
      assert.equal(row.credentials.email, 'ada@acme.com')
      assert.equal(row.credentials.tokenExpiresAt, Number.MAX_SAFE_INTEGER)
      assert.equal(row.credentials.authType, undefined)
      assert.equal(await db.collection('owner-credentials').countDocuments({}), 0, 'Basic has no owner record')

      // LIN-4678: add-source only — the source lands on the session's own account, and no sign-in identity is written.
      assert.equal(session.accountId, accountId, 'the session keeps its own account')
      const account = await accountStore.getAccount(accountId)
      assert.deepEqual(account.identities, [], 'no identity linked from an API token')
      assert.equal(await accountStore.findAccountByIdentity('jira', 'jira-acct-1'), null)
      const workspaces = await accountWorkspaceStore.listWorkspacesForAccount(accountId)
      assert.deepEqual(workspaces, ['ws-1'])
    })

    // -----------------------------------------------------------------------
    // LIN-4663 (decision-15b9423e, reversing ruling lin3127-jira-basic-retention):
    // no legacy fallback, and the OAuth-site refusal reads the connection record.
    // -----------------------------------------------------------------------

    for (const [label, stores] of [
      ['no connection store', () => { const { accountStore, accountWorkspaceStore } = freshStores(); return { accountStore, accountWorkspaceStore } }],
      ['CONNECTION_BACKED_WRITES=off', () => freshStores()],
    ]) {
      test(`no legacy fallback (${label}): the link ends on the retry page and the session is left as it was`, async () => {
        const deps = stores()
        const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...deps })
        const handler = getHandler(router, 'post', '/auth/jira/link')
        const res = makeRes()
        const session = await signedIn(deps.accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
        const before = JSON.stringify(session.workspaces)
        const prev = process.env.CONNECTION_BACKED_WRITES
        process.env.CONNECTION_BACKED_WRITES = 'off'
        try {
          await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'basic-secret-tok', site: SITE }, session }, res)
        } finally {
          if (prev === undefined) delete process.env.CONNECTION_BACKED_WRITES
          else process.env.CONNECTION_BACKED_WRITES = prev
        }
        assert.equal(res.statusCode, 503)
        assert.match(res.body, new RegExp(CONNECTION_RETRY_TITLE))
        assert.equal(JSON.stringify(session.workspaces), before, 'no binding, no mirror: the workspace is unchanged')
        assert.equal(session.providerAdded, undefined)
        if (deps.db) assert.equal(await deps.db.collection('connections').countDocuments({}), 0, 'nothing durable')
        assert.deepEqual(await deps.accountWorkspaceStore.listWorkspacesForAccount(session.accountId), [], 'no edge on a 503 (LIN-4678)')
      })
    }

    test('refuses a Basic link onto a site this workspace holds through a LEGACY OAuth binding, before any probe or write', async () => {
      const spyProvider = { ui: { displayName: 'Jira' }, validateCredential: () => { throw new Error('must not probe a refused add') } }
      const { db, accountStore, accountWorkspaceStore, connectionStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, accountStore, accountWorkspaceStore, connectionStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const binding = { provider: 'jira', scope: SITE, credentials: { token: 'old-oauth', authType: 'oauth', cloudId: 'cid-1' } }
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme', bindings: [binding] }] })

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'basic-secret-tok', site: SITE }, session }, res)

      assert.equal(res.statusCode, 409)
      assert.match(res.body, /already connected through OAuth/)
      assert.deepEqual(session.workspaces[0].bindings, [binding], 'no OAuth/Basic hybrid')
      assert.equal(await db.collection('connections').countDocuments({}), 0)
    })

    test('the OAuth-site refusal reads the CONNECTION RECORD: a connection-backed OAuth binding is refused, a connection-backed Basic one re-links with a rotated token', async () => {
      const { db, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')

      // Link Basic, then re-enter a rotated token on the same session (the 409 trap: a connection-backed binding).
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-old', site: SITE }, session }, makeRes())
      const connectionId = session.workspaces[0].bindings[0].connectionId
      assert.ok(connectionId)
      const relink = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-rotated', site: SITE }, session }, relink)
      assert.equal(relink.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', relink.body)
      assert.equal((await connectionStore.readConnectionById(connectionId)).credentials.token, 'tok-rotated')
      assert.equal(await db.collection('connections').countDocuments({}), 1, 'one record, replaced')
      assert.ok(!JSON.stringify(await db.collection('connections').find({}).toArray()).includes('tok-old'), 'the old token is gone')

      // Now the record says OAuth (as an OAuth link over Basic leaves it): the same binding is refused.
      await connectionStore.link(session.accountId, 'jira', SITE, { token: 'oauth-access', authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 }, { urlKey: 'acme', provider: 'jira', scope: SITE })
      const refused = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-again', site: SITE }, session }, refused)
      assert.equal(refused.statusCode, 409)
      assert.match(refused.body, /already connected through OAuth/)
      assert.equal((await connectionStore.readConnectionById(connectionId)).credentials.token, 'oauth-access', 'the OAuth grant is untouched')
    })

    test('a Basic link refuses when ANOTHER workspace of the account holds the site\'s Connection through OAuth (account-wide id)', async () => {
      const { db, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      // A Basic link on another site first, then give the account an OAuth Connection on SITE.
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }, { id: 'ws-2', name: 'Other', urlKey: 'other' }] })
      await handler({ body: { workspace: 'other', email: 'ada@acme.com', apiToken: 'tok-x', site: 'https://other.atlassian.net' }, session }, makeRes())
      await connectionStore.link(session.accountId, 'jira', SITE, { token: 'oauth-access', authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 }, { urlKey: 'elsewhere', provider: 'jira', scope: SITE })

      const res = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'basic-secret-tok', site: SITE }, session }, res)
      assert.equal(res.statusCode, 409)
      assert.equal(session.workspaces[0].bindings, undefined, 'nothing linked')
      assert.ok(!JSON.stringify(await db.collection('connections').find({}).toArray()).includes('basic-secret-tok'))
    })

    // LIN-4678: the identity-shaped behaviour this route used to have is gone. It
    // used to link the token owner's Jira identity onto the session's account
    // (LIN-1329), 409 when another account owned it (LIN-3127, LIN-2300), and let a
    // returning token owner land on "their" account from a fresh session. An API
    // token is not a sign-in: the lane is add-source only, so each of those cases
    // now lands the source on the session's own account, or refuses a session
    // that has none.
    test('a Jira identity another account owns is not a conflict: the source lands on the session\'s account, the identity untouched', async () => {
      const { accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const otherAccount = await accountStore.createAccount()
      await accountStore.linkIdentity(otherAccount._id, 'jira', 'jira-acct-1', {})
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = await signedIn(accountStore, { workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      const myAccountId = session.accountId

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, res)

      assert.equal(res.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', res.body)
      assert.equal(session.accountId, myAccountId)
      assert.equal(session.workspaces[0].bindings[0].connectionId, `${myAccountId}::jira::${SITE}`)
      assert.equal((await accountStore.findAccountByIdentity('jira', 'jira-acct-1'))._id, otherAccount._id, 'the identity stays with its owner')
    })

    test('a signed-out session is refused (403) before the probe: an API token never mints an account', async () => {
      const spyProvider = { ui: { displayName: 'Jira' }, validateCredential: () => { throw new Error('must not probe for a signed-out session') } }
      const { db, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, res)

      assert.equal(res.statusCode, 403)
      assert.match(res.body, /Sign In Required/)
      assert.equal(session.accountId, undefined)
      assert.equal(await db.collection('accounts').countDocuments({}), 0, 'no account minted')
      assert.equal(await db.collection('connections').countDocuments({}), 0)
    })

    // LIN-2300 kept: a session whose account no longer exists is cleared, so it
    // does not refuse every retry on a dead id; the visitor signs in again.
    test('a session account that no longer exists is cleared and refused (403), writing nothing (LIN-2300, LIN-4678)', async () => {
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({
        accountId: 'acct-DELETED',
        identityAuthenticatedAt: Date.now(),
        oauthState: 'state-abc',
        oauthIntent: { mode: 'add-source' },
        workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }],
      })

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, res)

      assert.equal(res.statusCode, 403)
      assert.match(res.body, /Sign In Required/)
      assert.equal(session.accountId, undefined, 'stale accountId cleared')
      assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared')
      // LIN-4691: only the callback's take consumes OAuth state; a later request leaves a round trip alone
      assert.equal(session.oauthState, 'state-abc', 'OAuth state left alone (LIN-4691)')
      assert.deepEqual(session.oauthIntent, { mode: 'add-source' }, 'OAuth intent left alone (LIN-4691)')
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
      assert.equal(await accountStore.findAccountByIdentity('jira', 'jira-acct-1'), null, 'no identity written')
    })
  })
})

describe('normalizeJiraSite (SSRF guard, LIN-1885 re-review blocker)', () => {
  test('accepts a bare Jira Cloud tenant URL', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net'), 'https://acme.atlassian.net')
  })

  test('accepts (and strips) a trailing slash', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net/'), 'https://acme.atlassian.net')
  })

  test('lower-cases the hostname', () => {
    assert.equal(normalizeJiraSite('https://ACME.Atlassian.Net'), 'https://acme.atlassian.net')
  })

  test('rejects a non-https scheme', () => {
    assert.equal(normalizeJiraSite('http://acme.atlassian.net'), null)
  })

  test('rejects an unrelated host', () => {
    assert.equal(normalizeJiraSite('https://evil.com'), null)
  })

  test('rejects a suffix-confusion host that a naive includes() check would wrongly pass', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net.evil.com'), null)
  })

  test('rejects an internal IP', () => {
    assert.equal(normalizeJiraSite('http://169.254.169.254'), null)
  })

  test('rejects an embedded query string (would otherwise push the client\'s fixed API path into the query)', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net?x='), null)
  })

  test('rejects embedded credentials', () => {
    assert.equal(normalizeJiraSite('https://user:pass@acme.atlassian.net'), null)
  })

  test('rejects a non-default port', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net:8443'), null)
  })

  test('rejects a path', () => {
    assert.equal(normalizeJiraSite('https://acme.atlassian.net/some/path'), null)
  })

  test('rejects garbage input', () => {
    assert.equal(normalizeJiraSite('not a url'), null)
  })

  test('rejects a bare tenant-less atlassian.net host', () => {
    assert.equal(normalizeJiraSite('https://atlassian.net'), null)
  })
})
