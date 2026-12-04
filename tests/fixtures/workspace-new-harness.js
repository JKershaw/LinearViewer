/**
 * Loopback harness for `POST /workspace/new` (LIN-4687, for LIN-4677).
 *
 * Mounts the REAL `createWorkspaceRoutes` behind REAL `express-session`, built
 * by the same `createSessionOptions` factory `server.js` uses, over a REAL
 * MongoSessionStore and real account, edge, registry and local stores on a
 * MangoDB tmpdir (`tests/fixtures/mango-tmpdir.js`). "A refusal writes nothing"
 * rests on cookie behaviour a fake `req.session` cannot show
 * (`saveUninitialized:false` → no row and no Set-Cookie), so tests speak HTTP
 * with a cookie jar per browser (`Browser`, tests/fixtures/email-auth-harness.js).
 *
 * `trust proxy` is 1, as in production (`server.js`), so a test picks the
 * client address with `X-Forwarded-For` (see {@link fromAddress}).
 */
import express from 'express';
import session from 'express-session';
import { createMangoTmpdir } from './mango-tmpdir.js';
import { Browser } from './email-auth-harness.js';
import { createSessionOptions } from '../../lib/session-options.js';
import { MongoSessionStore } from '../../lib/session-store.js';
import { ensureIndexes } from '../../lib/db-indexes.js';
import { AccountStore } from '../../lib/account-store.js';
import { AccountWorkspaceStore } from '../../lib/account-workspace-store.js';
import { WorkspaceStore } from '../../lib/workspace-store.js';
import { LocalStore } from '../../lib/local-store.js';
import { createWorkspaceRoutes } from '../../routes/workspace.js';
import { withResolver } from '../unit/lin-3382-resolver-harness.js';

export const HARNESS_SESSION_SECRET = 'workspace-new-harness-secret';

/** Headers that make a request come from `address` (trust proxy 1) and a same-origin form. */
export function fromAddress(address, extra = {}) {
  return { 'X-Forwarded-For': address, 'Sec-Fetch-Site': 'same-origin', ...extra };
}

/**
 * @param {Object} [options]
 * @param {Object} [options.routeOptions] - extra `createWorkspaceRoutes` deps (the limiter, nonce clock, ...)
 * @param {Function} [options.mount] - `(app, ctx) => void`, after the workspace router
 */
export async function startWorkspaceNewHarness({ routeOptions = {}, mount } = {}) {
  const mango = createMangoTmpdir('lin-4687-workspace-new-');
  await mango.connect();
  const db = mango.freshDb();
  await ensureIndexes(db);

  const collections = {
    sessions: db.collection('sessions'),
    accounts: db.collection('accounts'),
    edges: db.collection('account-workspaces'),
    registry: db.collection('workspaces'),
    seeds: db.collection('local-issues'),
  };
  const stores = {
    accountStore: new AccountStore({ collection: collections.accounts }),
    accountWorkspaceStore: new AccountWorkspaceStore({ collection: collections.edges }),
    workspaceStore: new WorkspaceStore({ collection: collections.registry }),
    localStore: new LocalStore({ collection: collections.seeds }),
  };

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.urlencoded({ extended: false }));
  app.use(session(createSessionOptions({
    store: new MongoSessionStore({ collection: collections.sessions }),
    secret: HARNESS_SESSION_SECRET,
    env: { NODE_ENV: 'test' },
  })));
  app.use(createWorkspaceRoutes({ ...withResolver(), ...stores, ...routeOptions }));
  if (mount) mount(app, { stores, collections });

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    db,
    stores,
    collections,
    browser: () => new Browser(port),
    /** Rows in every collection a create writes to. */
    async counts() {
      const out = {};
      for (const [name, collection] of Object.entries(collections)) out[name] = await collection.countDocuments({});
      return out;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      await mango.close();
    },
  };
}
