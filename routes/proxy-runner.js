/**
 * Runner proxy routes (LIN-3130 S2a / LIN-3059 P4) — the server-side runner
 * surface over the proxy credential:
 *
 *   GET  /api/proxy/runner/poll
 *   POST /api/proxy/runner/take/:id
 *   POST /api/proxy/runner/feedback/:id
 *   POST /api/proxy/runner/usage/:id   (LIN-4198, lib/request-usage-intake.js)
 *   POST /api/proxy/runner/heartbeat   (LIN-1952, lib/consumer-heartbeat-ingest.js)
 *
 * Mount shape (F2). `routes/proxy.js` mounts this factory PATH-LESS, like the
 * halt/kickoff/dispatch sub-routers, and this factory's FIRST statement is the
 * PATH-SCOPED gate `router.use('/api/proxy/runner', proxyLimiter,
 * authenticateProxyToken, requireGrant('take'))`. The gate is never repeated
 * inside a handler:
 *
 *   - a path-less `router.use(gate)` here would run for EVERY proxy request
 *     that reached this sub-router — a path-scoped mount is required;
 *   - Express matches a `use` path by segment prefix, so `/api/proxy/runner-x`
 *     and every other proxy path fall through untouched, leaving unrelated
 *     routes' own auth/limiter chains intact.
 *
 * `haltReadTimeoutMs` is a defaulted param and is NOT passed from the composer
 * (it is not bound there), so the factory default applies.
 *
 * The path-scoped `requireGrant('take')` gate refuses any token without the
 * grant. Only a runner copy carries it: `routes/proxy-tokens-admin.js` mints
 * `RUNNER_GRANTS` for that purpose. There is no
 * `resolveProviderAccess` call site here (no provider lane, no credential
 * fingerprint) — the runner talks to the dispatch stores directly.
 *
 * The three handlers reuse the shared helpers extracted in S2a.0
 * (lib/dispatch-feedback-validation.js, lib/wake-credential.js,
 * lib/poll-halt.js) rather than forking the dispatch route's logic.
 */
// LIN-4468: imported, not injected like the other routers' `requireWriteScope`, so a test that builds
// this factory alone (several do) still gets the real gate.
import { requireStageWrite } from '../lib/stage-write-gate.js';
import { Router } from 'express';
import { badRequest, jsonError, notFound, replyStoreFault } from '../lib/errors.js';
import { validateFeedbackBody } from '../lib/dispatch-feedback-validation.js';
import { WIRE_INPUTS, retiredNameRefusal } from '../lib/retired-wire-names.js';
import { UUID_REGEX } from '../lib/dispatch-validation.js';
import { buildWakeCredentialProvisioner } from '../lib/wake-credential.js';
import { readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS } from '../lib/poll-halt.js';
import { getConsumerLastSeenAt } from '../lib/consumer-poll-warning.js';
import { createHeartbeatIngest } from '../lib/consumer-heartbeat-ingest.js';
import { isRunnerTarget } from '../lib/runner-owner-gate.js';
import { SESSION_TARGETS } from '../lib/dispatch-targets.js';
import { publicOrigin } from '../lib/public-origin.js';
import { postUsage } from '../lib/request-usage-intake.js';

const POLL_ROUTE = '/api/proxy/runner/poll';
const TAKE_ROUTE = '/api/proxy/runner/take/:id';
const FEEDBACK_ROUTE = '/api/proxy/runner/feedback/:id';
const HEARTBEAT_ROUTE = '/api/proxy/runner/heartbeat';
const USAGE_ROUTE = '/api/proxy/runner/usage/:id';

/**
 * @param {Object} deps
 * @param {Function} deps.proxyLimiter - The proxy rate limiter, injected (see `proxyLimiter` in routes/proxy.js)
 * @param {Function} deps.authenticateProxyToken - Proxy bearer-token auth middleware
 * @param {Function} deps.requireGrant - Grant-gate middleware factory (lib/require-grant.js)
 * @param {Function} deps.logEvent - Proxy event/audit logger
 * @param {Object} deps.dispatchQueueStore - Dispatch queue store (pollAvailable/takeItem/addFeedback)
 * @param {Object} deps.dispatchTokenStore - Dispatch token store, for other-consumer recency
 * @param {Object} deps.proxyTokenStore - Proxy token store, used to provision wake credentials
 * @param {Object} deps.workspaceHaltStore - Durable per-workspace operator halt store
 * @param {Object} [deps.consumerHeartbeatStore] - Consumer heartbeat store (LIN-1952)
 * @param {number} [deps.haltReadTimeoutMs] - Bounded halt-read timeout (default POLL_HALT_READ_TIMEOUT_MS)
 * @param {{forRequest: Function}} [deps.leftoverStep] - LIN-4373: the leftover step, built once in
 *   server.js (lib/dispatch-leftover-hook.js); absent means no leftover step (today's wake)
 */
