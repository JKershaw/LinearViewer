/**
 * The stored-key migration (LIN-4626, R3 of LIN-4617): every document stored under an old name gets the new one, and
 * then loses the old one. The vocabulary is docs/architecture/runs-and-steps.md.
 *
 * What it renames, per collection (RENAMED_COLLECTIONS):
 *   dispatch-queue, dispatch-history  the nine row keys (`rootItemId` -> `stepId`, `sessionId` -> `reportsTo`,
 *                                     `sessionGroupId` -> `runId`, `runRecordId` -> `passId`, `lineage*` -> `step*`)
 *                                     and the step tag inside each feedback entry (`rootItemId` -> `stepId`)
 *   request-usage                     `rootItemId` -> `stepId`
 *   proxy-tokens                      `runRecordId` -> `passId`
 *   records                           a record's `lineage` -> `step` and `run` -> `pass`; a pass record's kind `run` -> `pass`
 *
 * Three document shapes meet it (finding-bb245287): old keys only (written before R1), both names (written by R1 during
 * the window), new keys only (migrated). Phases, in deploy order (MIGRATION_PHASES):
 *   dry-run   writes nothing; per collection, how many documents are MISSING a new key (what `backfill` would write) and
 *             how many still HOLD an old key (what `unset` would remove), and for records how many carry the old kind;
 *             and which of the new and old indexes exist.
 *   backfill  step a, while R1's code runs (the old key is the stored one, STORED_KEYS): each new key is set from its
 *             old key, OVERWRITING, never fill-if-missing. R1 `$inc`s the counters (`lineageBasis`, `lineageFeedbackCount`)
 *             on the stored key only, so on a both-names row the new copies lag; the stored value is the true one.
 *             Run after the flip, it only fills a new key that is missing: the new key is then the stored one, and the
 *             old copy is stale, so it never overwrites.
 *   indexes   step b, after backfill and before the flip: builds the eight indexes on the new keys (NEW_INDEXES), so no
 *             query that moves to a new key at the flip runs unindexed. It refuses while any document lacks a new key.
 *   kind      step d, after the flip: a pass record stored as kind `run` becomes kind `pass`.
 *   unset     step e, after the flip, last: drops the old indexes (OLD_INDEXES), the unique `{urlKey, rootItemId,
 *             requestId}` first (with the key gone, request records of one request id under two steps would both read
 *             null in it and collide), then removes each old key (copied first if its new key is somehow missing).
 *             It refuses while a new index is missing. Run it right after the flip deploys: until it drops that unique
 *             index, a request id posted under two steps after the flip has no `rootItemId` on either record.
 * `kind` and `unset` refuse while the old key is the stored one (`phaseRefusal`): before the flip, R1's code reads and
 * queries the old keys and kind, and a document without them would vanish from its reads.
 *
 * Idempotent and resumable with no progress marker: every phase re-finds what it still has to do from the documents
 * themselves, so an interrupted run is continued by running it again, a finished document is never rewritten, and a
 * second run writes nothing (tests/unit/lin-4626-stored-key-migration.test.js proves each).
 *
 * Safe beside the live app: each write is a compare-and-set on the values it read (the old and new keys it touches, by
 * position for a feedback tag), so a write that lands between the read and the write (a feedback `$push`, a counter
 * `$inc`) makes it miss rather than be overwritten; the next pass re-reads that document. Feedback entries are only ever
 * appended (`addFeedback`'s `$push`; nothing trims or pulls them), so an entry's position is stable. The queue is
 * migrated before the history, so a row archived mid-run is met again in the history.
 *
 * MangoDB (the local and test engine) has no pipeline updates and no positional projection into arrays, so every write
 * is a plain `$set`/`$unset` computed here per document, and `feedback` is read whole.
 *
 * Caches carrying derived values (each named as expiring or rebuilt; none needs a step of this migration):
 *   sessions-feed-cache (lib/sessions-feed-cache.js)      in-process, 5 s stale-while-revalidate, gone on restart: EXPIRES.
 *   task-done-cache (lib/task-done-cache.js)              in-process, 60 s, holds a task's done boolean only: EXPIRES.
 *   workspace KPI caches (lib/kpi-page.js, lib/workspace-kpis-cache.js)  in-process, KPI_CACHE_MS: EXPIRE.
 *   observation-sessions (lib/observation-sessions-store.js)  persisted lean session objects: REBUILT by the next write for
 *                                                         the session (`rebuildForWrite`), and evicted 30 days after its
 *                                                         last activity (`historyExpiresAt`, the hourly cleanup). Its
 *                                                         loops are answer-shaped and carried both names until R4 retired
 *                                                         the old ones, so a doc built before the flip has the shape
 *                                                         one built after it has: BUILDER_VERSION was not bumped.
 *   run-summary-cache, session-summary-cache              persisted, keyed by run or session id, model text plus an input
 *                                                         hash, no renamed key: EXPIRE (30-day TTL).
 *   run-paragraph (lib/run-paragraph-store.js)            persisted text keyed by the run's id value, no renamed key:
 *                                                         unaffected (no TTL by design).
 *   feedbackDigest on each dispatch row (lib/digest-feedback.js)  persisted, holds no renamed key: unaffected, and
 *                                                         re-derived on the row's next feedback.
 *   brief-cache, recap-cache                              retired by LIN-4537 and read by nothing; dropped by
 *                                                         scripts/drop-brief-recap-caches.mjs. The records brief
 *                                                         (lib/records/run-brief.js) is composed on each read: no cache.
 *
 * The old names are written out here: this table must keep naming what the migration renames. Since LIN-4627 retired
 * lib/wire-names.js (and its STORED_KEYS table), this module is the old keys' one home in code beside the refusal table
 * (lib/retired-wire-names.js); the retired-names census allowlists it.
 */

