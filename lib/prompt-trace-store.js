// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Prompt trace storage module (LIN-578).
 *
 * Content-bearing sibling of llm-call-log.js. Where llm-call-log records only
 * metadata (model, tokens, cost, time), this store captures the FULL trace of an
 * AI recommendation generation — the rendered input sent to the model and the
 * resulting output — so bad outputs can be debugged and an eval set can be built
 * from real production traffic.
 *
 * Two stores, deliberately separate: llm-call-log stays content-free (it backs the
 * settings summary and is the /kpis privacy precedent), while this store carries
 * ticket content. They share the append-only / fire-and-forget / TTL-index shape
 * but never share state. Capture is always-on (no opt-in), workspace-scoped, and
 * wired ONLY at the two recommendation seams in lib/openrouter.js
 * (getRecommendation / getRecommendationStream) — never the generic chat path.
 *
 * Privacy boundary: traces hold ticket content, so they are NEVER exposed on the
 * proxy token-auth surface and NEVER fed to /kpis. Read access is session-auth
 * and owner-only (LIN-4638): `listTraces` backs one route,
 * GET /workspace/:urlKey/api/prompt-traces, which only the workspace owner can
 * read (routes/workspace-api-prompts.js).
 *
 * Retention (LIN-4638): kept forever (LIN-3157/LIN-3163) unless the workspace
 * owner sets a shorter time for traces on Settings › Health. The hourly sweep
 * (lib/hourly-cleanup.js → lib/prompt-trace-retention.js) then deletes that
 * workspace's older traces through `deleteOlderThan`, and nothing else's.
 *
 * Schema:
 * {
 *   _id: string,             // Trace ID (UUID)
 *   urlKey: string|null,     // Workspace URL key (attribution; null if unknown)
 *   feature: string|null,    // Calling feature: recommend|...
 *   issueIdentifier: string|null, // Linear identifier when the trace is task-scoped
 *   timestamp: Date,         // When the generation completed
 *   // --- input (content-bearing) ---
 *   metaPrompt: string|null, // Full rendered prompt actually sent to the LLM
 *   model: string|null,      // Model ID (echoed by OpenRouter, or requested)
 *   featureFlags: Object|null, // Generation feature flags
 *   providerUi: Object|null, // Provider capability context at generation time
 *   // --- output (content-bearing) ---
 *   rawContent: string|null, // Raw model output (markdown)
 *   reasoning: string|null,  // Parsed reasoning section
 *   prompt: string|null,     // Parsed prompt section (pre-grounding)
 *   finalPrompt: string|null,// Post-grounding prompt the user receives
 *   finishReason: string|null,
 *   truncated: boolean|null,
 *   codeRoute: string|null   // Which code route settled the stage with no model call (LIN-4370): the
 *                            // `emits` value of its entry in CODE_ROUTES (lib/code-routes.js), which
 *                            // says what each one means; null when the model chose. Stored traces may
 *                            // carry the legacy 'look-first-wait' (LIN-4370's look-first-only wait).
 * }
 */

import crypto from 'crypto';
import { resolvePromptUi } from './prompt-formatters.js';
import { readHorizonStart } from './read-horizon.js';

/**
 * Fixed coverage-limitation string for `summarizeProviderContext` (LIN-2357).
 * Only the two recommendation seams in lib/openrouter.js write a prompt trace —
 * the deterministic producers LIN-2353 also fixed (prompt template downloads,
 * kind-override recommend, feedback triage) write none, so a clean report is
 * evidence about the LLM recommend path only. All writer seams also stamp
 * `feature: 'recommend'`, so the verdict below is deliberately lane-agnostic —
 * it cannot distinguish the dispatch lane from the in-app lane, and restating
 * that as a field would be a phantom dimension this store cannot back.
 */
const PROVIDER_CONTEXT_BASIS = 'recommend-path traces only; deterministic prompt generations (prompt template downloads, kind-override recommend, feedback triage) are not traced';

