// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Loopback harness for the email magic-link routes (LIN-1892 S2).
 *
 * Mounts the REAL `createEmailAuthRoutes` behind REAL `express-session`,
 * configured by the same `createSessionOptions` factory `server.js` uses
 * (lib/session-options.js — verdict 0def5b66 S2-2/G1-a: no copied literal),
 * over a REAL MongoSessionStore and real MangoDB account/edge/preference/
 * magic-link stores in a tmpdir. The login-CSRF defence rests on cookie
 * behaviour a fake `req.session` can't reproduce (no cookie → empty session,
 * `saveUninitialized:false` → no Set-Cookie on a refusal), so these tests
 * speak HTTP to it with a cookie jar per "browser".
 *
 * Loopback shape follows tests/unit/lin-1890-jira-entry-layer.test.js
 * (`listen(0, '127.0.0.1')`, LIN-2023). Unlike that file, which injects a fake
 * `req.session`, the session layer here is real. Requests go through
 * `node:http`, not `fetch`, so a test can stub `globalThis.fetch` to throw.
 *
 * Two harness-only routes stand in for the provider sign-ins the email tests
 * need as setup: `POST /__test/sign-in` runs the real `establishAccount` in
 * the browser's session, and `GET /__test/session` returns the session as
 * JSON for assertions.
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import session from 'express-session';
import { MangoClient } from '@jkershaw/mangodb';
import { createSessionOptions } from '../../lib/session-options.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { ensureIndexes } from '../../lib/db-indexes.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { UserPreferencesStore } from '../../lib/user-preferences.js';
import { OwnerCredentialStore } from '../../lib/owner-credential-store.js';
import { ConnectionStore } from '../../lib/connection-store.js';
import { establishAccount } from '../../lib/account-session.js';
import { MagicLinkStore, MAGIC_LINK_COLLECTION } from '../../lib/email-auth.js';
import { createCaptureTransport } from '../../lib/email-transport.js';
import { createEmailAuthRoutes, createEmailSendLimiter } from '../../routes/email-auth.js';
import { SharedRateLimitStore, RATE_LIMIT_HITS_COLLECTION } from '../../lib/rate-limit-store.js';
import { createAccountMergeRoutes } from '../../routes/account-merge.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { createWorkspaceRestore } from '../../lib/account-workspace-restore.js';
import { createAccountReferentReader } from '../../lib/connection-credential.js';
import { WORKSPACE_RECONCILE_STAMP } from '../../lib/session-codec.js';

export const sha256 = value => createHash('sha256').update(value).digest('hex');

/**
 * @param {Object} [options]
 * @param {Object|null} [options.transport] - defaults to a capture transport; `null` = email off
 * @param {Function} [options.sendLimiter] - defaults to a pass-through (the rate-limit test injects a real one)
 * @param {Object} [options.sharedSendLimiter] - `createEmailSendLimiter` options (e.g. `{ skip }`): builds the real
 *   limiter over the shared store on this harness's database, as `server.js` does (LIN-4687); replaces `sendLimiter`
 * @param {{ms: number}} [options.storeClock] - drives MagicLinkStore expiry
 * @param {{ms: number}} [options.nonceClock] - drives the routes' nonce ages
 * @param {string|null} [options.linkOrigin] - the configured origin for emailed links
 * @param {'on'|'off'|'opt-in'} [options.promptStep] - the S3 provider-user prompt gate
 * @param {number|null} [options.minFormMs] - minimum GET-to-POST ms for a send (default 0 here; production 2000; null = the router's own default)
 * @param {number|null} [options.alarmPerHour] - the rolling-hour send-volume alarm threshold (default: never here; production 50; null = the router's own default)
 * @param {Object} [options.emailRoutes] - extra dependencies for `createEmailAuthRoutes` (LIN-4701: the Dismiss revoke's
 *   `revokeWorkspaceArtifacts` / `evictWorkspaceToken`), as server.js passes them
 * @param {boolean} [options.restore] - LIN-4701: wire the REAL workspace restore as server.js does: the reconcile
 *   middleware right after the session, and `workspaceRestore` into the email and merge routers (`stores.workspaceRestore`
 *   for a `mount`). Off by default, so the older tests see the routers exactly as before.
 * @param {Function} [options.mount] - optional `(app, stores) => void`, invoked after the
 *   email router so a test can compose another REAL router (e.g. the Linear OAuth
 *   callback for the S3-4 end-to-end re-proof witness) over the same real session.
 */
