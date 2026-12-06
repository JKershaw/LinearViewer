#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Operator cleanup for LIN-1522 (LIN-4661): remove stored credentials that are
 * not encrypted envelopes. See lib/credential-purge.js for exactly what it
 * removes; it matches by envelope form only, so a wrong key can never cause a
 * purge.
 *
 * DRY RUN BY DEFAULT: it prints counts and removes nothing. Pass `--apply` to
 * remove. Idempotent: a second run counts zero. The report holds counts only,
 * never an id or a value.
 *
 * NOT a route, NOT run at boot, and NOT imported by the app. The operator runs
 * it once after the LIN-4661 deploy (finding-0bbe4c6b). It removes plaintext
 * only: after a deliberate key change (see lib/credential-key-canary.js) envelopes
 * under the old key stay stored, unreadable, until the account re-links or the
 * row is deleted, and this script does not touch them:
 *   MONGODB_URI=<prod> node scripts/purge-plaintext-credentials.mjs           # dry run
 *   MONGODB_URI=<prod> node scripts/purge-plaintext-credentials.mjs --apply   # remove
 *
 * Uses the same MONGODB_URI / HARBOUR_DATA_DIR convention as server.js. It
 * never opens a value, so it needs no credential key.
 */

import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { purgePlaintextCredentials } from '../lib/credential-purge.js'
import { OWNER_CREDENTIALS_COLLECTION } from '../lib/owner-credential-store.js'
import { CONNECTIONS_COLLECTION, CONNECTION_TOKEN_PATH } from '../lib/connection-store.js'
import { USER_PREFERENCES_COLLECTION } from '../lib/user-preferences.js'
import { SESSIONS_COLLECTION } from '../lib/session-codec.js'

// The collections lib/credential-purge.js takes, by its key. The credential stores'
// names (sessions included) come from the stores, the same names their envelopes are bound to.
const PURGED_COLLECTIONS = {
  ownerCredentials: OWNER_CREDENTIALS_COLLECTION,
  connections: CONNECTIONS_COLLECTION,
  userPreferences: USER_PREFERENCES_COLLECTION,
  workspaces: 'workspaces',
  // LIN-4662: session rows holding a plaintext secret (judged by form, never opened).
  sessions: SESSIONS_COLLECTION,
}

async function main() {
  const dryRun = !process.argv.includes('--apply')
  const dbClient = process.env.MONGODB_URI
    ? new MongoClient(process.env.MONGODB_URI)
    : new MangoClient(process.env.HARBOUR_DATA_DIR || './data')
  await dbClient.connect()
  try {
    const db = dbClient.db('linear-viewer')
    const collections = Object.fromEntries(Object.entries(PURGED_COLLECTIONS).map(([key, name]) => [key, db.collection(name)]))
    const report = await purgePlaintextCredentials({ collections, connectionTokenPath: CONNECTION_TOKEN_PATH, dryRun, logger: console })
    process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`)
    if (dryRun) console.log('\n[purge-plaintext-credentials] Dry run: nothing removed. Re-run with --apply to remove.')
  } finally {
    if (dbClient.close) await dbClient.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    // The error's class only: its message could carry connection details.
    console.error(`[purge-plaintext-credentials] failed: ${err?.code ?? err?.name ?? 'error'}`)
    process.exitCode = 1
  })
}
