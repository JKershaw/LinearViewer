/**
 * Unit tests for routes/jira-auth.js (LIN-1885, Phase 1 of LIN-275).
 *
 * The Jira link flow is synchronous validate-then-link (no OAuth round-trip),
 * so unlike GitHub/GitHub Projects there is no callback/state-guard surface to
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
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      await handler({ query: {}, session: makeSession({ workspaces: [] }) }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /No Workspace Selected/)
    })

    test('400s when the named workspace is not in this session', async () => {
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      await handler({ query: { workspace: 'acme' }, session: makeSession({ workspaces: [] }) }, res)
      assert.equal(res.statusCode, 400)
    })

    test('renders the link form, carrying the target workspace as a hidden field', async () => {
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'get', '/auth/jira')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ query: { workspace: 'acme' }, session }, res)
      assert.equal(res.statusCode, 200)
      assert.match(res.body, /data-testid="jira-link-form"/)
      assert.match(res.body, /name="workspace" value="acme"/)
    })
  })

  describe('POST /auth/jira/link', () => {
    test('400s when email/apiToken/site are missing', async () => {
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com' }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /required/)
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
    })

    test('rejects a non-atlassian.net site BEFORE ever probing it (SSRF guard, LIN-1885 re-review blocker)', async () => {
      // provider.validateCredential throwing on any call proves the network
      // probe never happens — the site is rejected purely by validation.
      const spyProvider = { validateCredential: () => { throw new Error('must not be called for a rejected site') } }
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, ...freshAccountStores() })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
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
      const session = makeSession({ workspaces: [{
        id: 'ws-1', name: 'Acme', urlKey: 'acme', provider: 'jira', accessToken: 'api',
        bindings: [{ provider: 'jira', scope: SITE, credentials: { token: 'api', email: 'a@b.c', tokenExpiresAt: Number.MAX_SAFE_INTEGER } }],
      }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com', apiToken: 't', site: 'https://other.atlassian.net' }, session }, res)
      assert.equal(res.statusCode, 409)
      assert.match(res.body, /already has a Jira source \(https:\/\/acme\.atlassian\.net\)/)
      assert.match(res.body, /one ticket source of each kind/)
      assert.equal(session.workspaces[0].bindings.length, 1, 'no second source written')
      assert.equal(session.accountId, undefined, 'establishAccount never ran')
    })

    test('400s when the target workspace is not in this session', async () => {
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), ...freshAccountStores() })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [] })
      await handler({ body: { workspace: 'nope', email: 'a@b.com', apiToken: 't', site: SITE }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /No Active Workspace/)
    })

    test('a failed credential probe 400s and writes NO binding (validate-before-link)', async () => {
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: badCredentialProvider(), accountStore, accountWorkspaceStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'a@b.com', apiToken: 'bad-token', site: SITE }, session }, res)
      assert.equal(res.statusCode, 400)
      assert.match(res.body, /Could not authenticate with Jira/)
      assert.equal(session.workspaces[0].provider, undefined)
      assert.equal(session.accountId, undefined)
    })

    test('a successful probe lands the binding connection-backed: the token is sealed in the Connection row, never in the session (LIN-4663)', async () => {
      const { db, accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })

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

      assert.ok(session.accountId, 'session.accountId set by establishAccount')
      const account = await accountStore.getAccount(session.accountId)
      assert.deepEqual(account.identities, [{
        provider: 'jira', scope: 'jira-acct-1',
        credentials: { email: 'ada@acme.com', displayName: 'Ada Lovelace' },
        name: 'Ada Lovelace',
      }])
      const workspaces = await accountWorkspaceStore.listWorkspacesForAccount(session.accountId)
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
        const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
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
      })
    }

    test('refuses a Basic link onto a site this workspace holds through a LEGACY OAuth binding, before any probe or write', async () => {
      const spyProvider = { ui: { displayName: 'Jira' }, validateCredential: () => { throw new Error('must not probe a refused add') } }
      const { db, accountStore, accountWorkspaceStore, connectionStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: spyProvider, accountStore, accountWorkspaceStore, connectionStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const binding = { provider: 'jira', scope: SITE, credentials: { token: 'old-oauth', authType: 'oauth', cloudId: 'cid-1' } }
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme', bindings: [binding] }] })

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
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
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
      // Establish the account with a Basic link on another site, then give the account an OAuth Connection on SITE.
      const session = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }, { id: 'ws-2', name: 'Other', urlKey: 'other' }] })
      await handler({ body: { workspace: 'other', email: 'ada@acme.com', apiToken: 'tok-x', site: 'https://other.atlassian.net' }, session }, makeRes())
      await connectionStore.link(session.accountId, 'jira', SITE, { token: 'oauth-access', authType: 'oauth', cloudId: 'cid-1', tokenExpiresAt: Date.now() + 3600_000 }, { urlKey: 'elsewhere', provider: 'jira', scope: SITE })

      const res = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'basic-secret-tok', site: SITE }, session }, res)
      assert.equal(res.statusCode, 409)
      assert.equal(session.workspaces[0].bindings, undefined, 'nothing linked')
      assert.ok(!JSON.stringify(await db.collection('connections').find({}).toArray()).includes('basic-secret-tok'))
    })

    test('LIN-3127 refusal: Basic 409 (identity owned by another account) writes NO Connection record', async () => {
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const otherAccount = await accountStore.createAccount()
      await accountStore.linkIdentity(otherAccount._id, 'jira', 'jira-acct-1', {})
      const myAccount = await accountStore.createAccount()
      const calls = []
      const connectionStore = { link: async (...args) => { calls.push(args); return true }, put: async (...args) => { calls.push(args); return true }, readConnectionById: async () => null, readConnectionOutcome: async () => null }
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ accountId: myAccount._id, workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, res)

      assert.equal(res.statusCode, 409)
      assert.equal(calls.length, 0, 'no Connection residue on a refused Basic link')
    })

    test('a returning Jira identity (fresh session, previously-seen accountId) lands on their EXISTING account', async () => {
      const { accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')

      const firstSession = makeSession({ workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-1', site: SITE }, session: firstSession }, makeRes())
      const firstAccountId = firstSession.accountId

      // A second, unrelated fresh session links the SAME Jira human onto a different workspace.
      const secondSession = makeSession({ workspaces: [{ id: 'ws-2', name: 'Other', urlKey: 'other' }] })
      await handler({ body: { workspace: 'other', email: 'ada@acme.com', apiToken: 'tok-2', site: SITE }, session: secondSession }, makeRes())

      assert.equal(secondSession.accountId, firstAccountId, 'same Jira human resolves to the same durable account')
      const workspaces = await accountWorkspaceStore.listWorkspacesForAccount(firstAccountId)
      assert.deepEqual(workspaces.sort(), ['ws-1', 'ws-2'])
    })

    // LIN-2300: this synchronous, no-OAuth-round-trip site had zero
    // conflict/unknown-account coverage of either kind before this ticket.
    // Mergeable characterization first — a real merge candidate must NOT
    // have session.accountId cleared, matching respondToAccountConflict's
    // (routes/auth.js) own policy.
    test('a MERGEABLE conflict (Jira identity already linked to a DIFFERENT account) returns 409 and preserves session.accountId', async () => {
      const { accountStore, accountWorkspaceStore } = freshAccountStores()
      const otherAccount = await accountStore.createAccount()
      await accountStore.linkIdentity(otherAccount._id, 'jira', 'jira-acct-1', {})
      const myAccount = await accountStore.createAccount()

      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const res = makeRes()
      const session = makeSession({ accountId: myAccount._id, workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }] })

      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, res)

      assert.equal(res.statusCode, 409)
      assert.match(res.body, /Account Conflict/)
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
      assert.equal(session.accountId, myAccount._id, 'session.accountId preserved on a mergeable conflict')
    })

    // Non-mergeable: session.accountId points at an account that no longer
    // exists (deleted account, restored/repointed datastore) and no other
    // account owns the arriving identity. This site never regenerates the
    // session, so an uncleared stale id would 409 every retry.
    test('an unknown-account 409 clears the stale session.accountId (LIN-2300)', async () => {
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

      assert.equal(res.statusCode, 409)
      assert.match(res.body, /Account Conflict/)
      assert.equal(session.accountId, undefined, 'stale accountId cleared')
      assert.equal(session.identityAuthenticatedAt, undefined, 'freshness stamp cleared')
      assert.equal(session.oauthState, undefined, 'OAuth state cleared')
      assert.equal(session.oauthIntent, undefined, 'OAuth intent cleared')
      assert.equal(session.workspaces[0].provider, undefined, 'no binding written')
    })

    // LIN-2300 close-out — same-session self-heal: an unknown-account 409 on
    // attempt 1 must not doom every later attempt on the same session. Attempt
    // 2, after the stale id is cleared, mints and lands on a fresh account.
    test('self-heals: after an unknown-account 409 clears the session, a second attempt on the SAME session succeeds (LIN-2300)', async () => {
      const { accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore } = freshStores()
      const router = createJiraAuthRoutes({ ...withResolver(), provider: workingProvider(), accountStore, accountWorkspaceStore, connectionStore, ownerCredentialStore })
      const handler = getHandler(router, 'post', '/auth/jira/link')
      const session = makeSession({
        accountId: 'acct-DELETED',
        workspaces: [{ id: 'ws-1', name: 'Acme', urlKey: 'acme' }],
      })

      const attempt1 = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-123', site: SITE }, session }, attempt1)
      assert.equal(attempt1.statusCode, 409, 'attempt 1: the stale accountId fails as before')
      assert.equal(session.accountId, undefined, 'attempt 1: stale accountId cleared, opening the door to a retry')

      // Same session object, second attempt — the account is re-established fresh.
      const attempt2 = makeRes()
      await handler({ body: { workspace: 'acme', email: 'ada@acme.com', apiToken: 'tok-456', site: SITE }, session }, attempt2)

      assert.equal(attempt2.redirectedTo, '/workspace/acme/settings/sources?provider_ok=jira', 'attempt 2: succeeds and redirects')
      assert.ok(session.accountId, 'attempt 2: a fresh accountId is established on the same session')
      const account = await accountStore.getAccount(session.accountId)
      assert.ok(account, 'attempt 2: the newly established account is real and durable')
      assert.equal(session.workspaces[0].provider, 'jira', 'attempt 2: the retried binding is written')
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
