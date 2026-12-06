// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The route census hook (LIN-4640): a test-only `--import` module that lists every route the live
 * app registered, as method and path, when the app starts listening.
 *
 * The signed-out route census (tests/unit/lin-4640-signed-out-route-census.test.js) boots the real
 * `server.js` as a child process with this module in its NODE_OPTIONS. Booting is what makes the
 * list honest: routes registered from tables, nested routers and path-mounted routers all appear,
 * which a grep of the source does not see. Nothing in `server.js` changes for it.
 *
 * What it writes to `ROUTE_CENSUS_OUT` (JSON): `{ routes: [{method, path}], mounts: [{path, name}], layers: [string] }`.
 *   - `routes`: one entry per verb and path form. `ALL` for `app.all`.
 *   - `mounts`: the path-scoped middleware layers (`app.use('/x', fn)`), which answer requests
 *     without being routes. Root middleware (`app.use(fn)`) is not listed: it runs for every path.
 *   - `layers`: the app's own top-level layers in order, one label each (`layerLabel`), so the census
 *     can pin what runs before the signed-out gate (LIN-4683): a layer there can still answer a
 *     signed-out request, and one after it cannot answer a path the public list does not name.
 *
 * It lists method and path only and never hands a handler to anyone, the LIN-2505 rule
 * `tests/unit/lib/entrance-route-sweep.js` states. Like `enumerateRoutes` there, it throws on a
 * layer it cannot turn into a literal path (a router or app mounted at a regex or an array, a
 * route whose path is a regex), so a new kind of layer fails the census instead of going unseen:
 * the error is written to `ROUTE_CENSUS_OUT` as `{ error }` and the process exits 1.
 *
 * With `ROUTE_CENSUS_ESCAPES` set, every socket the process opens to a non-loopback host is
 * appended to that file as it happens (`guardSockets` from tests/fixtures/network-guard.js, the
 * hermetic suite's own predicate), so the census can assert the booted server reached nothing
 * outside the machine. Appended at connect time, not at exit: the census kills the server.
 *
 * With `ROUTE_CENSUS_OFFLINE` set, `fetch` to anything but loopback rejects before it opens a
 * socket, as a network failure does. A production boot warms the OpenRouter model catalog with a
 * live fetch (server.js); the census must not reach it, and the catalog treats a failed fetch as
 * empty. The socket record above still catches any other way out.
 *
 * The mount path of a path-mounted router is read from the `use` call that registered it, not
 * from the layer's compiled regexp (which cannot be turned back into a path).
 */
import { createRequire } from 'node:module';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { guardSockets } from '../../fixtures/network-guard.js';

const require = createRequire(join(process.cwd(), 'package.json'));
const express = require('express');
const RouterProto = require('express/lib/router');

/** The mount path each `use` layer was registered under: a string, or the raw non-string value. */
const mountOf = new WeakMap();

const originalUse = RouterProto.use;
RouterProto.use = function censusUse(...args) {
  const before = this.stack.length;
  const result = originalUse.apply(this, args);
  // Router.use's own rule: a first argument that is not a function is the path.
  const first = args[0];
  const path = typeof first === 'function' ? '/' : (Array.isArray(first) && first.length === 1 ? first[0] : first);
  for (let i = before; i < this.stack.length; i++) mountOf.set(this.stack[i], path);
  return result;
};

/**
 * Every route and path-scoped middleware under `stack`. Exported for the census's self-test, which
 * feeds it a synthetic app; the live run calls it at listen.
 *
 * @param {object[]} stack an Express router's layer stack
 * @param {WeakMap<object, unknown>} [mounts] the mount path each layer was registered under
 * @returns {{routes: {method: string, path: string}[], mounts: {path: string, name: string}[]}}
 * @throws {Error} on a layer it cannot turn into a literal path
 */
export function walkStack(stack, mounts = mountOf) {
  const routes = [];
  const scoped = [];
  // A router mounted at '/' adds nothing to its routes' paths.
  const under = (prefix, mount) => (mount === '/' ? prefix : prefix + mount);
  const join2 = (prefix, path) => (path === '/' && prefix ? prefix : prefix + path);
  const walk = (layers, prefix) => {
    for (const layer of layers) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const path of paths) {
          if (typeof path !== 'string') throw new Error(`unclassifiable route path ${String(path)} under "${prefix || '/'}"`);
          for (const method of Object.keys(layer.route.methods)) {
            if (!layer.route.methods[method]) continue;
            routes.push({ method: method === '_all' ? 'ALL' : method.toUpperCase(), path: join2(prefix, path) });
          }
        }
        continue;
      }
      const mount = mounts.get(layer);
      const nested = Array.isArray(layer.handle?.stack) ? layer.handle.stack
        : Array.isArray(layer.handle?._router?.stack) ? layer.handle._router.stack : null;
      if (nested || layer.name === 'mounted_app') {
        if (typeof mount !== 'string') throw new Error(`unclassifiable layer: a ${layer.name || 'router'} mounted at ${String(layer.regexp)} (no literal mount path)`);
        if (!nested) throw new Error(`unclassifiable layer: a mounted app at "${mount}" whose stack cannot be read`);
        walk(nested, under(prefix, mount));
        continue;
      }
      if (typeof mount !== 'string') throw new Error(`unclassifiable layer: ${layer.name || '<anonymous>'} mounted at ${String(layer.regexp)} (no literal mount path)`);
      const full = under(prefix, mount);
      if (full !== '') scoped.push({ path: full, name: layer.name || '<anonymous>' });
    }
  };
  walk(stack, '');
  return { routes, mounts: scoped };
}