/**
 * Single source of truth for "no provider-context data" (LIN-2357). Both this
 * store's own no-collection guard and the prompt-traces route's no-store
 * branch return this exact constant — never two independent empty shapes.
 */
export const EMPTY_PROVIDER_CONTEXT = Object.freeze({
  traces: 0,
  untracedContext: 0,
  divergent: 0,
  benign: 0,
  newestUntracedContextAt: null,
  expectedDisplayName: null,
  basis: PROVIDER_CONTEXT_BASIS
});

/**
 * Pure fold deriving the provider-context regression verdict for a set of
 * traces (LIN-2357). A `providerUi: null` trace can only mean the recording
 * seam did not thread the provider's capability object — a real provider's
 * `.ui` getter is never null (lib/providers/interface.js) and
 * getProviderForWorkspace returns undefined only for a workspace naming a provider
 * Harbour does not register (lib/providers/registry.js, LIN-4696), which a session never holds.
 * So the only question worth asking is whether that null was HARMLESS
 * (a Linear workspace, where null already renders identically to the real
 * provider) or a DIVERGENT regression (any other provider).
 *
 * The verdict is derived by calling the existing `resolvePromptUi` rule —
 * never a hardcoded `provider !== 'linear'` test — so this can never disagree
 * with what the prompt renderer actually produced.
 *
 * LIN-2361 (plan-review G2): `resolvePromptUi`'s output shape changed (added `fixedStates`), and
 * this function's whole-object `JSON.stringify` equality below is exactly the kind of comparison
 * a shape change can silently move. It does not move here: `fixedStates` is `null` on both sides
 * for every provider that doesn't declare it (the base-class default), and GitHub — the one
 * provider that does declare it — was already DIVERGENT on `displayName` alone, so its verdict is
 * unchanged too. Any future provider that declares `fixedStates` while otherwise matching the
 * Linear floor would newly read divergent (correctly — it IS a capability difference).
 *

 * @param {Array<{providerUi, featureFlags, timestamp}>} traces
 * @param {Object|null} expectedUi - The workspace's real provider.ui
 * @returns {{traces:number, untracedContext:number, divergent:number, benign:number, newestUntracedContextAt:string|null}}
 */
export function providerContextVerdict(traces, expectedUi) {
  let untracedContext = 0;
  let divergent = 0;
  let benign = 0;
  let newestMs = 0;

  for (const trace of traces || []) {
    if (!trace || trace.providerUi != null) continue;
    untracedContext++;

    const flags = trace.featureFlags || {};
    const asIs = resolvePromptUi(flags, null);
    const expected = resolvePromptUi(flags, expectedUi);
    const isDivergent = JSON.stringify(asIs) !== JSON.stringify(expected);
    if (isDivergent) divergent++;
    else benign++;

    const ms = trace.timestamp instanceof Date ? trace.timestamp.getTime() : new Date(trace.timestamp).getTime();
    if (Number.isFinite(ms) && ms > newestMs) newestMs = ms;
  }

  return {
    traces: (traces || []).length,
    untracedContext,
    divergent,
    benign,
    newestUntracedContextAt: newestMs ? new Date(newestMs).toISOString() : null
  };
}

// Process-monotonic sequence stamped on every record. The listing sorts
// newest-first by `timestamp` (ms resolution), but two records written inside
// the same millisecond would tie — leaving their relative order at the mercy of
// the storage layer's scan order. `_seq` is a deterministic, strictly-increasing
// tiebreaker so a same-millisecond burst still lists in true write order. Across
// a restart the counter resets to 0, but timestamps then differ by far more than
// a millisecond, so cross-restart ties can't occur.
let traceSeq = 0;

/**
 * Prompt trace store for recording full AI recommendation generations.
 */
export class PromptTraceStore {
  /**
   * @param {Object} options
   * @param {Object} options.collection - MongoDB/MangoDB collection
   */
  constructor(options = {}) {
    this.collection = options.collection;
  }

