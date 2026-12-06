// SPDX-License-Identifier: AGPL-3.0-or-later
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
 * `trust proxy` is `PROXY_HOPS`, as in production (`server.js`), so a test picks the
 * client address with Railway's two-entry `X-Forwarded-For`, a new edge hop on
 * every request (see {@link fromAddress}, tests/fixtures/railway-edge.js).
 *
 * The limiter counts in the shared store (`lib/rate-limit-store.js`) on the
 * same database, as `server.js` wires it. `replicas: 2` starts two apps over
 * that one database, each with its own limiter and store instance, which is
 * what production's replicas are (finding-b883452c): `browser(i)` talks to
 * replica `i`.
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
import { createWorkspaceRoutes, createWorkspaceCreationLimiter } from '../../routes/workspace.js';
import { SharedRateLimitStore, RATE_LIMIT_HITS_COLLECTION } from '../../lib/rate-limit-store.js';
import { withResolver } from '../unit/lin-3382-resolver-harness.js';
import { PROXY_HOPS, viaRailway } from './railway-edge.js';

export const HARNESS_SESSION_SECRET = 'workspace-new-harness-secret';

/** Headers that make a request come from `address` (behind a new Railway edge hop) and a same-origin form. */
export function fromAddress(address, extra = {}) {
  return { 'X-Forwarded-For': viaRailway(address), 'Sec-Fetch-Site': 'same-origin', ...extra };
}

/**
 * @param {Object} [options]
 * @param {Object} [options.routeOptions] - extra `createWorkspaceRoutes` deps (nonce clock, ...). A
 *   `creationLimiter` here replaces the harness's own.
 * @param {Object} [options.limiterOptions] - extra `createWorkspaceCreationLimiter` options (e.g. `skip`); the
 *   harness passes the shared store
 * @param {(ctx: { db: Object, collection: Object, replica: number }) => Object} [options.makeStore] - build a
 *   replica's store (default: a SharedRateLimitStore over {@link RATE_LIMIT_HITS_COLLECTION})
 * @param {number} [options.replicas=1] - apps over the one database
 * @param {Function} [options.mount] - `(app, ctx) => void`, after the workspace router
 */
export async function startWorkspaceNewHarness({ routeOptions = {}, limiterOptions = {}, makeStore, replicas = 1, mount } = {}) {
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

  const rateLimitHits = db.collection(RATE_LIMIT_HITS_COLLECTION);
  const buildStore = makeStore ?? (() => new SharedRateLimitStore({ collection: rateLimitHits, secret: HARNESS_SESSION_SECRET, prefix: 'workspace-new' }));

  const servers = [];
  for (let replica = 0; replica < replicas; replica++) {
    const app = express();
    app.set('trust proxy', PROXY_HOPS);
    app.use(express.urlencoded({ extended: false }));
    app.use(session(createSessionOptions({
      store: new MongoSessionStore({ collection: collections.sessions }),
      secret: HARNESS_SESSION_SECRET,
      env: { NODE_ENV: 'test' },
    })));
    const creationLimiter = routeOptions.creationLimiter
      ?? createWorkspaceCreationLimiter({ ...limiterOptions, store: buildStore({ db, collection: rateLimitHits, replica }) });
    app.use(createWorkspaceRoutes({ ...withResolver(), ...stores, ...routeOptions, creationLimiter }));
    if (mount) mount(app, { stores, collections, replica });

    servers.push(await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    }));
  }
  const ports = servers.map(s => s.address().port);
  const port = ports[0];

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    db,
    stores,
    collections,
    rateLimitHits,
    ports,
    /** A cookie jar talking to replica `replica` (default the first). */
    browser: (replica = 0) => new Browser(ports[replica]),
    /** Rows in every collection a create writes to. */
    async counts() {
      const out = {};
      for (const [name, collection] of Object.entries(collections)) out[name] = await collection.countDocuments({});
      return out;
    },
    async close() {
      for (const server of servers) {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(resolve));
      }
      await mango.close();
    },
  };
}