/**
 * One top-level layer as a label: `route METHOD,... path` for a route, else the layer's function
 * name (`<anonymous>` for none), with ` at <path>` when it is mounted below the root.
 *
 * @param {object} layer
 * @param {WeakMap<object, unknown>} [mounts]
 * @returns {string}
 */
export function layerLabel(layer, mounts = mountOf) {
  if (layer.route) {
    const methods = Object.keys(layer.route.methods).filter(m => layer.route.methods[m]).map(m => (m === '_all' ? 'ALL' : m.toUpperCase()));
    return `route ${methods.join(',')} ${String(layer.route.path)}`;
  }
  const mount = mounts.get(layer);
  const name = layer.name || '<anonymous>';
  return mount === '/' || mount === undefined ? name : `${name} at ${String(mount)}`;
}

const out = process.env.ROUTE_CENSUS_OUT;
if (out) {
  const originalListen = express.application.listen;
  express.application.listen = function censusListen(...args) {
    try {
      writeFileSync(out, JSON.stringify({ ...walkStack(this._router.stack), layers: this._router.stack.map(layer => layerLabel(layer)) }));
    } catch (err) {
      writeFileSync(out, JSON.stringify({ error: err.message }));
      process.exit(1);
    }
    return originalListen.apply(this, args);
  };
}

const escapes = process.env.ROUTE_CENSUS_ESCAPES;
if (escapes) {
  writeFileSync(escapes, '');
  const guard = guardSockets();
  const originalPush = guard.connections.push.bind(guard.connections);
  guard.connections.push = (...hits) => {
    for (const hit of hits) appendFileSync(escapes, `${JSON.stringify(hit)}\n`);
    return originalPush(...hits);
  };
}

if (process.env.ROUTE_CENSUS_OFFLINE) {
  const originalFetch = globalThis.fetch;
  const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  globalThis.fetch = function censusFetch(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (!LOOPBACK.has(url.hostname)) {
      process.stderr.write(`[route-census] refused an outbound fetch to ${url.host}\n`);
      return Promise.reject(new TypeError('fetch failed (the route census runs offline)'));
    }
    return originalFetch(input, init);
  };
}
