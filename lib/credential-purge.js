// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Removes stored credentials that are not encrypted envelopes (LIN-1522 plan
 * D8, LIN-4661). Existing plaintext is dropped, not migrated: the stores read
 * it as absent from the first read after deploy (lib/credential-envelope.js),
 * so it is inert, and this removes the dead copies. Users re-link.
 *
 * What it removes:
 *   - `owner-credentials` rows whose `token` or `refreshToken` is stored and is
 *     not an envelope (this includes the pre-LIN-1887 2-part rows); and, on a
 *     row it keeps, a pre-LIN-4659 `pendingSpend` marker that still carries a
 *     plaintext `refreshToken` copy (the field is unset, the row stays);
 *   - `connections` rows whose `credentials.token` is stored and is not an
 *     envelope;
 *   - the `preferences.openRouterApiKey` field of a `user-preferences` row when
 *     it is not an envelope, with its `openRouterDurableConsentAt` (consent has
 *     no meaning without the key, as `clearOpenRouterApiKey` already says);
 *   - `workspaces` rows holding any credential (`workspaceRowHoldsCredentials`,
 *     lib/workspace-store.js). Production never wrote one (`createWorkspace`
 *     has only test callers), so this is expected to count zero;
 *   - `sessions` rows holding a secret that is not an envelope
 *     (`sessionHoldsPlaintextSecret`, lib/session-codec.js; LIN-4662). The
 *     session codec already reads them as dead and `MongoSessionStore.get`
 *     destroys one when its cookie comes back; this removes the rows nobody
 *     reads again. The person signs in again and re-links. Also, counted in
 *     the same `sessionRows`, rows holding a Jira Basic token in a
 *     legacy-shape binding, plaintext or sealed (`sessionHoldsDeadJiraBasicToken`,
 *     LIN-4663, decision-15b9423e): the codec reads those as dead too, by the
 *     same shape predicate, so the two cannot disagree.
 *
 * It matches by FORM only (`isCredentialEnvelope`), never by opening a value,
 * so a wrong key can never make an envelope look like plaintext and get it
 * deleted.
 *
 * Not run at boot: dropping stored user content is not routine boot cleanup
 * (lib/drop-shares-collection.js). The operator runs
 * `scripts/purge-plaintext-credentials.mjs` after deploy, which hands this the
 * five collections (connection wiring stays out of `lib/`, see
 * tests/unit/connection-access-guard.test.js). `dryRun` defaults to true and
 * only counts; the report holds counts only, never an id or a value.
 */

import { isCredentialEnvelope } from './credential-envelope.js';
import { workspaceRowHoldsCredentials } from './workspace-store.js';
import { OPENROUTER_KEY_FIELD, OPENROUTER_CONSENT_FIELD } from './user-preferences.js';
import { OWNER_CREDENTIAL_SECRET_FIELDS } from './owner-credential-store.js';
import { sessionHoldsPlaintextSecret, sessionHoldsDeadJiraBasicToken } from './session-codec.js';

const PREFIX = '[purge-plaintext-credentials]';

function present(value) {
  return value !== undefined && value !== null;
}

/** The value at a dotted path (`credentials.token`) in a row, or undefined. */
function valueAt(row, path) {
  return path.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), row);
}

/** A stored secret that is present and not an envelope. */
function plaintext(value) {
  return present(value) && !isCredentialEnvelope(value);
}

/**
 * @param {Object} options
 * @param {{ownerCredentials: Object, connections: Object, userPreferences: Object, workspaces: Object, sessions: Object}} options.collections - MongoDB/MangoDB collections, named by the script (scripts/purge-plaintext-credentials.mjs)
 * @param {string} options.connectionTokenPath - the connection token's field path (`CONNECTION_TOKEN_PATH`, lib/connection-store.js), passed by the script because connection wiring stays out of `lib/`
 * @param {boolean} [options.dryRun=true] - count only; false to remove
 * @param {Object} [options.logger=console]
 * @returns {Promise<Object>} counts per collection, and the mode
 */
