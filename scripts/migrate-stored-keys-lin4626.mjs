#!/usr/bin/env node
/**
 * LIN-4626 (R3 of LIN-4617): rename every stored old key to its new name. The work is lib/stored-key-migration.js; this
 * is its operator entry point. NOT a route, no import site in the app.
 *
 *   node scripts/migrate-stored-keys-lin4626.mjs                     # DRY RUN (the default): writes nothing; per
 *                                                                    # collection, documents missing a new key and
 *                                                                    # documents still holding an old key
 *   node scripts/migrate-stored-keys-lin4626.mjs --phase=backfill    # step a: set every new key from the stored one
 *   node scripts/migrate-stored-keys-lin4626.mjs --phase=indexes     # step b: build the eight indexes on the new keys
 *   node scripts/migrate-stored-keys-lin4626.mjs --phase=kind        # step d (after the STORED_KEYS flip): kind run -> pass
 *   node scripts/migrate-stored-keys-lin4626.mjs --phase=unset       # step e (after the flip, last): drop the old
 *                                                                    # indexes (unique first), remove the old keys
 *   ... [--batch=500]                                                # writes per bulkWrite (and documents per page read)
 *
 * Order at deploy: dry run, backfill, indexes, dry run (missing a new key 0 everywhere, every new index present), all
 * with the code BEFORE the flip; deploy the flip; then at once kind, unset, and a dry run (both counts 0 everywhere, no
 * old index). The script reads which key is stored from the code it runs with (lib/stored-key-migration.js `authorityOf`; `new` since R3's flip): run
 * before the flip, backfill overwrites each new key from the stored old one (R1 bumps counters on the old key only, so
 * a new copy may lag); run after it, backfill only fills a missing key. So the backfill must finish before the flip
 * deploys. `kind` and `unset` refuse until the flip is deployed; `indexes` refuses while anything is missing a new key;
 * `unset` refuses while a new index is missing. Every phase is idempotent and resumable: an interrupted run is finished
 * by running the same phase again.
 *
 * Exit status: 0 when the phase finished its job; 1 when it refused, or when documents are left that it exists to
 * migrate (re-run it; a document a live write keeps changing under it is retried each pass).
 *
 * In production, run through `railway ssh` into the Harbour service (as scripts/answers-onto-tasks-lin4545.mjs); never
 * print the environment. Same MONGODB_URI / HARBOUR_DATA_DIR convention as server.js.
 */
import { MongoClient } from 'mongodb';
import { MangoClient } from '@jkershaw/mangodb';
import { pathToFileURL } from 'node:url';
import { MIGRATION_PHASES, authorityOf, migrateStoredKeys, phaseLeftWork, phaseRefusal } from '../lib/stored-key-migration.js';

/** The phase and batch size an argv names. @returns {{phase: string, batchSize: number}|{error: string}} */
export function parseArgs(argv) {
  let phase = 'dry-run';
  let batchSize = 500;
  for (const arg of argv) {
    const m = /^--(phase|batch)=(.+)$/.exec(arg);
    if (!m) return { error: `unknown argument "${arg}" (use --phase=${MIGRATION_PHASES.join('|')} and --batch=N)` };
    if (m[1] === 'phase') phase = m[2];
    else {
      batchSize = Number(m[2]);
      if (!Number.isInteger(batchSize) || batchSize < 1) return { error: `--batch must be a positive integer, not "${m[2]}"` };
    }
  }
  if (!MIGRATION_PHASES.includes(phase)) return { error: `unknown phase "${phase}" (one of ${MIGRATION_PHASES.join(', ')})` };
  return { phase, batchSize };
}

/** The report an operator reads: one line per collection, both counts before and after, and what is left. */
export function formatReport(report) {
  const L = [`# Stored-key migration (LIN-4626): ${report.phase.toUpperCase()}, the stored key is the ${report.authority} one`, ''];
  for (const c of report.collections) {
    const kind = c.collection === 'records' ? `  old kind ${c.oldKind}${report.phase === 'dry-run' ? '' : ` -> ${c.oldKindAfter}`}` : '';
    if (report.phase === 'dry-run') L.push(`  ${c.collection.padEnd(17)} missing a new key ${c.missingNew}  holding an old key ${c.holdingOld}${kind}`);
    else L.push(`  ${c.collection.padEnd(17)} missing a new key ${c.missingNew} -> ${c.missingNewAfter}  holding an old key ${c.holdingOld} -> ${c.holdingOldAfter}${kind}  written ${c.written}${c.conflicts ? `  retried ${c.conflicts}` : ''}`);
  }
  const { state, built = [], dropped = [] } = report.indexes ?? {};
  if (state) {
    const line = (i) => `  ${i.present ? 'present' : 'absent '} ${i.label}`;
    L.push('', 'Indexes on the new keys:', ...state.new.map(line), 'Indexes on the old keys:', ...state.old.map(line));
    if (built.length) L.push(`Built: ${built.join('; ')}`);
    if (dropped.length) L.push(`Dropped: ${dropped.join('; ')}`);
  }
  const left = phaseLeftWork(report);
  L.push('');
  if (report.phase === 'dry-run') L.push('Dry run: nothing was written.');
  else if (left.length) L.push(`NOT FINISHED: ${left.map((l) => `${l.collection} ${l.left}`).join(', ')} left. Run the phase again.`);
  else L.push(`Finished: nothing left for ${report.phase}.`);
  return L.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) { console.error(args.error); process.exitCode = 1; return; }
  const authority = authorityOf();
  const refusal = phaseRefusal(args.phase, authority);
  if (refusal) { console.error(`Refused: ${refusal}`); process.exitCode = 1; return; }
  const dbClient = process.env.MONGODB_URI ? new MongoClient(process.env.MONGODB_URI) : new MangoClient(process.env.HARBOUR_DATA_DIR || './data');
  await dbClient.connect();
  try {
    const report = await migrateStoredKeys(dbClient.db('linear-viewer'), { phase: args.phase, authority, batchSize: args.batchSize, logger: { info() {}, warn: (m) => console.warn(m) } });
    console.log(formatReport(report));
    if (phaseLeftWork(report).length) process.exitCode = 1;
  } finally {
    if (dbClient.close) await dbClient.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
}