export const MIGRATION_PHASES = Object.freeze(['dry-run', 'backfill', 'indexes', 'kind', 'unset']);

/** Each row key, new name -> old name, as stored before LIN-4624. */
export const ROW_RENAMES = Object.freeze({
  stepId: 'rootItemId',
  reportsTo: 'sessionId',
  runId: 'sessionGroupId',
  passId: 'runRecordId',
  stepStatus: 'lineageStatus',
  stepCompletedAt: 'lineageCompletedAt',
  stepFeedbackCount: 'lineageFeedbackCount',
  stepBasis: 'lineageBasis',
  stepStatusBasis: 'lineageStatusBasis'
});
/** A feedback entry's step tag. */
export const FEEDBACK_TAG = Object.freeze(['stepId', 'rootItemId']);

const pairsOf = (renames) => Object.freeze(Object.entries(renames).map(([n, o]) => Object.freeze([n, o])));
const spec = (collection, renames, extra = {}) => Object.freeze({ collection, pairs: pairsOf(renames), feedbackTag: false, kind: null, ...extra });

/** The renamed collections, in the order they are migrated (the queue before the history: a row archives forward). */
export const RENAMED_COLLECTIONS = Object.freeze([
  spec('dispatch-queue', ROW_RENAMES, { feedbackTag: true }),
  spec('dispatch-history', ROW_RENAMES, { feedbackTag: true }),
  spec('request-usage', { stepId: 'rootItemId' }),
  spec('proxy-tokens', { passId: 'runRecordId' }),
  spec('records', { step: 'lineage', pass: 'run' }, { kind: Object.freeze({ from: 'run', to: 'pass' }) })
]);

const ix = (collection, key, options = {}) => Object.freeze({ collection, key: Object.freeze(key), options: Object.freeze(options) });

/**
 * The indexes on the new keys (step b), built by the `indexes` phase before any query moves to the new keys. Eight, not
 * the plan's four: lib/db-indexes.js keys the step, the run and the reports-to reads on both dispatch collections, and
 * request-usage's upsert key (unique) and lookup on the step. After the flip lib/db-indexes.js declares the same specs
 * (through STORED_KEYS), so boot's `ensureIndexes` finds them built.
 */
