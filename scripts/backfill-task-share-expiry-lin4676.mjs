#!/usr/bin/env node
/**
 * One-off operator step for LIN-4676: give the task share links that read Jira, made before
 * LIN-4676 landed, the same lifetime a new one gets (`TASK_SHARE_JIRA_TTL_MS`), counted from
 * the day this runs, so no link stops working on deploy day.
 *
 * Read-only by default; `--execute` writes. Idempotent: a stamped row has `expiresAt` and is
 * never picked again, so a second run changes nothing. It never deletes a row and never
 * touches a revoked one, a row that already has `expiresAt`, or a non-Jira one. It prints
 * counts only, never a token hash, urlKey or account id.
 *
 * A link reads Jira when ANY of these holds (the union, so no Jira link is missed):
 *   - its own `source` is `jira` (the task's kind; the guest read routes to that binding, LIN-3335);
 *   - its `workspaceId` starts `jira:` (the id routes/jira-auth.js mints; `inferWorkspaceKind`
 *     in lib/owner-backfill.js reads the same prefix);
 *   - its workspace's stored row says `provider: 'jira'`: a durable workspace doc (`_id` =
 *     workspace id) or a urlKey registry row (`_id` = urlKey, `{id, urlKey, provider}`,
 *     lib/workspace-store.js). A Jira workspace made as a fresh container has a UUID id, so the
 *     prefix alone would miss it.
 * This matches what the create route stamps (`readsJira`, routes/task-share.js): the workspace's
 * provider or the task's source.
 *
 * Running it on production is John's call (question-0faaca68 decides the lifetime first):
 *   MONGODB_URI=<prod> node scripts/backfill-task-share-expiry-lin4676.mjs            # dry run
 *   MONGODB_URI=<prod> node scripts/backfill-task-share-expiry-lin4676.mjs --execute
 *
 * Uses the same MONGODB_URI / HARBOUR_DATA_DIR environment convention as server.js and
 * scripts/expire-ownerless-dispatch-tokens.mjs. NOT a route and NOT imported by the app.
 */

import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { TASK_SHARE_COLLECTION, TASK_SHARE_JIRA_TTL_MS } from '../lib/task-share-store.js'

export const DB_NAME = 'linear-viewer'
export const WORKSPACES_COLLECTION = 'workspaces'

/**
 * The workspace ids and urlKeys whose stored row says the workspace is Jira.
 *
 * @param {Object[]} workspaceDocs
 * @returns {{ids: Set<string>, urlKeys: Set<string>}}
 */
export function jiraWorkspaceKeys(workspaceDocs = []) {
  const ids = new Set()
  const urlKeys = new Set()
  for (const doc of workspaceDocs) {
    if (!doc || doc.provider !== 'jira') continue
    // A durable doc's `_id` is the workspace id; a registry row's `_id` is the urlKey and `id` the workspace id.
    for (const id of [doc._id, doc.id]) if (typeof id === 'string' && id) ids.add(id)
    if (typeof doc.urlKey === 'string' && doc.urlKey) urlKeys.add(doc.urlKey)
  }
  return { ids, urlKeys }
}

/**
 * Whether one share row reads Jira (the union described above).
 *
 * @param {Object} row
 * @param {{ids: Set<string>, urlKeys: Set<string>}} jira
 * @returns {boolean}
 */
export function shareReadsJira(row, jira) {
  if (row.source === 'jira') return true
  if (typeof row.workspaceId === 'string' && row.workspaceId.startsWith('jira:')) return true
  if (typeof row.workspaceId === 'string' && jira.ids.has(row.workspaceId)) return true
  return typeof row.urlKey === 'string' && jira.urlKeys.has(row.urlKey)
}

/**
 * Stamp `expiresAt = now + ttlMs` on every unrevoked, unstamped share row that reads Jira.
 *
 * @param {Object} options
 * @param {Object} options.shareCollection - the `task_share_links` collection
 * @param {Object} options.workspaceCollection - the `workspaces` collection
 * @param {() => Date} [options.now]
 * @param {number} [options.ttlMs]
 * @param {boolean} [options.dryRun=true]
 * @param {{log: Function}} [options.logger]
 * @returns {Promise<{dryRun: boolean, scanned: number, jira: number, alreadyStamped: number, revoked: number, toStamp: number, stamped: number, expiresAt: string}>}
 */
export async function backfillTaskShareExpiry({
  shareCollection,
  workspaceCollection,
  now = () => new Date(),
  ttlMs = TASK_SHARE_JIRA_TTL_MS,
  dryRun = true,
  logger = console,
} = {}) {
  if (!shareCollection || !workspaceCollection) throw new Error('shareCollection and workspaceCollection are required')
  if (!(Number.isFinite(ttlMs) && ttlMs > 0)) throw new Error('ttlMs must be a positive number')
  const jira = jiraWorkspaceKeys(await workspaceCollection.find({}).toArray())
  const rows = await shareCollection.find({}).toArray()
  const expiresAt = new Date(now().getTime() + ttlMs)

  const report = { dryRun, scanned: rows.length, jira: 0, alreadyStamped: 0, revoked: 0, toStamp: 0, stamped: 0, expiresAt: expiresAt.toISOString() }
  const pick = []
  for (const row of rows) {
    if (!shareReadsJira(row, jira)) continue
    report.jira++
    if (row.revokedAt) { report.revoked++; continue }
    if (row.expiresAt !== undefined && row.expiresAt !== null) { report.alreadyStamped++; continue }
    pick.push(row._id)
  }
  report.toStamp = pick.length

  if (!dryRun) {
    for (const _id of pick) {
      // Re-checked in the filter: a row stamped or revoked since the read is left alone.
      const result = await shareCollection.updateOne(
        { _id, expiresAt: { $exists: false }, revokedAt: null },
        { $set: { expiresAt } }
      )
      report.stamped += result.modifiedCount || 0
    }
  }

  logger.log(`[backfill-task-share-expiry] ${dryRun ? 'dry run' : 'executed'}: scanned=${report.scanned} jira=${report.jira} revoked=${report.revoked} alreadyStamped=${report.alreadyStamped} toStamp=${report.toStamp} stamped=${report.stamped} expiresAt=${report.expiresAt}`)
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
    const db = dbClient.db(DB_NAME)
    await backfillTaskShareExpiry({
      shareCollection: db.collection(TASK_SHARE_COLLECTION),
      workspaceCollection: db.collection(WORKSPACES_COLLECTION),
      dryRun,
    })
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
