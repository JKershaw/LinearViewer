/**
 * LIN-4620: the step-view half of a hand-stubbed dispatch store. The proxy and Dispatch routes read a row's state from
 * the store's step view (`stepViewOfId`, `stepViewsOf`, and `step` on `listHistoryLineageRows` items), the stored
 * step values the real store keeps. A stub has no stored values, so this derives each view from the stub's own row by
 * the real rule (`deriveStepState` over that one row, `statusWordOf`): a route test sees the rule's word for the row it
 * stubbed, never a restated copy of it.
 */
import { deriveStepState, statusWordOf, STEP_STATE_WORDS } from '../../lib/step-state.js';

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
  return view(statusWordOf({ status: row.status, stepState: s.state, lineageStatus: s.status }), s.state, { completedAt: s.completedAt, lastActivityAt: s.lastActivityAt });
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
