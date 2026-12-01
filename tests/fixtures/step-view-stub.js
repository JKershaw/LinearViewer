/**
 * LIN-4620: the step-view half of a hand-stubbed dispatch store. The proxy and Dispatch routes read a row's state from
 * the store's step view (`stepViewOfId`, `stepViewsOf`, and `step` on `listHistoryLineageRows` items), the stored
 * step values the real store keeps. A stub has no stored values, so this derives each view from the stub's own row by
 * the real rule (`deriveStepState` over that one row, `statusWordOf`): a route test sees the rule's word for the row it
 * stubbed, never a restated copy of it.
 */
import { deriveStepState, membership, runIdOf, runStatesOf, statusWordOf, stepValuesOf, STEP_STATE_WORDS } from '../../lib/step-state.js';
import { stepValueOf } from '../../lib/wire-names.js';

/** The step view of one stubbed row, by the rule. */
export function viewOfRow(row) {
  if (!row) return null;
  const view = (status, state, extra = {}) => ({
    status, storedState: state, stepState: state, stepWords: STEP_STATE_WORDS[state] ?? null, runState: state,
    completedAt: null, feedbackCount: (row.feedback || []).length, lastActivityAt: null, ...extra
  });
  if (row.status === 'queued') return view('queued', 'queued');
  if (row.status === 'cancelled' || row.status === 'expired') return view(row.status, 'stopped');
  const s = deriveStepState([{ ...row, status: 'taken', abort: false }], { allEntries: true });
  return view(statusWordOf({ status: row.status, stepState: s.state, stepStatus: s.status }), s.state, { completedAt: s.completedAt, lastActivityAt: s.lastActivityAt });
}

/** The stub store with the step-view methods added (and `step` on its lineage rows). */
export function withStepViews(store) {
  return {
    ...store,
    stepViewOfId: async (urlKey, id) => viewOfRow(await store.getItemFeedback?.(urlKey, id)),
    stepViewsOf: async (urlKey, docs = [], { queued = [] } = {}) => new Map([
      ...docs.map(d => [d._id ?? d.id, viewOfRow(d)]),
      ...queued.map(q => [q.id, viewOfRow({ ...q, status: 'queued' })])
    ]),
    ...(store.listHistoryLineageRows ? {
      listHistoryLineageRows: async (...args) => {
        const out = await store.listHistoryLineageRows(...args);
        return { ...out, items: (out.items || []).map(i => (i.step ? i : { ...i, step: viewOfRow(i) })) };
      }
    } : {})
  };
}

/**
 * LIN-4623: history rows as the store's history read returns them under `withLineage` (lib/dispatch-store.js
 * `_readHistory`), for tests that drive the Loop builder on raw rows. The real store derives and stores each row's step
 * values, then shapes the run view (`stepViewsOf`); here the same rule derives them from the rows given
 * (`stepValuesOf`, `runStatesOf`, `statusWordOf`), so a test sees the rule's answer for the rows it wrote, never a
 * restated copy of it. Rows are one workspace's history rows (formatted, `id`); queued rows are not history.
 *
 * @param {Array<Object>} rows
 * @param {{now?: number}} [opts]
 * @returns {Array<Object>}
 */
export function withStepViewByRule(rows, { now = Date.now() } = {}) {
  const list = (rows || []).filter(Boolean);
  const values = stepValuesOf(list);
  const stored = list.map(r => ({ ...r, ...values.get(r.id ?? r._id) }));
  const runs = runStatesOf(stored, { now });
  const byId = new Map(stored.map(r => [r.id ?? r._id, r]));
  return stored.map((r) => {
    const own = r.stepState;
    const run = runs.get(runIdOf(r));
    const step = r.abort === true ? null : membership(r, (id) => byId.get(id));
    const shown = (step && run?.stepStates.get(step)) || own;
    return {
      ...r,
      outcome: statusWordOf({ status: r.status, stepState: own, stepStatus: stepValueOf(r, 'stepStatus') }),
      stepState: shown,
      stepWords: STEP_STATE_WORDS[shown] ?? null,
      runState: run ? run.state : (runIdOf(r) ? null : own),
      storedStepState: own,
      stepCompletedAt: stepValueOf(r, 'stepCompletedAt')
    };
  });
}