  /**
   * Records a prompt trace. Fire-and-forget: never throws to the caller, and
   * tolerates a missing collection or an insert failure (a recording error must
   * never fail or surface to an LLM call).
   *
   * @param {Object} trace - Trace content + attribution
   * @returns {Promise<Object>} The created record
   */
  async record(trace = {}) {
    const now = new Date();
    const str = (v) => (typeof v === 'string' ? v : v == null ? null : String(v));
    const obj = (v) => (v && typeof v === 'object' ? v : null);
    const doc = {
      _id: crypto.randomUUID(),
      _seq: traceSeq++,
      urlKey: trace.urlKey || null,
      feature: trace.feature || null,
      issueIdentifier: trace.issueIdentifier || null,
      timestamp: now,
      // input
      metaPrompt: str(trace.metaPrompt),
      model: trace.model || null,
      featureFlags: obj(trace.featureFlags),
      providerUi: obj(trace.providerUi),
      // output
      rawContent: str(trace.rawContent),
      reasoning: str(trace.reasoning),
      prompt: str(trace.prompt),
      finalPrompt: str(trace.finalPrompt),
      finishReason: trace.finishReason || null,
      truncated: typeof trace.truncated === 'boolean' ? trace.truncated : null,
      codeRoute: trace.codeRoute || null
    };

    if (!this.collection) return doc;

    try {
      await this.collection.insertOne(doc);
      return doc;
    } catch (err) {
      console.error('Error recording prompt trace:', err);
      return doc; // fire-and-forget
    }
  }

  /**
   * Lists recent prompt traces for a workspace, newest-first. Session-auth and
   * owner-only (the route gates it, LIN-4638): this returns content-bearing
   * records and must never back a proxy token-auth or /kpis surface.
   *
   * @param {string} urlKey - Workspace URL key
   * @param {Object} [options]
   * @param {number} [options.limit=50]
   * @param {number} [options.offset=0]
   * @returns {Promise<{items: Array, total: number}>}
   */
  async listTraces(urlKey, { limit = 50, offset = 0 } = {}) {
    if (!urlKey || !this.collection) {
      return { items: [], total: 0 };
    }

    try {
      // LIN-3163 (LIN-3157 B): filter/sort/skip/limit in the database over the
      // workspace's FULL retained history — the default 30-day read-horizon
      // predicate is gone from this paged list (traces are kept forever unless the
      // workspace owner sets a shorter time, LIN-4638).
      // The sort keeps today's same-millisecond `_seq` tie-break and adds a
      // trailing `_id` so paging is total-ordered; a legacy row with no `_seq`
      // sorts last within the tie. The sort below is exactly the
      // `{urlKey:1,timestamp:-1,_seq:-1,_id:-1}` index key after its `urlKey`
      // prefix, so the read is index-backed with no blocking sort; change
      // either the sort or that index spec without the other and the planner
      // falls back to a full-workspace sort (LIN-3163). `total` comes from
      // countDocuments over the SAME query.
      const query = { urlKey };
      const total = await this.collection.countDocuments(query);
      const docs = await this.collection.find(query)
        .sort({ timestamp: -1, _seq: -1, _id: -1 })
        .skip(offset)
        .limit(limit)
        .toArray();

      return {
        items: docs.map(doc => ({
          id: doc._id,
          urlKey: doc.urlKey,
          feature: doc.feature,
          issueIdentifier: doc.issueIdentifier,
          model: doc.model,
          featureFlags: doc.featureFlags,
          providerUi: doc.providerUi,
          metaPrompt: doc.metaPrompt,
          rawContent: doc.rawContent,
          reasoning: doc.reasoning,
          prompt: doc.prompt,
          finalPrompt: doc.finalPrompt,
          finishReason: doc.finishReason,
          truncated: doc.truncated,
          codeRoute: doc.codeRoute || null,
          timestamp: doc.timestamp?.toISOString?.() || doc.timestamp
        })),
        total
      };
    } catch (err) {
      console.error('Error listing prompt traces:', err);
      return { items: [], total: 0 };
    }
  }

