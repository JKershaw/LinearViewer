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
 *     has only test callers), so this is expected to count zero.
 * Session rows join it in the later pieces of LIN-1522.
 *
 * It matches by FORM only (`isCredentialEnvelope`), never by opening a value,
 * so a wrong key can never make an envelope look like plaintext and get it
 * deleted.
 *
 * Not run at boot: dropping stored user content is not routine boot cleanup
 * (lib/drop-shares-collection.js). The operator runs
 * `scripts/purge-plaintext-credentials.mjs` after deploy, which hands this the
 * four collections (connection wiring stays out of `lib/`, see
 * tests/unit/connection-access-guard.test.js). `dryRun` defaults to true and
 * only counts; the report holds counts only, never an id or a value.
 */

import { isCredentialEnvelope } from './credential-envelope.js';
import { workspaceRowHoldsCredentials } from './workspace-store.js';
import { OPENROUTER_KEY_FIELD } from './user-preferences.js';

const PREFIX = '[purge-plaintext-credentials]';

function present(value) {
  return value !== undefined && value !== null;
}

/** A stored secret that is present and not an envelope. */
function plaintext(value) {
  return present(value) && !isCredentialEnvelope(value);
}

/** The collection names the script hands in, by the key this module takes them under. */
export const PURGED_COLLECTIONS = {
  ownerCredentials: 'owner-credentials',
  connections: 'connections',
  userPreferences: 'user-preferences',
  workspaces: 'workspaces',
};

/**
 * @param {Object} options
 * @param {{ownerCredentials: Object, connections: Object, userPreferences: Object, workspaces: Object}} options.collections - MongoDB/MangoDB collections, see {@link PURGED_COLLECTIONS}
 * @param {boolean} [options.dryRun=true] - count only; false to remove
 * @param {Object} [options.logger=console]
 * @returns {Promise<Object>} counts per collection, and the mode
 */
export async function purgePlaintextCredentials({ collections, dryRun = true, logger = console } = {}) {
  const { ownerCredentials, connections, userPreferences: preferences, workspaces } = collections;
  const report = {
    mode: dryRun ? 'dry-run' : 'apply',
    ownerCredentialRows: 0,
    ownerCredentialLegacySpendMarkers: 0,
    connectionRows: 0,
    openRouterKeys: 0,
    workspaceRows: 0,
  };

  const ownerRows = await ownerCredentials
    .find({}, { projection: { _id: 1, token: 1, refreshToken: 1, pendingSpend: 1 } })
    .toArray();
  const ownerDead = ownerRows.filter((row) => plaintext(row.token) || plaintext(row.refreshToken)).map((row) => row._id);
  const ownerDeadSet = new Set(ownerDead);
  const ownerMarkers = ownerRows
    .filter((row) => !ownerDeadSet.has(row._id) && present(row.pendingSpend?.refreshToken))
    .map((row) => row._id);
  report.ownerCredentialRows = ownerDead.length;
  report.ownerCredentialLegacySpendMarkers = ownerMarkers.length;

  const connectionDead = (await connections.find({}, { projection: { _id: 1, credentials: 1 } }).toArray())
    .filter((row) => plaintext(row.credentials?.token))
    .map((row) => row._id);
  report.connectionRows = connectionDead.length;

  const prefsDead = (await preferences.find({}, { projection: { _id: 1, preferences: 1 } }).toArray())
    .filter((row) => plaintext(row.preferences?.openRouterApiKey))
    .map((row) => row._id);
  report.openRouterKeys = prefsDead.length;

  const workspaceDead = (await workspaces.find({}).toArray())
    .filter(workspaceRowHoldsCredentials)
    .map((row) => row._id);
  report.workspaceRows = workspaceDead.length;

  if (!dryRun) {
    if (ownerDead.length) await ownerCredentials.deleteMany({ _id: { $in: ownerDead } });
    for (const _id of ownerMarkers) {
      await ownerCredentials.updateOne({ _id }, { $set: { pendingSpend: null } });
    }
    if (connectionDead.length) await connections.deleteMany({ _id: { $in: connectionDead } });
    for (const _id of prefsDead) {
      await preferences.updateOne(
        { _id },
        { $unset: { [OPENROUTER_KEY_FIELD]: '', 'preferences.openRouterDurableConsentAt': '' }, $set: { updatedAt: new Date() } }
      );
    }
    if (workspaceDead.length) await workspaces.deleteMany({ _id: { $in: workspaceDead } });
  }

  try {
    logger.log(
      `${PREFIX} mode=${report.mode} owner-credentials=${report.ownerCredentialRows}` +
      ` legacy-spend-markers=${report.ownerCredentialLegacySpendMarkers} connections=${report.connectionRows}` +
      ` openRouterApiKey=${report.openRouterKeys} workspaces=${report.workspaceRows}`
    );
  } catch {
    // A throwing logger must not fail the operator's run.
  }
  return report;
}