export async function startEmailAuthHarness({ transport = createCaptureTransport(), sendLimiter = (req, res, next) => next(), sharedSendLimiter = null, storeClock, nonceClock, linkOrigin = null, promptStep = 'off', minFormMs = 0, alarmPerHour = Infinity, restore = false, emailRoutes = {}, mount } = {}) {
  const dbDir = mkdtempSync(join(tmpdir(), 'email-auth-harness-'));
  const client = new MangoClient(dbDir);
  await client.connect();
  const db = client.db('email_auth');
  await ensureIndexes(db);

  const stores = {
    accountStore: new AccountStore({ collection: db.collection('accounts') }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: db.collection('account-workspaces') }),
    userPreferencesStore: new UserPreferencesStore({ collection: db.collection('user-preferences') }),
    ownerCredentialStore: new OwnerCredentialStore({ collection: db.collection('owner-credentials') }),
    connectionStore: new ConnectionStore({ collection: db.collection('connections') }),
    workspaceStore: new WorkspaceStore({ collection: db.collection('workspaces') }),
    magicLinkStore: new MagicLinkStore({
      collection: db.collection(MAGIC_LINK_COLLECTION),
      ...(storeClock ? { now: () => new Date(storeClock.ms) } : {}),
    }),
  };

  if (sharedSendLimiter) {
    sendLimiter = createEmailSendLimiter({
      ...sharedSendLimiter,
      store: new SharedRateLimitStore({ collection: db.collection(RATE_LIMIT_HITS_COLLECTION), secret: 'email-auth-harness-secret', prefix: 'email-send' }),
    });
  }

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(session(createSessionOptions({
    store: new MongoSessionStore({ collection: db.collection('sessions') }),
    secret: 'email-auth-harness-secret',
    env: { NODE_ENV: 'test' },
  })));

  // LIN-4701: the restore, built and mounted as server.js does (after the session, before everything else).
  const workspaceRestore = restore
    ? createWorkspaceRestore({
      accountStore: stores.accountStore,
      accountWorkspaceStore: stores.accountWorkspaceStore,
      workspaceStore: stores.workspaceStore,
      readAccountReferents: createAccountReferentReader({
        connectionStore: stores.connectionStore,
        resolveCanonicalAccountId: (id) => stores.accountStore.resolveCanonicalAccountId(id),
      }),
    })
    : null;
  if (workspaceRestore) app.use(workspaceRestore.reconcileMiddleware());
  stores.workspaceRestore = workspaceRestore;

  // LIN-4701: forget this browser's reconcile stamp, so its next page reconciles (a minute passing).
  app.post('/__test/reset-reconcile-stamp', (req, res) => {
    delete req.session[WORKSPACE_RECONCILE_STAMP];
    req.session.save(() => res.json({ ok: true }));
  });

  app.post('/__test/sign-in', async (req, res) => {
    const { provider, scope, workspaceId, urlKey, staleAuth, isPAT, noAuthStamp } = req.body;
    const established = await establishAccount(req.session, stores.accountStore, stores.accountWorkspaceStore, provider, scope, {}, workspaceId || null);
    if (workspaceId) {
      req.session.workspaces = [...(req.session.workspaces || []), { id: workspaceId, urlKey: urlKey || workspaceId, provider, ...(isPAT ? { isPAT: true } : {}) }];
    }
    if (staleAuth) req.session.identityAuthenticatedAt = 0;
    // G4 (LIN-1892 S3): simulate a legacy pre-LIN-2233 session that carries an
    // accountId with NO freshness stamp, so the D1 stamp-absent restore branch
    // is reachable in tests.
    if (noAuthStamp) delete req.session.identityAuthenticatedAt;
    res.json(established);
  });
  // LIN-4705: a session that holds workspaces but has no account (a PAT session, dev only): no `establishAccount`.
  app.post('/__test/plant-workspaces', (req, res) => {
    const { workspaceId, urlKey, isPAT } = req.body;
    req.session.workspaces = [{ id: workspaceId, urlKey: urlKey || workspaceId, provider: 'linear', ...(isPAT ? { isPAT: true } : {}) }];
    req.session.activeWorkspaceId = workspaceId;
    req.session.save(() => res.json({ ok: true }));
  });
  // Mirrors routes/test.js's /test/email-prompt-opt-in for the unit harness.
  app.post('/__test/prompt-opt-in', (req, res) => {
    req.session.emailPromptOptIn = true;
    req.session.save(() => res.json({ ok: true }));
  });
  app.get('/__test/session', (req, res) => {
    const { cookie, ...rest } = req.session;
    res.json(rest);
  });

  // S3 merge tests: plant a pending merge in this browser's session, exactly
  // as `respondToAccountConflict` would after a fresh real conflict. `workspace`
  // is a JSON string or absent/null for the null-workspace (email link) case.
  app.post('/__test/pending-merge', async (req, res) => {
    const { canonicalAccountId, mergedAccountId, workspace, provider, mode, returnUrlKey, refreshToken, staleAuth } = req.body;
    req.session.pendingMerge = {
      canonicalAccountId,
      mergedAccountId,
      workspace: workspace ? JSON.parse(workspace) : null,
      provider: provider || null,
      mode: mode || 'new',
      returnUrlKey: returnUrlKey || null,
      refreshToken: refreshToken || null,
      createdAt: Date.now(),
    };
    if (staleAuth) req.session.identityAuthenticatedAt = 0;
    await new Promise(resolve => req.session.save(resolve));
    res.json({ ok: true });
  });

  app.use(createAccountMergeRoutes({
    accountStore: stores.accountStore,
    accountWorkspaceStore: stores.accountWorkspaceStore,
    ownerCredentialStore: stores.ownerCredentialStore,
    userPreferencesStore: stores.userPreferencesStore,
    connectionStore: stores.connectionStore,
    workspaceRestore,
  }));

  app.use(createEmailAuthRoutes({
    ...stores,
    workspaceRestore,
    ...emailRoutes,
    transport,
    sendLimiter,
    linkOrigin,
    promptStep,
    // LIN-3771: 0 so the existing tests, which POST straight after the GET, are not
    // refused as too fast. LIN-3789: the volume alarm is Infinity for the same kind
    // of reason (a harness can send past 50 links, and the alarm's warning would
    // break exact `warn.lines` assertions); the anti-spam tests set both.
    // null = leave the router's own default in place (what production runs).
    ...(minFormMs === null ? {} : { minFormMs }),
    ...(alarmPerHour === null ? {} : { alarmPerHour }),
    ...(nonceClock ? { now: () => nonceClock.ms } : {}),
  }));

  // Optional composed router (real session, same stores) — e.g. the Linear
  // OAuth callback for the S3-4 end-to-end re-proof witness.
  if (mount) mount(app, stores);

  // A sentinel workspace-root route, mounted AFTER the email router so the S3
  // prompt middleware (inside createEmailAuthRoutes) gets first look. Lets a
  // test distinguish "the step redirected" from "the request passed through".
  app.get('/workspace/:urlKey/', (req, res) => res.send('<div data-testid="workspace-root"></div>'));

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    db,
    stores,
    transport,
    browser: () => new Browser(port),
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      await client.close();
      rmSync(dbDir, { recursive: true, force: true });
    },
  };
}

