// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/openrouter-error.js — an OpenRouter failure carries its class as data (LIN-4615).
 *
 * Every OpenRouter throw in lib/ is built here, from the HTTP status OpenRouter answered
 * (or from the abort, for a timeout). One class also reads the body: a 404 or 503 that names
 * the data policy is `no-private-provider` (LIN-4639, `openRouterReasonOf`). Consumers map the error by its fields, never by its
 * message: OpenRouter's own 401 body is "User not found.", so a route that tested
 * `message.includes('not found')` before `'OpenRouter'` told every caller "Issue not found"
 * when the workspace's OpenRouter key had been rejected.
 *
 * `.message` keeps the old wording ("OpenRouter API error: 401 - <body>", "OpenRouter
 * request timed out") for logs. It holds the upstream body, so it never goes on the wire:
 * the reply a route gives is built from the fixed sentence table below, which is how the
 * key, or any other upstream text, stays out of a response.
 *
 * A leaf: it imports nothing, so lib/openrouter.js and lib/openrouter-catalog.js can both
 * import it without a cycle.
 */

export const OPENROUTER_PROVIDER = 'openrouter';

/**
 * The reason table, by class. `http` is the status Harbour answers: 502 when OpenRouter
 * refused the call (it will refuse again until someone acts), 503 when it may pass on a
 * retry. A rate limit answers 503, not 429, so it is never mistaken for Harbour's own
 * per-token 429.
 */
export const OPENROUTER_REASONS = Object.freeze({
  'key-rejected': Object.freeze({ code: 'OPENROUTER_KEY_REJECTED', http: 502, retryable: false }),
  'no-credit': Object.freeze({ code: 'OPENROUTER_NO_CREDIT', http: 502, retryable: false }),
  'model-unavailable': Object.freeze({ code: 'OPENROUTER_MODEL_UNAVAILABLE', http: 502, retryable: false }),
  'rate-limited': Object.freeze({ code: 'OPENROUTER_RATE_LIMITED', http: 503, retryable: true }),
  'timeout': Object.freeze({ code: 'OPENROUTER_TIMEOUT', http: 503, retryable: true }),
  'upstream-error': Object.freeze({ code: 'OPENROUTER_UPSTREAM_ERROR', http: 503, retryable: true }),
  'request-rejected': Object.freeze({ code: 'OPENROUTER_REQUEST_REJECTED', http: 502, retryable: false }),
  // LIN-4639: every request carries Harbour's data policy (`OPENROUTER_DATA_POLICY` in
  // lib/openrouter.js), so "no provider for this model keeps to it" is a normal outcome,
  // not a missing model and not worth a retry: it refuses until someone picks another model.
  'no-private-provider': Object.freeze({ code: 'OPENROUTER_NO_PRIVATE_PROVIDER', http: 502, retryable: false }),
});

/**
 * True when an upstream body says no endpoint matched the request's data policy
 * (LIN-4639). OpenRouter words it "No endpoints found matching your data policy …";
 * the docs disagree on whether it answers 404 or 503, so `openRouterReasonOf` asks this
 * for both. It needs "no endpoints/providers" AND a data-policy phrase, so a plain
 * "model not found" or "no endpoints found for <model>" keeps its status class. Reads
 * only the head of the body; the body itself never leaves this module's log message.
 * @param {string} [upstreamBody]
 */
export function isDataPolicyRefusal(upstreamBody) {
  if (typeof upstreamBody !== 'string' || !upstreamBody) return false;
  const head = upstreamBody.slice(0, 2000);
  return /\bno\s+(?:allowed\s+)?(?:endpoints|providers)\b[\s\S]*?\b(?:data[\s_-]+policy|zero[\s_-]+data[\s_-]+retention|zdr|data[\s_-]+collection)\b/i.test(head);
}

/**
 * The class of an OpenRouter HTTP status. Derived from the status alone, never the body,
 * with one exception (LIN-4639, loosening LIN-4615 for this case only): a 404 or 503 whose
 * body says no endpoint matches the data policy is `no-private-provider`, so a refusal
 * Harbour's own data setting causes never reads as "model gone" or "retry shortly".
 * @param {number} status
 * @param {string} [upstreamBody] - consulted only for 404 and 503
 */
export function openRouterReasonOf(status, upstreamBody) {
  if ((status === 404 || status === 503) && isDataPolicyRefusal(upstreamBody)) return 'no-private-provider';
  if (status === 401 || status === 403) return 'key-rejected';
  if (status === 402) return 'no-credit';
  if (status === 404) return 'model-unavailable';
  if (status === 429) return 'rate-limited';
  if (status >= 500) return 'upstream-error';
  return 'request-rejected';
}

const tag = (status) => (status == null ? '' : ` (HTTP ${status})`);

/**
 * The one sentence each class says on the wire. Fixed text plus the status number: no
 * upstream words. Each names OpenRouter, so a reader can tell Harbour's AI credential or
 * model from the ticket.
 */
const SENTENCES = Object.freeze({
  'key-rejected': (s) => `OpenRouter rejected Harbour's API key${tag(s)}. Reconnect OpenRouter or replace the key; the ticket is not at fault.`,
  'no-credit': (s) => `OpenRouter refused the call for lack of credit${tag(s)}. Add credit to the OpenRouter account; the ticket is not at fault.`,
  'model-unavailable': (s) => `OpenRouter could not serve the requested model${tag(s)}; the ticket is not at fault.`,
  'rate-limited': (s) => `OpenRouter rate-limited the call${tag(s)}. Retry shortly.`,
  'timeout': () => 'The OpenRouter request timed out. Retry shortly.',
  'upstream-error': (s) => `OpenRouter failed with a server error${tag(s)}. Retry shortly.`,
  'request-rejected': (s) => `OpenRouter rejected the request${tag(s)}.`,
  'no-private-provider': (s) => `OpenRouter had no provider for the requested model that does not train on or routinely keep prompts${tag(s)}. That is Harbour's data setting working: choose another model. The ticket is not at fault.`,
});

/** The fixed wire sentence for an OpenRouterError. */
export function openRouterSentenceOf(err) {
  return SENTENCES[err.reason](err.upstreamStatus);
}

/**
 * An OpenRouter call failed. Build it with `openRouterHttpError` or
 * `openRouterTimeoutError`, never directly with a message to parse later.
 */
export class OpenRouterError extends Error {
  /**
   * @param {string} message - log text; may hold the upstream body, so never sent to a client
   * @param {{reason: string, upstreamStatus: number|null}} facts
   */
  constructor(message, { reason, upstreamStatus = null }) {
    super(message);
    const row = OPENROUTER_REASONS[reason];
    if (!row) throw new TypeError(`Unknown OpenRouter reason: ${reason}`);
    this.name = 'OpenRouterError';
    this.provider = OPENROUTER_PROVIDER;
    this.reason = reason;
    this.code = row.code;
    this.upstreamStatus = upstreamStatus;
    this.retryable = row.retryable;
  }
}

/**
 * OpenRouter answered a non-2xx status. The message keeps the old log wording:
 * `OpenRouter <api> error: <status>` plus ` - <body>` when a body was read.
 * @param {number} status - OpenRouter's HTTP status
 * @param {string} [upstreamBody] - the response text, for the log only
 * @param {{api?: string}} [opts] - `api` names the endpoint in the message ('API', 'models API')
 */
export function openRouterHttpError(status, upstreamBody, { api = 'API' } = {}) {
  const body = upstreamBody == null ? '' : ` - ${upstreamBody}`;
  return new OpenRouterError(`OpenRouter ${api} error: ${status}${body}`, {
    reason: openRouterReasonOf(status, upstreamBody), upstreamStatus: status,
  });
}

/** The call was aborted (its own timer, or an external signal). Same message as before. */
export function openRouterTimeoutError() {
  return new OpenRouterError('OpenRouter request timed out', { reason: 'timeout', upstreamStatus: null });
}

/** True for an error built here. Duck-typed on the fields, so a copy across realms still counts. */
export function isOpenRouterError(err) {
  return !!err && err.provider === OPENROUTER_PROVIDER && Object.hasOwn(OPENROUTER_REASONS, err.reason);
}

/**
 * The HTTP reply a route gives for an OpenRouter failure, or null for any other error,
 * so a route tries this first and falls through to its own mapping. The body carries the
 * fixed sentence and the class fields; never `err.message` or the upstream body.
 * @param {Error} err
 * @returns {{status: number, body: {error: string, code: string, provider: string, reason: string, upstreamStatus: number|null, retryable: boolean}}|null}
 */
export function openRouterFailureOf(err) {
  if (!isOpenRouterError(err)) return null;
  const row = OPENROUTER_REASONS[err.reason];
  return {
    status: row.http,
    body: {
      error: openRouterSentenceOf(err),
      code: row.code,
      provider: OPENROUTER_PROVIDER,
      reason: err.reason,
      upstreamStatus: err.upstreamStatus,
      retryable: row.retryable,
    },
  };
}

/**
 * `openRouterFailureOf` as `[status, sentence, facts]`, ready to spread into
 * `jsonError(res, …)` or `keepaliveError(keepalive, …)` (the shape of `truncationFailureOf`),
 * or null for any other error. The one place a route unpacks the reply body (LIN-4639).
 * @param {Error} err
 * @returns {[number, string, Object]|null}
 */
export function openRouterReplyOf(err) {
  const failure = openRouterFailureOf(err);
  if (!failure) return null;
  const { error: sentence, ...facts } = failure.body;
  return [failure.status, sentence, facts];
}

/** The generic chat failure text, unchanged for every error that is not an OpenRouter one. */
export const CHAT_FAILURE_MESSAGE = 'Failed to generate a response';

/**
 * The SSE `error` frame a chat route (Flight Companion turn and boot, the proxy turn, task
 * chat) sends for a caught error. An OpenRouter failure says which class, from the fixed
 * table; anything else is exactly the frame it has always been. Never `error.message`
 * (the LIN-2631 rule: internal text does not reach the wire).
 * @param {Error} err
 * @param {string} [fallback] - the route's own generic text for a non-OpenRouter error
 *   (LIN-4639: the roadmap frames keep their wording; a chat route passes nothing)
 * @returns {{message: string, code?: string, provider?: string, reason?: string, upstreamStatus?: number|null, retryable?: boolean}}
 */
export function chatFailureFrameOf(err, fallback = CHAT_FAILURE_MESSAGE) {
  const failure = openRouterFailureOf(err);
  if (!failure) return { message: fallback };
  const { error, ...facts } = failure.body;
  return { message: error, ...facts };
}
