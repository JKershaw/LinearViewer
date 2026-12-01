/**
 * lib/wire-name-uses-store.js — the durable count of old wire names heard per Harbour input (LIN-4624, R1 of LIN-4617;
 * finding-6dd81a65's sibling, finding-77aacab4).
 *
 * `acceptWireNames` and `acceptWireValue` (lib/wire-names.js) count each old-name use. R4 (LIN-4627) retires the old
 * names only once every R1 input has read zero for 7 days. A process-local count resets on every deploy and says
 * nothing about another instance, so it cannot be that evidence; this collection is. lib/wire-names.js imports
 * nothing, so it calls this store through the recorder server.js installs (`setOldNameRecorder`).
 *
 * Documents, one collection, no workspace key (the names retire for every workspace at once, so the gate is global):
 *   - one per inbound row, `_id` = `oldNameUseKey(row)`: { input, oldName, newName } or { input, field, oldValue,
 *     newValue }, plus { count, firstAt, lastAt }. `$inc` is atomic, so instances count into one document;
 *   - one `_id: COUNTING_SINCE_ID` document, { since }: when this build first counted (set once, `$setOnInsert`). A
 *     row with no document has read zero since then.
 * It holds counts and Harbour's own input and field names only: never a body, a value, a workspace or a person.
 *
 * Best-effort by contract: a count is written after the input has been accepted, and a write fault is logged, never
 * thrown into the request (lib/wire-names.js `countOldName`).
 */
import { INBOUND_NAMES, INBOUND_VALUES, oldNameUseKey } from './wire-names.js';

export const WIRE_NAME_USES_COLLECTION = 'wire-name-uses';
export const COUNTING_SINCE_ID = '__counting-since__';

const iso = (d) => (d ? new Date(d).toISOString() : null);
const later = (a, b) => (!a ? b : !b ? a : (a > b ? a : b));

/**
 * @param {{ updateOne: Function, find: Function }} collection
 * @param {{ now?: () => Date }} [opts]
 */
export function createWireNameUsesStore(collection, { now = () => new Date() } = {}) {
  if (!collection) throw new Error('wire-name-uses store: a collection is required');

  /** Marks when counting began, once: a later boot leaves the first date in place. */
  async function start() {
    await collection.updateOne({ _id: COUNTING_SINCE_ID }, { $setOnInsert: { since: now() } }, { upsert: true });
  }

  /**
   * Counts one old-name use. `use` is what `countOldName` passes: the row's identity and its key.
   * @param {{ key: string, input: string, oldName?: string, newName?: string, field?: string, oldValue?: string, newValue?: string }} use
   */
  async function record(use) {
    if (!use?.key || use.key === COUNTING_SINCE_ID) return;
    const at = now();
    const identity = use.field !== undefined
      ? { input: use.input, field: use.field, oldValue: use.oldValue, newValue: use.newValue }
      : { input: use.input, oldName: use.oldName, newName: use.newName };
    await collection.updateOne(
      { _id: use.key },
      { $inc: { count: 1 }, $set: { ...identity, lastAt: at }, $setOnInsert: { firstAt: at } },
      { upsert: true }
    );
  }

  /**
   * Every inbound row with its durable count, an unused row reading zero. `quietSince` is the date from which the row
   * has read zero: its last use, or when counting began if it was never used. R4's gate is "every row's `quietSince`
   * is at least 7 days old"; `countingSince` null means counting never started on this database (no evidence yet).
   */
  async function read() {
    const docs = await collection.find({}).toArray();
    const byId = new Map(docs.map((d) => [d._id, d]));
    const countingSince = iso(byId.get(COUNTING_SINCE_ID)?.since);
    const view = (key) => {
      const d = byId.get(key);
      const lastAt = iso(d?.lastAt);
      return { count: d?.count ?? 0, firstAt: iso(d?.firstAt), lastAt, quietSince: later(lastAt, countingSince) };
    };
    return {
      countingSince,
      inputs: INBOUND_NAMES.map(({ input, oldName, newName }) => ({ input, oldName, newName, ...view(oldNameUseKey({ input, oldName })) })),
      values: INBOUND_VALUES.map(({ input, field, oldValue, newValue }) => ({ input, field, oldValue, newValue, ...view(oldNameUseKey({ input, field, oldValue })) }))
    };
  }

  return { start, record, read };
}