/** A cookie jar speaking HTTP to the harness. Each instance is one browser. */
export class Browser {
  constructor(port) {
    this.port = port;
    this.cookies = new Map();
  }

  get sid() {
    return this.cookies.get('connect.sid') || null;
  }

  request(method, path, { form, headers = {}, cookies = true, timeoutMs = 15000 } = {}) {
    const body = form ? new URLSearchParams(form).toString() : null;
    // A real browser sends an HTML Accept; routes that are HTML-only (the S3
    // prompt middleware) rely on it. Overridable per request.
    const allHeaders = { Accept: 'text/html', ...headers };
    if (body !== null) {
      allHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
      allHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    if (cookies && this.cookies.size) {
      allHeaders.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: this.port, method, path, headers: allHeaders }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const setCookie = res.headers['set-cookie'] || [];
          if (cookies) {
            for (const line of setCookie) {
              const [pair] = line.split(';');
              const eq = pair.indexOf('=');
              this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            location: res.headers.location || null,
            setCookie,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      // A route that hangs (e.g. an unhandled rejection inside the handler)
      // fails the test fast instead of wedging the whole suite.
      if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms: ${method} ${path}`)));
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });
  }

  get(path, options) { return this.request('GET', path, options); }
  post(path, form, options = {}) { return this.request('POST', path, { ...options, form }); }

  async session() {
    const res = await this.get('/__test/session');
    return JSON.parse(res.text);
  }

  /** GET the email form and return its send nonce (null when there is no form). */
  async openForm() {
    const res = await this.get('/auth/email');
    return { res, nonce: hiddenField(res.text, 'nonce') };
  }

  /** Open the form, submit `email`, and return the send response. */
  async requestLink(email) {
    const { nonce } = await this.openForm();
    return this.post('/auth/email/send', { email, nonce }, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  }

  /** GET the confirm page for token `t`; returns the response and its nonce. */
  async openConfirm(t) {
    const res = await this.get(`/auth/email/confirm?t=${encodeURIComponent(t)}`);
    return { res, nonce: hiddenField(res.text, 'nonce') };
  }

  /** POST the confirm form as the page's own same-origin submit would. */
  confirm(t, nonce, { headers = { 'Sec-Fetch-Site': 'same-origin' } } = {}) {
    const form = { t };
    if (nonce !== undefined && nonce !== null) form.nonce = nonce;
    return this.post('/auth/email/confirm', form, { headers });
  }
}

/** The value of `<input type="hidden" name="…" value="…">`, or null. */
export function hiddenField(html, name) {
  const match = html.match(new RegExp(`<input[^>]*name="${name}"[^>]*value="([^"]*)"`));
  return match ? match[1] : null;
}

/** The token `t` from the newest captured message to `email`. */
export function tokenFromOutbox(transport, email) {
  const message = transport.lastMessageTo(email);
  if (!message) return null;
  const match = message.text.match(/\/auth\/email\/confirm\?t=([A-Za-z0-9_-]+)/);
  return match ? match[1] : null;
}
