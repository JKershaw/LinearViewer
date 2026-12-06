#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The owner backfill (LIN-3142), run by hand in write mode: every workspace
 * with an account edge but no owner, bound before the ruling cutoff, gets
 * John's account as owner. Workshop-only (LIN-4751): out of every release,
 * since the module holds John's ids.
 *
 * It ran at every boot until LIN-4751 (decision-5341c1f7), when its production
 * run had nothing left to do (`targets=0`). It is kept for account erasure:
 * erasing an account that owned a shared workspace leaves that workspace
 * ownerless, and this run is the recovery (docs/runbooks/account-erasure.md).
 *
 * It calls the very same `runOwnerBackfill({ db })` the boot step called, with
 * the same gates and no flags (the ruling allows none): the one-owner index must
 * exist with the production spec and John's Linear identity must resolve to the
 * pinned account, or nothing is written. Run scripts/dry-run-owner-backfill.mjs
 * first to see the plan. It prints the per-target lines, the one summary line
 * (`mode=write`), then a JSON report `{ gates, counts, skipped, targets }`.
 * Secret-safe for the same reasons as the dry run.
 *
 * Exit code: 0 when the run completed (the gates passed and no write failed),
 * 1 when a gate skipped the run, a workspace write failed, or the database
 * could not be reached, so a hand run cannot read as done when it was not.
 * Raced workspaces (another writer got there first) are not a failure.
 *
 * Usage (an agent never runs it against production):
 *   MONGODB_URI=<prod> node scripts/run-owner-backfill.mjs
 *   node scripts/run-owner-backfill.mjs            # local HARBOUR_DATA_DIR or ./data
 *
 * Uses the same MONGODB_URI / HARBOUR_DATA_DIR environment convention as
 * server.js and scripts/dry-run-owner-backfill.mjs.
 */

import { MongoClient } from 'mongodb'
import { MangoClient } from '@jkershaw/mangodb'
import { runOwnerBackfill } from './owner-backfill.js'

async function main() {
  const dbClient = process.env.MONGODB_URI
    ? new MongoClient(process.env.MONGODB_URI)
    : new MangoClient(process.env.HARBOUR_DATA_DIR || './data')
  await dbClient.connect()
  try {
    const report = await runOwnerBackfill({ db: dbClient.db('linear-viewer'), logger: console })
    const { gates, counts, skipped, targets } = report
    process.stdout.write(`\n${JSON.stringify({ gates, counts, skipped, targets }, null, 2)}\n`)
    if (skipped || counts.failed > 0) process.exitCode = 1
  } finally {
    if (dbClient.close) await dbClient.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    // The error's class only: its message could carry connection details.
    console.error(`[run-owner-backfill] failed: ${err?.code ?? err?.name ?? 'error'}`)
    process.exitCode = 1
  })
}