  /**
   * Summarizes provider-context regression signal for a workspace (LIN-2357):
   * counts + a coverage basis, never trace content. Complements `listTraces` —
   * the disclosure this store's own privacy header calls for so a null
   * `providerUi` (a recording-seam regression, see `providerContextVerdict`)
   * doesn't sit unread the way it did before this ticket.
   *
   * Deliberately its OWN unpaginated query, served by the same `listTraces`
   * paged-list index `{urlKey, timestamp:-1, _seq:-1, _id:-1}` via its
   * `{urlKey, timestamp}` prefix (no new index): the disclosure must reflect the
   * workspace's whole 30-day read window, not whatever page a caller of
   * `listTraces` happened to request. Projected to only the three fields the
   * fold needs — content-bearing fields (metaPrompt, rawContent, finalPrompt,
   * etc.) never leave the query, reinforcing this file's privacy header at the
   * read layer rather than relying on the fold to discard them.
   *
   * @param {string} urlKey - Workspace URL key
   * @param {Object} [options]
   * @param {Object|null} [options.expectedUi] - The workspace's real provider.ui
   * @returns {Promise<Object>} Same shape as EMPTY_PROVIDER_CONTEXT
   */
  async summarizeProviderContext(urlKey, { expectedUi = null } = {}) {
    if (!urlKey || !this.collection) {
      return EMPTY_PROVIDER_CONTEXT;
    }

    try {
      // LIN-3162 (LIN-3157 A2): the reporting window is bounded on `timestamp`
      // via the shared read horizon, not on the expiry stamp.
      const docs = await this.collection.find(
        { urlKey, timestamp: { $gte: readHorizonStart() } },
        { projection: { providerUi: 1, featureFlags: 1, timestamp: 1 } }
      ).toArray();

      const verdict = providerContextVerdict(docs, expectedUi);
      return {
        ...verdict,
        expectedDisplayName: resolvePromptUi({}, expectedUi).displayName,
        basis: PROVIDER_CONTEXT_BASIS
      };
    } catch (err) {
      console.error('Error summarizing provider context:', err);
      return EMPTY_PROVIDER_CONTEXT;
    }
  }

  /**
   * Deletes one workspace's traces older than `cutoff` (LIN-4638): the
   * retention sweep's only delete. Scoped by design, so the unconditional
   * evictor LIN-3163 removed does not come back: with no `urlKey` or no valid
   * `cutoff` it deletes nothing. `{urlKey, timestamp < cutoff}` is served by the
   * `{urlKey:1, timestamp:-1, _seq:-1, _id:-1}` index through its prefix, so
   * it needs no index of its own. Throws on a store failure (the sweep logs it).
   *
   * @param {string} urlKey - Workspace URL key
   * @param {Date} cutoff - traces strictly older than this are removed
   * @returns {Promise<number>} Number of traces removed
   */
  async deleteOlderThan(urlKey, cutoff) {
    if (!urlKey || typeof urlKey !== 'string' || !this.collection) return 0;
    if (!(cutoff instanceof Date) || !Number.isFinite(cutoff.getTime())) return 0;
    const result = await this.collection.deleteMany({ urlKey, timestamp: { $lt: cutoff } });
    return result?.deletedCount || 0;
  }

  /**
   * Clears all records for a workspace (used in tests).
   * @param {string} urlKey - Workspace URL key
   * @returns {Promise<number>} Number of records removed
   */
  async clear(urlKey) {
    if (!this.collection) return 0;
    try {
      const result = await this.collection.deleteMany(urlKey ? { urlKey } : {});
      return result.deletedCount || 0;
    } catch (err) {
      console.error('Error clearing prompt traces:', err);
      return 0;
    }
  }
}