export function createProxyRunnerRoutes({
  proxyLimiter,
  authenticateProxyToken,
  requireGrant,
  logEvent,
  dispatchQueueStore,
  dispatchTokenStore,
  proxyTokenStore,
  workspaceHaltStore,
  consumerHeartbeatStore = null,
  leftoverStep = null,
  requestUsageStore = null,
  haltReadTimeoutMs = POLL_HALT_READ_TIMEOUT_MS
}) {
  const router = Router();

  // PATH-SCOPED gate at the runner mount — the factory's first statement. See
  // the module header for why a path-less gate is forbidden here.
  router.use('/api/proxy/runner', proxyLimiter, authenticateProxyToken, requireGrant('take'));

  /**
   * GET /api/proxy/runner/poll
   * Poll the dispatch queue for the authenticated runner's workspace.
   *
   * Additive to the consumer poll contract: this response is
   * `{ items, halt?, otherConsumerLastSeenAt }`. `otherConsumerLastSeenAt` is
   * DELIBERATELY dispatch-token-only (the store call below passes no
   * `proxyTokenStore`) — it is what detects a separate Simple Dispatcher
   * consumer, and must not be diluted by the runner's own token.
   *
   * The halt read is bounded by `haltReadTimeoutMs` and never turns the poll
   * into a non-2xx (lib/poll-halt.js); on a cold cache the key is omitted.
   * `pollAvailable` is never timed out, and its own rejection still 500s.
   */
  router.get(POLL_ROUTE, async (req, res) => {
    try {
      const itemsPromise = dispatchQueueStore.pollAvailable(req.proxyUrlKey);
      // Mark the promise handled immediately so a pollAvailable rejection
      // arriving while the (independently bounded) halt read is still in
      // flight never surfaces as an unhandledRejection. `await itemsPromise`
      // below still throws with the original error.
      itemsPromise.catch(() => {});
      const [halt, otherConsumerLastSeenAt, items] = await Promise.all([
        readHaltForPoll(workspaceHaltStore, req.proxyUrlKey, haltReadTimeoutMs),
        getConsumerLastSeenAt(dispatchTokenStore, req.proxyUrlKey),
        itemsPromise
      ]);
      // LIN-3622: a runner is only ever advertised what it can run. The filter
      // lives here, not in `pollAvailable`: routes/dispatch.js (the dispatch-token
      // poll, the dash consumer's door) shares that method and must keep seeing
      // `dash`. An absent target counts as `cli` (isRunnerTarget).
      const runnable = items.filter((i) => isRunnerTarget(i.target));
      logEvent(req, POLL_ROUTE, 200);
      res.json({ items: runnable, ...(halt ? { halt } : {}), otherConsumerLastSeenAt });
    } catch (err) {
      // LIN-3805: a store fault is a retryable 503, never the final 500/404 answers.
      if (replyStoreFault(res, err, { logEvent: (status) => logEvent(req, POLL_ROUTE, status) })) return;
      logEvent(req, POLL_ROUTE, 500);
      console.error('Runner poll error:', err.message);
      jsonError(res, 500, 'Failed to poll dispatch queue');
    }
  });

  /**
   * POST /api/proxy/runner/heartbeat (LIN-1952)
   * The runner kit's consumer heartbeat. Same handler as POST
   * /api/dispatch/heartbeat; the `take` gate above is its only auth.
   */
  router.post(HEARTBEAT_ROUTE, requireStageWrite('runnerHeartbeat'), createHeartbeatIngest({
    store: consumerHeartbeatStore,
    logEvent,
    endpoint: HEARTBEAT_ROUTE,
    identify: (req) => ({ urlKey: req.proxyUrlKey, tokenId: req.proxyTokenId ?? null })
  }));

  /**
   * POST /api/proxy/runner/take/:id
   * Atomically claim and remove an item from the authenticated runner's own
   * workspace queue. Mirrors the consumer take contract: `{ item, dispatchId }`.
   */
  router.post(TAKE_ROUTE, requireStageWrite('runnerTake'), async (req, res) => {
    const { id } = req.params;

    if (!UUID_REGEX.test(id)) {
      logEvent(req, TAKE_ROUTE, 400);
      return badRequest.json(res, 'Invalid item ID format');
    }

    try {
      const item = await dispatchQueueStore.takeItem(
        id, req.proxyUrlKey, req.proxyTokenLabel, req.proxyTokenId,
        // LIN-3622: refuse dash/local inside the atomic delete, so a runner can
        // neither see nor remove a row it cannot run (404, row stays queued).
        { targets: SESSION_TARGETS }
      );

      if (!item) {
        logEvent(req, TAKE_ROUTE, 404);
        return notFound.json(res, 'Item not found or already taken');
      }

      logEvent(req, TAKE_ROUTE, 200);
      res.json({ item, dispatchId: item.id });
    } catch (err) {
      // LIN-3805: a store fault is a retryable 503, never the final 500/404 answers.
      if (replyStoreFault(res, err, { logEvent: (status) => logEvent(req, TAKE_ROUTE, status) })) return;
      logEvent(req, TAKE_ROUTE, 500);
      console.error('Runner take error:', err.message);
      jsonError(res, 500, 'Failed to take item');
    }
  });

  /**
   * POST /api/proxy/runner/feedback/:id
   * Post feedback on a taken item. Ownership is enforced inside the store's
   * single atomic update; a bearer that did not take the item gets a 404.
   * Mirrors /api/dispatch/feedback, including the 422 for a retired decision kind (LIN-4541).
   */
  router.post(FEEDBACK_ROUTE, requireStageWrite('runnerFeedback'), async (req, res) => {
    const { id } = req.params;

    if (!UUID_REGEX.test(id)) {
      logEvent(req, FEEDBACK_ROUTE, 400);
      return badRequest.json(res, 'Invalid item ID format');
    }

    // Wake-path credential provisioning policy — shared with the dispatch
    // feedback route (lib/wake-credential.js).
    const baseUrl = publicOrigin(req);
    const createdBy = req.proxyCreatedBy ?? null;
    const provisionWakeCredential = buildWakeCredentialProvisioner({
      proxyTokenStore,
      urlKey: req.proxyUrlKey,
      baseUrl,
      createdBy,
      // LIN-4468: the resumed PARENT's stage stamps the wake token (lib/wake-credential.js).
      itemStamp: { store: dispatchQueueStore, itemId: id }
    });
    // LIN-4373: the same leftover step as the dispatch feedback route, bound to this
    // request's origin (never resolveEmailLinkOrigin, which may be unset) and the token's
    // own workspace.
    const wakeHook = leftoverStep?.forRequest({ baseUrl, workspaceId: req.proxyWorkspaceId ?? null });

    // LIN-4627 (R4): a retired wire name first. The old step-id field is refused 422 naming `stepId`, whatever its value: the
    // name is retired, so LIN-1297's tolerance (which drops a bad value) does not apply to it.
    const refused = retiredNameRefusal(WIRE_INPUTS.RUNNER_FEEDBACK, req.body);
    if (refused) {
      logEvent(req, FEEDBACK_ROUTE, refused.status);
      return jsonError(res, refused.status, refused.error, { code: refused.code, retired: refused.retired, use: refused.use });
    }
    const validation = validateFeedbackBody(req.body);
    if (validation.error) {
      // LIN-4541: a retired decision kind is a 422 naming the records route; every other refusal is the 400 it always was.
      if (validation.status === 422) {
        logEvent(req, FEEDBACK_ROUTE, 422);
        return jsonError(res, 422, validation.error, { code: validation.code });
      }
      logEvent(req, FEEDBACK_ROUTE, 400);
      return badRequest.json(res, validation.error);
    }
    const feedback = validation.value;

    try {
      const result = await dispatchQueueStore.addFeedback(
        id,
        req.proxyUrlKey,
        feedback,
        req.proxyTokenLabel,
        provisionWakeCredential,
        { takenByTokenId: req.proxyTokenId, wakeHook }
      );

      if (!result) {
        logEvent(req, FEEDBACK_ROUTE, 404);
        return notFound.json(res, 'Item not found or feedback not allowed');
      }

      logEvent(req, FEEDBACK_ROUTE, 200);
      res.json(result);
    } catch (err) {
      // LIN-3805: a store fault is a retryable 503, never the final 500/404 answers.
      if (replyStoreFault(res, err, { logEvent: (status) => logEvent(req, FEEDBACK_ROUTE, status) })) return;
      logEvent(req, FEEDBACK_ROUTE, 500);
      console.error('Runner feedback error:', err.message);
      jsonError(res, 500, 'Failed to post feedback');
    }
  });

  /**
   * POST /api/proxy/runner/usage/:id (LIN-4198, D3): per-request usage records for an item
   * the runner took. The runner twin of POST /api/dispatch/usage/:itemId, through the same
   * shared intake (lib/request-usage-intake.js). Ownership is the feedback rule, keyed on
   * the taking runner token's id, so a bearer that did not take the item gets a 404.
   * The path-scoped gate above already requires the `take` grant.
   */
  router.post(USAGE_ROUTE, requireStageWrite('runnerUsage'), async (req, res) => {
    const { id } = req.params;

    if (!UUID_REGEX.test(id)) {
      logEvent(req, USAGE_ROUTE, 400);
      return badRequest.json(res, 'Invalid item ID format');
    }

    try {
      const outcome = await postUsage({
        dispatchQueueStore,
        store: requestUsageStore,
        itemId: id,
        urlKey: req.proxyUrlKey,
        tokenLabel: req.proxyTokenLabel,
        takenByTokenId: req.proxyTokenId,
        body: req.body
      });
      logEvent(req, USAGE_ROUTE, outcome.status);
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      // LIN-3805 precedent: a store fault is a retryable 503, never a final answer.
      if (replyStoreFault(res, err, { logEvent: (status) => logEvent(req, USAGE_ROUTE, status) })) return;
      logEvent(req, USAGE_ROUTE, 500);
      console.error('Runner usage error:', err.message);
      jsonError(res, 500, 'Failed to post usage');
    }
  });

  return router;
}
