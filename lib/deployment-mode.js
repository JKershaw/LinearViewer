// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one "is this a deployment" signal (LIN-4679, folding in LIN-4583).
 *
 * Every production-only safety check (secure cookies, trust proxy, the HTTPS
 * redirect, HSTS, the SESSION_SECRET, credential-key, PAT and console-email
 * refusals) and the test-route mount read their answer here, never from
 * `NODE_ENV` directly. `tests/unit/deployment-mode-guard.test.js` fails on a
 * new direct read anywhere else.
 *
 * The answer fails closed. `NODE_ENV` must be exactly one of `production`,
 * `development` or `test`; unset, blank, another case (`Production`) or any
 * other value (`prod`, `staging`) throws, because a misspelling used to switch
 * every check off silently. A process carrying a variable that only a hosted
 * deployment injects ({@link HOSTING_MARKERS}) must be in `production` mode.
 * `server.js` resolves the mode first at boot and exits 1 on a throw, before
 * any other refusal and before the database is touched; a site reached later
 * with an ambiguous env (a script, a test) throws rather than answering
 * "not production".
 *
 * Pure: every function takes `env` (default `process.env`) and keeps no state,
 * so there is no installed copy to drift from the environment.
 */

export const DEPLOYMENT_MODES = Object.freeze(['production', 'development', 'test']);

/**
 * Variables a hosted deployment injects and a developer's shell does not.
 * Railway sets these on every deployed service. Deliberately NOT any
 * `RAILWAY_` prefix: `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN` are CLI credentials
 * that live in developer shells and CI (plan-review on LIN-4679).
 * `railway run node server.js` on a laptop does carry them, so it is refused
 * unless run in production mode: right for a process holding production
 * variables.
 */
export const HOSTING_MARKERS = Object.freeze(['RAILWAY_ENVIRONMENT_ID', 'RAILWAY_DEPLOYMENT_ID']);

/** The explicit flag that mounts the session-forging `/test/*` routes. */
export const TEST_ROUTES_FLAG = 'HARBOUR_TEST_ROUTES';

function present(env, name) {
  return typeof env[name] === 'string' && env[name].trim() !== '';
}

/**
 * @param {Object} [env=process.env]
 * @returns {'production'|'development'|'test'}
 * @throws {Error} when `NODE_ENV` is not exactly one of {@link DEPLOYMENT_MODES},
 *   or a hosting marker is present and the mode is not `production`
 */
export function resolveDeploymentMode(env = process.env) {
  const given = env.NODE_ENV;
  if (!DEPLOYMENT_MODES.includes(given)) {
    const shown = typeof given === 'string' && given !== '' ? `is "${given}"` : 'is not set';
    throw new Error(
      `NODE_ENV ${shown}: set it to exactly one of ${DEPLOYMENT_MODES.join(', ')}. ` +
      'Production-only safety (secure cookies, HTTPS, the SESSION_SECRET and CREDENTIAL_ENCRYPTION_KEY refusals) keys on it, ' +
      'so an unset or misspelled value is refused rather than guessed (LIN-4679). Local development: NODE_ENV=development.'
    );
  }
  const marker = HOSTING_MARKERS.find((name) => present(env, name));
  if (marker && given !== 'production') {
    throw new Error(
      `NODE_ENV is "${given}" but ${marker} is set, so this process is a hosted deployment: set NODE_ENV=production there (LIN-4679).`
    );
  }
  return given;
}

/** @param {Object} [env=process.env] @returns {boolean} */
export function isProduction(env = process.env) {
  return resolveDeploymentMode(env) === 'production';
}

/** @param {Object} [env=process.env] @returns {boolean} */
export function isTestMode(env = process.env) {
  return resolveDeploymentMode(env) === 'test';
}

/**
 * Whether the session-forging `/test/*` routes mount: only in test mode AND
 * with `HARBOUR_TEST_ROUTES=1`. Test mode alone is not enough, so a process
 * started with `NODE_ENV=test` by mistake does not hand out sessions.
 *
 * @param {Object} [env=process.env]
 * @returns {boolean}
 */
export function testRoutesEnabled(env = process.env) {
  return isTestMode(env) && env[TEST_ROUTES_FLAG] === '1';
}
