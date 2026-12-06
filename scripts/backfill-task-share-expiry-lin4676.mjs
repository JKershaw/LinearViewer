#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One-off operator step for LIN-4676: give every task share link made before LIN-4676
 * landed the same lifetime a new one gets (`TASK_SHARE_TTL_MS`, 30 days, every provider:
 * John's answer to question-0faaca68), counted from the day this runs, so no link stops
 * working on deploy day.
 *
 * Read-only by default; `--execute` writes. Idempotent: a stamped row has `expiresAt` and is
 * never picked again, so a second run changes nothing. It never deletes a row and never
 * touches a revoked row or one that already has `expiresAt`. It prints counts only, never a
 * token hash, urlKey or account id.
 *
 * Running it on production is an operator step:
 *   MONGODB_URI=<prod> node scripts/backfill-task-share-expiry-lin4676.mjs            # dry run
 *   MONGODB_URI=<prod> node scripts/backfill-task-share-expiry-lin4676.mjs --execute
 *
 * Uses the same MONGODB_URI / HARBOUR_DATA_DIR environment convention as server.js and
 * scripts/expire-ownerless-dispatch-tokens.mjs. NOT a route and NOT imported by the app.
 */

import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { TASK_SHARE_COLLECTION, TASK_SHARE_TTL_MS } from '../lib/task-share-store.js'

export const DB_NAME = 'linear-viewer'

/**
 * Stamp `expiresAt = now + ttlMs` on every unrevoked share row that has none.
 *
 * @param {Object} options
 * @param {Object} options.collection - the `task_share_links` collection
 * @param {() => Date} [options.now]
 * @param {number} [options.ttlMs]
 * @param {boolean} [options.dryRun=true]
 * @param {{log: Function}} [options.logger]
 * @returns {Promise<{dryRun: boolean, scanned: number, alreadyStamped: number, revoked: number, toStamp: number, stamped: number, expiresAt: string}>}
 */
export async function backfillTaskShareExpiry({
  collection,
  now = () => new Date(),
  ttlMs = TASK_SHARE_TTL_MS,
  dryRun = true,
  logger = console,
} = {}) {
  if (!collection) throw new Error('collection is required')
  if (!(Number.isFinite(ttlMs) && ttlMs > 0)) throw new Error('ttlMs must be a positive number')
  const rows = await collection.find({}).toArray()
  const expiresAt = new Date(now().getTime() + ttlMs)

  const report = { dryRun, scanned: rows.length, alreadyStamped: 0, revoked: 0, toStamp: 0, stamped: 0, expiresAt: expiresAt.toISOString() }
  const pick = []
  for (const row of rows) {
    if (row.revokedAt) { report.revoked++; continue }
    if (row.expiresAt !== undefined && row.expiresAt !== null) { report.alreadyStamped++; continue }
    pick.push(row._id)
  }
  report.toStamp = pick.length

  if (!dryRun) {
    for (const _id of pick) {
      // Re-checked in the filter: a row stamped or revoked since the read is left alone.
      const result = await collection.updateOne(
        { _id, expiresAt: { $exists: false }, revokedAt: null },
        { $set: { expiresAt } }
      )
      report.stamped += result.modifiedCount || 0
    }
  }

  logger.log(`[backfill-task-share-expiry] ${dryRun ? 'dry run' : 'executed'}: scanned=${report.scanned} revoked=${report.revoked} alreadyStamped=${report.alreadyStamped} toStamp=${report.toStamp} stamped=${report.stamped} expiresAt=${report.expiresAt}`)
  if (dryRun && report.toStamp > 0) logger.log('[backfill-task-share-expiry] nothing written; run with --execute to stamp.')
  return report
}

async function main() {
  const dryRun = !process.argv.includes('--execute')
  const dbClient = process.env.MONGODB_URI
    ? new MongoClient(process.env.MONGODB_URI)
    : new MangoClient(process.env.HARBOUR_DATA_DIR || './data')
  await dbClient.connect()
  try {
    await backfillTaskShareExpiry({ collection: dbClient.db(DB_NAME).collection(TASK_SHARE_COLLECTION), dryRun })
  } finally {
    if (dbClient.close) await dbClient.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    // The error's class only: its message could carry connection details.
    console.error(`[backfill-task-share-expiry] failed: ${err?.code ?? err?.name ?? 'error'}`)
    process.exitCode = 1
  })
}
