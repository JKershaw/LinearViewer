#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Operator rollback for the LIN-3124 connection-backed cutover (plan D11).
 *
 * Pre-cutover code cannot read a connection-backed binding
 * (`{provider, scope, connectionId}`, credential on the Connection). The named
 * rollback is therefore, in order:
 *
 *   1. set `CONNECTION_BACKED_WRITES=off` BEFORE (or with) any code revert, so
 *      no new connection-backed binding is created;
 *   2. list the affected workspaces: `connections` rows whose `referents` is
 *      non-empty (this script's report, `affected`);
 *   3. drain traffic (so no live session re-saves over the revert), then run
 *      this script: for every connection-backed binding in every stored
 *      session it writes the Connection's credential back into the binding (and
 *      the scalar mirror when it is the D2-marked active binding) and, for the
 *      refresh-token kinds (linear, jira), copies the connection-keyed owner
 *      record to the legacy key `${accountId}::${urlKey}::${provider}` FIRST, so
 *      a reverted binding always has a durable refresh token. LAST it removes the
 *      reverted binding's referent from the Connection, and deletes the
 *      Connection and its connection-keyed record once no referent is left, so
 *      the connection-first read arm can no longer find the reverted workspace:
 *      exactly one live copy of each rotating refresh token (the legacy one);
 *   4. anything skipped is re-linked by the user (the report says why).
 *
 * Properties (pinned by tests/unit/revert-connection-backed.test.js, T28):
 *   - DRY RUN BY DEFAULT: nothing is written without `--execute`;
 *   - IDEMPOTENT: a second run finds no connection-backed binding and writes
 *     nothing; a legacy record already holding the same refresh token is not
 *     rewritten;
 *   - ONE LIVE COPY (review blocker 6): a reverted binding's referent is
 *     removed and its Connection + connection-keyed record are deleted only
 *     when unreferenced (a Connection still referenced by another, unreverted
 *     binding keeps both); nothing is deleted before the legacy record and the
 *     session have been written; a legacy key already holding a DIFFERENT
 *     refresh token (a co-resident legacy site's grant) is never overwritten —
 *     that binding is skipped instead, and keeps its Connection;
 *   - SECRET-SAFE REPORT: urlKeys, provider names and reasons only — never a
 *     token, a session id or an account id.
 *
 * NOT a route and not auto-executed anywhere; it has no import site in the app.
 * Uses the same MONGODB_URI / HARBOUR_DATA_DIR convention as server.js and
 * scripts/repair-account-merge-lin2233.js.
 *
 * Usage (it opens stored credentials, so it needs the deployment's mode and key:
 * an unset NODE_ENV is refused, LIN-4679, rather than run under the development key):
 *   NODE_ENV=production CREDENTIAL_ENCRYPTION_KEY=<prod> node scripts/revert-connection-backed.js            # dry run (report only)
 *   NODE_ENV=production CREDENTIAL_ENCRYPTION_KEY=<prod> node scripts/revert-connection-backed.js --execute  # write
 */

import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { OwnerCredentialStore } from '../lib/owner-credential-store.js'
import { ConnectionStore } from '../lib/connection-store.js'
import { isConnectionBacked, activeConnectionBackedBinding } from '../lib/connection-binding.js'
import { readSessionRows, writeSessionContent } from '../lib/session-codec.js'
import { ensureCredentialKeyCanary } from '../lib/credential-key-canary.js'

const REFRESH_TOKEN_KINDS = new Set(['linear', 'jira'])

/**
 * Plans (and, with `execute`, applies) the revert over every stored session.
 *
 * @param {Object} deps
 * @param {Object} deps.db - a MongoDB/MangoDB database handle
 * @param {boolean} [deps.execute=false]
 * @param {(line: string) => void} [deps.log]
 * @returns {Promise<Object>} the secret-safe report
 */
export async function runRevert({ db, execute = false, log = console.log }) {
  // LIN-4660: session rows are read and written through the session codec (lib/session-codec.js), never raw.
  const sessionsCollection = db.collection('sessions')
  const connections = db.collection('connections')
  const ownerCredentialStore = new OwnerCredentialStore({ collection: db.collection('owner-credentials') })
  const connectionStore = new ConnectionStore({ collection: connections })

  // LIN-4659: connections are read through the store's readers, never raw; a failed
  // read rethrows so a rollback never reports "nothing to revert" on a database error.
  const affectedRows = (await connectionStore.readReferencedConnections({ rethrow: true }))
    .filter(row => Array.isArray(row.referents) && row.referents.length > 0)
  const report = {
    execute,
    affected: affectedRows.map(row => ({
      provider: row.provider,
      referents: (row.referents || []).map(r => ({ urlKey: r.urlKey, provider: r.provider, scope: r.scope })),
    })),
    sessionsScanned: 0,
    sessionsChanged: 0,
    reverted: [],
    skipped: [],
    legacyRecordsWritten: 0,
    connectionsReleased: 0,
  }

  // Every row, expired-but-unswept included, exactly as the raw scan read them.
  for (const row of await readSessionRows(sessionsCollection, { includeExpired: true })) {
    const session = row.session
    if (!session || !Array.isArray(session.workspaces)) continue
    report.sessionsScanned += 1
    const next = structuredClone(session)
    const legacyWrites = []
    const releases = []
    let changed = false

    for (const workspace of next.workspaces) {
      if (!workspace || !Array.isArray(workspace.bindings)) continue
      // The shared predicate decides which binding is active (a stale marker matches nothing);
      // computed once, before the loop below replaces entries of `workspace.bindings`.
      const active = activeConnectionBackedBinding(workspace)
      for (let i = 0; i < workspace.bindings.length; i++) {
        const binding = workspace.bindings[i]
        if (!isConnectionBacked(binding)) continue
        const where = { urlKey: workspace.urlKey, provider: binding.provider, scope: binding.scope }
        const skip = (reason) => report.skipped.push({ ...where, reason })

        const connection = await connectionStore.readConnectionById(binding.connectionId, { rethrow: true })
        if (!connection) { skip('connection-missing'); continue }
        if (connection.accountId !== session.accountId) { skip('account-mismatch'); continue }

        const credentials = { ...(connection.credentials || {}) }
        if (REFRESH_TOKEN_KINDS.has(binding.provider)) {
          const record = await ownerCredentialStore.getByConnection(binding.connectionId)
          if (!record?.refreshToken) { skip('owner-record-missing'); continue }
          const existing = await ownerCredentialStore.get(session.accountId, workspace.urlKey, binding.provider)
          if (existing && existing.refreshToken !== record.refreshToken) { skip('legacy-key-occupied'); continue }
          // The owner record is authoritative for a rotated access token (D9).
          if (record.token) credentials.token = record.token
          if (record.tokenExpiresAt !== undefined) credentials.tokenExpiresAt = record.tokenExpiresAt
          if (!existing) {
            legacyWrites.push([session.accountId, workspace.urlKey, {
              provider: binding.provider,
              scope: record.scope ?? binding.scope,
              token: record.token,
              refreshToken: record.refreshToken,
              tokenExpiresAt: record.tokenExpiresAt,
            }])
          }
        }

        workspace.bindings[i] = { provider: binding.provider, scope: binding.scope, credentials }
        const marker = workspace.activeBinding
        if (binding === active) {
          workspace.credentials = { ...(workspace.credentials || {}), token: credentials.token }
          workspace.accessToken = credentials.token
          if (credentials.tokenExpiresAt !== undefined) workspace.tokenExpiresAt = credentials.tokenExpiresAt
        }
        // A reverted binding never leaves a dangling marker, stale or not.
        if (marker && marker.provider === binding.provider && marker.scope === binding.scope) delete workspace.activeBinding
        report.reverted.push(where)
        releases.push({ connectionId: binding.connectionId, referent: { urlKey: workspace.urlKey, provider: binding.provider, scope: binding.scope } })
        changed = true
      }
    }

    if (!changed) continue
    report.sessionsChanged += 1
    if (!execute) continue
    // Legacy durable records first: a reverted binding never lands without one.
    for (const [accountId, urlKey, record] of legacyWrites) {
      if (await ownerCredentialStore.put(accountId, urlKey, record)) report.legacyRecordsWritten += 1
    }
    // Session content only, never `expires` (the codec's TTL-preserving write).
    await writeSessionContent(sessionsCollection, row._id, next)
    // Last: the connection-first arm must no longer find a reverted binding.
    for (const { connectionId, referent } of releases) {
      await connectionStore.removeReferent(connectionId, referent)
      if (await connectionStore.deleteIfUnreferenced(connectionId)) {
        await ownerCredentialStore.deleteByConnection(connectionId)
        report.connectionsReleased += 1
      }
    }
  }

  log(`[revert-connection-backed] ${execute ? 'EXECUTE' : 'dry run'}: ${report.reverted.length} binding(s) reverted in ${report.sessionsChanged} session(s), ${report.skipped.length} skipped (re-link), ${report.legacyRecordsWritten} legacy record(s) written, ${report.connectionsReleased} Connection(s) released`)
  return report
}

/**
 * runRevert behind the credential key check (LIN-4661): this script opens
 * credentials through the stores, so run without the key the database was
 * written with, every token would read absent and `--execute` would rewrite
 * bindings and release Connection rows for tokens that are only unreadable.
 * Returns `{ refused: message }` and touches nothing when the check fails.
 */
export async function runGuardedRevert({ db, execute = false, log = console.log }) {
  try {
    await ensureCredentialKeyCanary(db)
  } catch (err) {
    return { refused: err.message }
  }
  return { report: await runRevert({ db, execute, log }) }
}

async function main() {
  const execute = process.argv.includes('--execute')
  console.log(`[revert-connection-backed] Order: (1) CONNECTION_BACKED_WRITES=off, (2) drain traffic, (3) run this script${execute ? ' — EXECUTING now' : ' (dry run; --execute to write)'}.`)
  const dbClient = process.env.MONGODB_URI
    ? new MongoClient(process.env.MONGODB_URI)
    : new MangoClient(process.env.HARBOUR_DATA_DIR || './data')
  await dbClient.connect()
  const db = dbClient.db('linear-viewer')
  try {
    const { report, refused } = await runGuardedRevert({ db, execute })
    if (refused) {
      console.error(refused)
      process.exitCode = 1
      return
    }
    if (!execute) console.log('\n[revert-connection-backed] Dry run complete. Set CONNECTION_BACKED_WRITES=off first, then re-run with --execute to write.')
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (dbClient.close) await dbClient.close()
  }
}

// Only run when invoked directly, never on import (keeps it test-importable).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error('[revert-connection-backed] failed:', err)
    process.exitCode = 1
  })
}