export const NEW_INDEXES = Object.freeze([
  ix('dispatch-queue', { urlKey: 1, stepId: 1 }),
  ix('dispatch-history', { urlKey: 1, stepId: 1 }),
  ix('dispatch-queue', { urlKey: 1, runId: 1 }),
  ix('dispatch-history', { urlKey: 1, runId: 1 }),
  ix('dispatch-queue', { urlKey: 1, reportsTo: 1 }),
  ix('dispatch-history', { urlKey: 1, reportsTo: 1 }),
  ix('request-usage', { urlKey: 1, stepId: 1, requestId: 1 }, { unique: true }),
  ix('request-usage', { urlKey: 1, stepId: 1 })
]);

/**
 * The indexes on the old keys, in the order `unset` drops them: the unique request-usage key FIRST. Once a record loses
 * `rootItemId`, that unique index reads it as null, and two records of one request id under two steps would collide.
 * Boot's `ensureIndexes` has no drop mechanism, so the migration drops them.
 */
export const OLD_INDEXES = Object.freeze([
  ix('request-usage', { urlKey: 1, rootItemId: 1, requestId: 1 }, { unique: true }),
  ix('request-usage', { urlKey: 1, rootItemId: 1 }),
  ix('dispatch-queue', { urlKey: 1, rootItemId: 1 }),
  ix('dispatch-history', { urlKey: 1, rootItemId: 1 }),
  ix('dispatch-queue', { urlKey: 1, sessionGroupId: 1 }),
  ix('dispatch-history', { urlKey: 1, sessionGroupId: 1 }),
  ix('dispatch-queue', { urlKey: 1, sessionId: 1 }),
  ix('dispatch-history', { urlKey: 1, sessionId: 1 })
]);

/** An index spec as one line: `request-usage {urlKey:1,stepId:1,requestId:1} unique`. */
export const indexLabel = (spec) => `${spec.collection} ${JSON.stringify(spec.key).replace(/"/g, '')}${spec.options.unique ? ' unique' : ''}`;

/** The indexes a collection has (none when the collection does not exist yet). */
async function indexesOf(collection) {
  try {
    return await collection.listIndexes().toArray();
  } catch (err) {
    if (err?.code === 26 || /ns does not exist|not found|NamespaceNotFound/i.test(err?.message ?? '')) return [];
    throw err;
  }
}

/** The built index whose key is exactly `key`, or undefined. Matched by key, not name (as lib/db-indexes.js does). */
const builtWith = (indexes, key) => indexes.find((i) => JSON.stringify(i.key) === JSON.stringify(key));

/** Which of the new and old indexes exist: `{new: [{label, present}], old: [{label, present}]}`. */
export async function indexState(db) {
  const state = async (specs) => {
    const out = [];
    for (const spec of specs) out.push({ label: indexLabel(spec), present: !!builtWith(await indexesOf(db.collection(spec.collection)), spec.key) });
    return out;
  };
  return { new: await state(NEW_INDEXES), old: await state(OLD_INDEXES) };
}

/** Builds each new index that is not built yet. Re-running is a no-op. @returns {Promise<string[]>} the labels built */
async function buildNewIndexes(db, logger) {
  const built = [];
  for (const spec of NEW_INDEXES) {
    const collection = db.collection(spec.collection);
    if (builtWith(await indexesOf(collection), spec.key)) continue;
    await collection.createIndex(spec.key, spec.options);
    built.push(indexLabel(spec));
    logger.info(`stored-key migration: built ${indexLabel(spec)}`);
  }
  return built;
}

/** Drops each old index that exists, in OLD_INDEXES order (by name, which every driver accepts). @returns {Promise<string[]>} */
async function dropOldIndexes(db, logger) {
  const dropped = [];
  for (const spec of OLD_INDEXES) {
    const collection = db.collection(spec.collection);
    const found = builtWith(await indexesOf(collection), spec.key);
    if (!found) continue;
    await collection.dropIndex(found.name);
    dropped.push(indexLabel(spec));
    logger.info(`stored-key migration: dropped ${indexLabel(spec)}`);
  }
  return dropped;
}

/**
 * Which key is the stored one in the running code: always `new` since R3's flip (LIN-4626) and the deletion of STORED_KEYS
 * (LIN-4627). The `old` authority stays as an explicit argument, not a default: it is the pre-flip order the migration
 * was written for (backfill and indexes ran under it, in production, before the flip), and
 * tests/unit/lin-4626-stored-key-migration.test.js still proves each phase's pre-flip behaviour and the refusals
 * (`phaseRefusal`) by passing it. Nothing in the running code selects it.
 */