export async function purgePlaintextCredentials({ collections, connectionTokenPath, dryRun = true, logger = console } = {}) {
  if (typeof connectionTokenPath !== 'string' || !connectionTokenPath) throw new Error('purgePlaintextCredentials needs connectionTokenPath');
  const { ownerCredentials, connections, userPreferences: preferences, workspaces, sessions } = collections;
  if (!sessions) throw new Error('purgePlaintextCredentials needs the sessions collection');
  const report = {
    mode: dryRun ? 'dry-run' : 'apply',
    ownerCredentialRows: 0,
    ownerCredentialLegacySpendMarkers: 0,
    connectionRows: 0,
    openRouterKeys: 0,
    workspaceRows: 0,
    sessionRows: 0,
  };

  const ownerRows = await ownerCredentials
    .find({}, { projection: { _id: 1, pendingSpend: 1, ...Object.fromEntries(OWNER_CREDENTIAL_SECRET_FIELDS.map((field) => [field, 1])) } })
    .toArray();
  const ownerDead = ownerRows
    .filter((row) => OWNER_CREDENTIAL_SECRET_FIELDS.some((field) => plaintext(row[field])))
    .map((row) => row._id);
  const ownerDeadSet = new Set(ownerDead);
  const ownerMarkers = ownerRows
    .filter((row) => !ownerDeadSet.has(row._id) && present(row.pendingSpend?.refreshToken))
    .map((row) => row._id);
  report.ownerCredentialRows = ownerDead.length;
  report.ownerCredentialLegacySpendMarkers = ownerMarkers.length;

  const connectionDead = (await connections.find({}, { projection: { _id: 1, credentials: 1 } }).toArray())
    .filter((row) => plaintext(valueAt(row, connectionTokenPath)))
    .map((row) => row._id);
  report.connectionRows = connectionDead.length;

  const prefsDead = (await preferences.find({}, { projection: { _id: 1, preferences: 1 } }).toArray())
    .filter((row) => plaintext(valueAt(row, OPENROUTER_KEY_FIELD)))
    .map((row) => row._id);
  report.openRouterKeys = prefsDead.length;

  const workspaceDead = (await workspaces.find({}).toArray())
    .filter(workspaceRowHoldsCredentials)
    .map((row) => row._id);
  report.workspaceRows = workspaceDead.length;

  const sessionDead = (await sessions.find({}, { projection: { _id: 1, session: 1 } }).toArray())
    .filter((row) => sessionHoldsPlaintextSecret(row.session) || sessionHoldsDeadJiraBasicToken(row.session))
    .map((row) => row._id);
  report.sessionRows = sessionDead.length;

  if (!dryRun) {
    if (ownerDead.length) await ownerCredentials.deleteMany({ _id: { $in: ownerDead } });
    for (const _id of ownerMarkers) {
      await ownerCredentials.updateOne({ _id }, { $set: { pendingSpend: null } });
    }
    if (connectionDead.length) await connections.deleteMany({ _id: { $in: connectionDead } });
    for (const _id of prefsDead) {
      await preferences.updateOne(
        { _id },
        { $unset: { [OPENROUTER_KEY_FIELD]: '', [OPENROUTER_CONSENT_FIELD]: '' }, $set: { updatedAt: new Date() } }
      );
    }
    if (workspaceDead.length) await workspaces.deleteMany({ _id: { $in: workspaceDead } });
    if (sessionDead.length) await sessions.deleteMany({ _id: { $in: sessionDead } });
  }

  try {
    logger.log(
      `${PREFIX} mode=${report.mode} owner-credentials=${report.ownerCredentialRows}` +
      ` legacy-spend-markers=${report.ownerCredentialLegacySpendMarkers} connections=${report.connectionRows}` +
      ` openRouterApiKey=${report.openRouterKeys} workspaces=${report.workspaceRows} sessions=${report.sessionRows}`
    );
  } catch {
    // A throwing logger must not fail the operator's run.
  }
  return report;
}