export const authorityOf = () => 'new';

/** Why `phase` may not run under `authority`, or null when it may. */
export function phaseRefusal(phase, authority) {
  if (!MIGRATION_PHASES.includes(phase)) return `unknown phase "${phase}" (one of ${MIGRATION_PHASES.join(', ')})`;
  if (authority !== 'old' && authority !== 'new') return `unknown authority "${authority}"`;
  if ((phase === 'kind' || phase === 'unset') && authority === 'old') {
    return `"${phase}" runs only after the STORED_KEYS flip is deployed (the running code still stores the old keys, and its reads would miss a document without them)`;
  }
  return null;
}

const has = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);

/** Two stored values are the same value: identical, equal instants, or equal JSON. */
export function sameStored(a, b) {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/** Whether `obj`'s new key must be (re)written from its old key under `authority`. */
function needsCopy(obj, newName, oldName, authority) {
  if (!has(obj, oldName)) return false;
  if (!has(obj, newName)) return true;
  return authority === 'old' && !sameStored(obj[oldName], obj[newName]);
}

/** Each [path-prefix, object, newName, oldName] a document carries a renamed key under: its own keys and its feedback tags. */
function* slotsOf(doc, s) {
  for (const [n, o] of s.pairs) yield ['', doc, n, o];
  if (s.feedbackTag && Array.isArray(doc.feedback)) {
    for (let i = 0; i < doc.feedback.length; i++) yield [`feedback.${i}.`, doc.feedback[i], FEEDBACK_TAG[0], FEEDBACK_TAG[1]];
  }
}

/** What a document still needs: `missingNew` (backfill would write), `holdingOld` (unset would remove), `oldKind`. */
export function pendingOf(doc, s, authority) {
  let missingNew = false;
  let absentNew = false;
  let holdingOld = false;
  for (const [, obj, n, o] of slotsOf(doc, s)) {
    if (needsCopy(obj, n, o, authority)) missingNew = true;
    if (has(obj, o) && !has(obj, n)) absentNew = true;
    if (has(obj, o)) holdingOld = true;
  }
  return { missingNew, absentNew, holdingOld, oldKind: !!s.kind && doc.kind === s.kind.from };
}

/** The compare-and-set guard on one key: its value as read, or its absence. */
const guard = (filter, path, obj, key) => { filter[path + key] = has(obj, key) ? obj[key] : { $exists: false }; };

/**
 * Step a's write for one document, or null when it needs none: set each new key from its old key where `needsCopy`.
 * @returns {{filter: Object, update: Object}|null}
 */
export function backfillOp(doc, s, authority) {
  const filter = { _id: doc._id };
  const $set = {};
  for (const [path, obj, n, o] of slotsOf(doc, s)) {
    if (!needsCopy(obj, n, o, authority)) continue;
    guard(filter, path, obj, o);
    guard(filter, path, obj, n);
    $set[path + n] = obj[o];
  }
  return Object.keys($set).length ? { filter, update: { $set } } : null;
}

/**
 * Step e's write for one document, or null when it holds no old key: remove each old key, first copying it to a new key
 * that is missing (the new key is the stored one by now, so a present one is kept as it is).
 * @returns {{filter: Object, update: Object}|null}
 */
export function unsetOp(doc, s) {
  const filter = { _id: doc._id };
  const $set = {};
  const $unset = {};
  for (const [path, obj, n, o] of slotsOf(doc, s)) {
    if (!has(obj, o)) continue;
    guard(filter, path, obj, o);
    guard(filter, path, obj, n);
    if (!has(obj, n)) $set[path + n] = obj[o];
    $unset[path + o] = '';
  }
  if (!Object.keys($unset).length) return null;
  return { filter, update: Object.keys($set).length ? { $set, $unset } : { $unset } };
}

/** The candidates' query: any document holding an old key (or the old kind). */
function candidateQuery(s, phase) {
  if (phase === 'kind') return { kind: s.kind.from };
  const or = s.pairs.map(([, o]) => ({ [o]: { $exists: true } }));
  if (s.feedbackTag) or.push({ [`feedback.${FEEDBACK_TAG[1]}`]: { $exists: true } });
  if (phase === 'dry-run' && s.kind) or.push({ kind: s.kind.from });
  return { $or: or };
}

/** The fields a phase reads: both names of each pair, the feedback (whole: see the header), the kind. */
function projectionOf(s) {
  const p = { _id: 1 };
  for (const [n, o] of s.pairs) { p[n] = 1; p[o] = 1; }
  if (s.feedbackTag) p.feedback = 1;
  if (s.kind) p.kind = 1;
  return p;
}

/**
 * The documents matching `query`, read a page at a time in `_id` order (`_id` above the last one read). A cursor is not
 * held open across writes, and MangoDB's cursor is not async-iterable. Each renamed collection's ids are one type (a
 * dispatch row's and a token's are strings, a request record's and a record version's are ObjectIds), which `$gt`
 * paging needs: MongoDB compares within one type only.
 */
async function* pages(collection, query, projection, size) {
  let last;
  for (;;) {
    const q = last === undefined ? query : { $and: [query, { _id: { $gt: last } }] };
    const page = await collection.find(q, { projection }).sort({ _id: 1 }).limit(size).toArray();
    yield* page;
    if (page.length < size) return;
    last = page[page.length - 1]._id;
  }
}

/** Counts what a collection still needs. */
async function countPending(collection, s, authority, batchSize) {
  const out = { scanned: 0, missingNew: 0, absentNew: 0, holdingOld: 0, oldKind: 0 };
  for await (const doc of pages(collection, candidateQuery(s, 'dry-run'), projectionOf(s), batchSize)) {
    out.scanned += 1;
    const p = pendingOf(doc, s, authority);
    if (p.missingNew) out.missingNew += 1;
    if (p.absentNew) out.absentNew += 1;
    if (p.holdingOld) out.holdingOld += 1;
    if (p.oldKind) out.oldKind += 1;
  }
  return out;
}

/**
 * One pass over a collection: re-find its candidates and write each that still needs it, `batchSize` at a time.
 * @returns {Promise<{written: number, conflicts: number}>}
 */
async function writePass(collection, s, phase, authority, batchSize) {
  let written = 0;
  let conflicts = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const ops = batch;
    batch = [];
    const res = await collection.bulkWrite(ops.map((op) => ({ updateOne: op })), { ordered: false });
    const matched = res?.matchedCount ?? 0;
    written += matched;
    conflicts += ops.length - matched;
  };
  for await (const doc of pages(collection, candidateQuery(s, phase), projectionOf(s), batchSize)) {
    const op = phase === 'kind'
      ? (doc.kind === s.kind.from ? { filter: { _id: doc._id, kind: s.kind.from }, update: { $set: { kind: s.kind.to } } } : null)
      : phase === 'unset' ? unsetOp(doc, s) : backfillOp(doc, s, authority);
    if (!op) continue;
    batch.push(op);
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return { written, conflicts };
}

/**
 * Runs one phase over every renamed collection.
 *
 * @param {{collection: (name: string) => Object}} db
 * @param {Object} opts
 * @param {'dry-run'|'backfill'|'indexes'|'kind'|'unset'} opts.phase
 * @param {'old'|'new'} [opts.authority] which key is stored; defaults to the running code's (`authorityOf`)
 * @param {number} [opts.batchSize=500] writes per bulkWrite
 * @param {number} [opts.maxPasses=5] passes per collection while compare-and-set misses remain
 * @param {{info: Function, warn: Function}} [opts.logger]
 * @returns {Promise<{phase: string, authority: string, written: number, conflicts: number, collections: Object[],
 *   indexes: {built: string[], dropped: string[], state: {new: Object[], old: Object[]}}}>}
 *   per collection: the counts before (`missingNew`, `holdingOld`, `oldKind`, `scanned`), what was written and missed,
 *   and the counts after (`missingNewAfter`, `holdingOldAfter`, `oldKindAfter`). A dry run's before and after are one
 *   count. `indexes.state` is which new and old indexes exist when the phase ends.
 *
 * `indexes` refuses while any document lacks a new key: a unique index built over a record with no `stepId` would
 * read it as null. `unset` refuses while any new index is missing, then drops the old indexes (unique first), then
 * removes the old keys.
 */
export async function migrateStoredKeys(db, { phase, authority = authorityOf(), batchSize = 500, maxPasses = 5, logger = console } = {}) {
  const refusal = phaseRefusal(phase, authority);
  if (refusal) throw new Error(`stored-key migration: ${refusal}`);
  const indexes = { built: [], dropped: [], state: null };
  if (phase === 'indexes') {
    const missing = [];
    for (const s of RENAMED_COLLECTIONS) {
      // Only an ABSENT new key blocks the build: a unique index reads it as null. A new key that is present but differs
      // from the stored old one (R1 bumps `lineageFeedbackCount` on the old key alone, and a recompute that finds the
      // stored values unchanged skips its write, so a row that is posting lags by its posts) indexes like any value.
      const n = (await countPending(db.collection(s.collection), s, authority, batchSize)).absentNew;
      if (n) missing.push(`${s.collection} ${n}`);
    }
    if (missing.length) throw new Error(`stored-key migration: "indexes" runs only once no document lacks a new key (run "backfill" first): ${missing.join(', ')}`);
    indexes.built = await buildNewIndexes(db, logger);
  }
  if (phase === 'unset') {
    const absent = (await indexState(db)).new.filter((i) => !i.present).map((i) => i.label);
    if (absent.length) throw new Error(`stored-key migration: "unset" runs only once every new index is built (run "indexes" first): ${absent.join('; ')}`);
    indexes.dropped = await dropOldIndexes(db, logger);
  }
  const collections = [];
  for (const s of RENAMED_COLLECTIONS) {
    if (phase === 'kind' && !s.kind) continue;
    if (phase === 'indexes') continue;
    const collection = db.collection(s.collection);
    const before = await countPending(collection, s, authority, batchSize);
    const row = { collection: s.collection, ...before, written: 0, conflicts: 0, passes: 0 };
    if (phase !== 'dry-run' && phase !== 'indexes') {
      for (let pass = 1; pass <= maxPasses; pass++) {
        const { written, conflicts } = await writePass(collection, s, phase, authority, batchSize);
        row.written += written;
        row.conflicts += conflicts;
        row.passes = pass;
        if (conflicts === 0) break;
        logger.warn(`stored-key migration: ${s.collection} ${phase} pass ${pass}: ${conflicts} document(s) changed under it; re-reading`);
      }
    }
    const after = phase === 'dry-run' ? before : await countPending(collection, s, authority, batchSize);
    Object.assign(row, { missingNewAfter: after.missingNew, holdingOldAfter: after.holdingOld, oldKindAfter: after.oldKind });
    logger.info(`stored-key migration: ${s.collection} ${phase}: missing a new key ${row.missingNew} -> ${row.missingNewAfter}, holding an old key ${row.holdingOld} -> ${row.holdingOldAfter}${s.kind ? `, old kind ${row.oldKind} -> ${row.oldKindAfter}` : ''}, written ${row.written}`);
    collections.push(row);
  }
  indexes.state = await indexState(db);
  return {
    phase,
    authority,
    written: collections.reduce((n, c) => n + c.written, 0) + indexes.built.length + indexes.dropped.length,
    conflicts: collections.reduce((n, c) => n + c.conflicts, 0),
    collections,
    indexes
  };
}

/**
 * Whether a phase finished its job: what it exists to remove reads zero afterwards (backfill: nothing missing a new key;
 * indexes: every new index built; kind: no old kind; unset: no old key). A dry run is never "unfinished".
 */
export function phaseLeftWork(report) {
  if (report.phase === 'indexes') return report.indexes.state.new.filter((i) => !i.present).map((i) => ({ collection: i.label, left: 1 }));
  const left = (c) => (report.phase === 'backfill' ? c.missingNewAfter
    : report.phase === 'kind' ? c.oldKindAfter
      : report.phase === 'unset' ? c.holdingOldAfter : 0);
  return report.collections.filter((c) => left(c) > 0).map((c) => ({ collection: c.collection, left: left(c) }));
}
