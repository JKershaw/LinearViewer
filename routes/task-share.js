/**
 * Task share routes (LIN-3330, Subtask C of LIN-3324).
 *
 * OWNER (session, behind `workspaceFromUrl`, gated by the shared owner-mint
 * refusal — the same seam the runner/dispatch mints use):
 *   POST /workspace/:urlKey/api/task/:identifier/share          — mint a link
 *   GET  /workspace/:urlKey/api/task/:identifier/shares         — list (no token)
 *   POST /workspace/:urlKey/api/task/:identifier/shares/:id/revoke — revoke
 *
 * PUBLIC (no session; `/t/` is exempt from PAT auto-login and token refresh):
 *   GET /t/:token        — the guest task page (owner page, controls hidden)
 *   GET /t/:token/state  — held-facts repaint, the owner endpoint's JSON without the owner fields (LIN-4070 B2:
 *                          it reads the holder only; it is built with no refresh function and starts no fetch)
 *   GET /t/:token/timeline — the "Steps on one clock" fragment without dollars (LIN-4405)
 *
 * Spend (LIN-4405, John's ruling on LIN-4395: "Owner and members see spend; guests see the picture without
 * dollars"). This is the one place a guest response takes something OUT of the model rather than leaving a fragment
 * out: the page and the timeline fragment both pass the timeline through `withoutSpend` (lib/task-timeline.js), which
 * returns a copy, so the cached page result is never changed. `/t/:token/state` carries no timeline at all.
 *
 * Refusal contract (the plan's request matrix): a malformed token 404s BEFORE
 * any store read; unknown, revoked, owner-changed and (for the page) a
 * tracker-not-found all answer the SAME 404; a store/owner-check throw, a
 * credential that cannot be used, and a tracker outage all answer the SAME 503.
 * Revoked is deliberately indistinguishable from never-issued. There is no
 * stored-only fallback and no rate limit (John's rulings).
 *
 * Expiry (LIN-4676): a link that reads Jira is stamped `expiresAt` when it is made
 * (`TASK_SHARE_JIRA_TTL_MS`, lib/task-share-store.js), and at or after it the link is
 * treated exactly like a revoked one, in `resolveScopedRecord`, the one gate all three
 * guest routes pass first: the same 404, so a guest cannot tell expired from revoked from
 * unknown. Linear, GitHub and local links get no stamp and never expire.
 *
 * Render-time masking (LIN-3389): the page, the HTML fields of `/state` and the
 * timeline fragment (LIN-4405) pass through `maskSecretsInHtml` (existing secret-scan rules, over
 * entity-decoded text) at the response boundary. A hit is MASKED and served,
 * never refused; the log carries rule ids and an 8-hex token-hash prefix only.
 * A masker throw fails closed with the usual 503. LIN-3261 still owns the
 * scheduled scan and extra patterns.
 *
 * The 5-second cache holds ONLY the loader's page result (`{model}` and the held state, LIN-4070), per
 * `(urlKey, issueIdentifier, source)`, with single-flight so concurrent guests
 * share one tracker read. Failures are never cached, and it sits after every
 * auth check, so a revoke or an owner change takes effect on the next request.
 * The timeline fragment does not use it: it reads through the shared timeline cache (`timelineFragment`,
 * lib/task-timeline.js), which holds stored facts only and is also behind every auth check.
 */

import { Router } from 'express';
import { renderErrorPage } from '../lib/render.js';
import { frameViewer } from '../lib/components/frame.js';
import { jsonError } from '../lib/errors.js';
import { isValidIssueId } from '../lib/workspace.js';
import { isWellFormedTaskShareToken, isTaskShareExpired, TASK_SHARE_JIRA_TTL_MS } from '../lib/task-share-store.js';
import { maskSecretsInHtml } from '../lib/mask-secrets-in-html.js';
import { resolveOwnerMintRefusal, sendOwnerRefusal } from '../lib/owner-mint-refusals.js';
import { readOwnerSeamStatus } from '../lib/workspace-owner.js';
import { pageStatusOf } from '../lib/task-state.js';
import { withoutSpend } from '../lib/task-timeline.js';
import { renderTaskTimeline } from '../lib/render-task-timeline.js';
import {
  renderTaskPage,
  renderTaskStatus,
  renderTaskTrack,
} from '../lib/render-task-page.js';

/** The loader-result cache window. A revoke/owner change still lands next request. */
export const TASK_SHARE_CACHE_MS = 5000;

/** The one guest refusal sentence, shared by the page and the state endpoint. */
const UNAVAILABLE_MESSAGE = "This page isn't available right now. Please try again shortly.";

/** A non-empty query/body string value, else undefined. */
function stringValue(value) {
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The list projection (a share's public shape): never a token, never a hash.
 */
function shareItem(record) {
  return { id: record._id, createdAt: record.createdAt, revokedAt: record.revokedAt || null, expiresAt: record.expiresAt || null };
}

/**
 * LIN-4676: whether a new link on this workspace reads Jira, so it gets a lifetime. Either
 * signal is enough. The declared workspace's own provider (`workspace.provider`, as
 * routes/proxy-tokens-admin.js reads it) means a client's `?source=` can never opt a Jira
 * workspace out. The task's own kind (`source`) names the binding the guest read goes to
 * (`createGuestTaskAccess` forwards it, LIN-3335), so a Jira task on a workspace whose
 * primary is another kind reads Jira too. A `source=jira` sent for a non-Jira task only
 * shortens its own link: the safe direction.
 */
function readsJira(workspace, source) {
  return workspace?.provider === 'jira' || source === 'jira';
}

function ownerRefusalResponse(res, refusal, workspace) {
  console.warn(`Task share refused: ${refusal.code} (urlKey=${workspace.urlKey}) — LIN-3330`);
  return sendOwnerRefusal(res, refusal);
}

/**
 * The 404 body, byte-identical for malformed, unknown, revoked and owner-changed.
 * Built from constants only: never echo the token or the refusal kind (no oracle).
 */
function notFound(res) {
  return res.status(404).send(renderErrorPage('Not Found', 'This page does not exist.'));
}

/** The 503 body, byte-identical for store/owner-check throws and unusable credentials. */
function unavailablePage(res) {
  return res.status(503).send(renderErrorPage('Task unavailable', UNAVAILABLE_MESSAGE));
}

/**
 * @param {Object} deps
 * @param {import('../lib/task-share-store.js').TaskShareStore} deps.taskShareStore
 * @param {{loadTaskPage: Function, loadTaskState: Function}} deps.loader
 * @param {Function} deps.workspaceFromUrl
 * @param {(args: {workspaceId?: string, accountId?: string}) => Promise<{status: string}>} deps.workspaceOwnerCheck
 * @param {(record: Object) => Promise<{provider: Object, callScope: *}|null>} deps.guestAccess
 * @param {Function} [deps.getDeployInfo]
 * @param {Function} [deps.now]
 * @param {(html: string) => {html: string, hits: string[]}} [deps.maskHtml]
 * @param {{read: Function}|null} [deps.timelineFragment] - lib/task-timeline.js `createTimelineFragmentReader`, shared
 *   with the owner route (LIN-4405); without it the guest page's section has no fragment URL and the endpoint 404s
 * @returns {import('express').Router}
 */
export function createTaskShareRoutes({
  taskShareStore,
  loader,
  workspaceFromUrl,
  workspaceOwnerCheck,
  guestAccess,
  getDeployInfo = () => ({}),
  now = () => new Date(),
  maskHtml = maskSecretsInHtml,
  timelineFragment = null,
} = {}) {
  if (!taskShareStore) throw new Error('task-share routes: taskShareStore is required');
  if (!loader) throw new Error('task-share routes: loader is required');
  const router = Router();

  // ── Loader-result cache (model only, single-flight, failures never cached) ──
  const cache = new Map();
  const inflight = new Map();

  function cachedLoadPage(key, run) {
    const hit = cache.get(key);
    if (hit && now().getTime() - hit.at < TASK_SHARE_CACHE_MS) return Promise.resolve(hit.result);
    const pending = inflight.get(key);
    if (pending) return pending;
    const promise = Promise.resolve()
      .then(run)
      .then((result) => {
        // Only a rendered model is cached; notFound/unavailable/throws never are.
        if (result && result.model) cache.set(key, { at: now().getTime(), result });
        return result;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  }

  /**
   * Resolve a token to a servable record. Never throws; the caller maps the
   * `kind` to a status. Rows 1-4 of the request matrix.
   */
  async function resolveScopedRecord(token) {
    if (!isWellFormedTaskShareToken(token)) return { kind: 'malformed' };
    let record;
    try {
      record = await taskShareStore.getByToken(token);
    } catch {
      return { kind: 'unavailable' };
    }
    // LIN-4676: an expired link is a revoked link, byte for byte, on every guest surface.
    if (!record || record.revokedAt || isTaskShareExpired(record, now())) return { kind: 'notfound' };
    // LIN-3655 / LIN-3673: a throw (the seam's, or a throwing `status` getter on
    // the answer) is the 503 page; any other non-owner verdict, an unrecognised
    // answer included, is the 404 page. `threw` tells them apart.
    const { status, threw } = await readOwnerSeamStatus(
      () => workspaceOwnerCheck({ workspaceId: record.workspaceId, accountId: record.ownerAccountId })
    );
    if (threw) return { kind: 'unavailable' };
    if (status !== 'owner') return { kind: 'notfound' };
    return { kind: 'ok', record };
  }

  // ── Render-time masking (LIN-3389) ─────────────────────────────────────────
  // One log line per (token-hash prefix, surface) per window: a masked running
  // task would otherwise log on every poll.
  const MASK_LOG_WINDOW_MS = 60000;
  const maskLogged = new Map();

  function maskFragment(record, surface, html) {
    const result = maskHtml(html);
    if (result.hits.length > 0) {
      const prefix = String(record.tokenHash || '').slice(0, 8);
      const key = `${prefix}:${surface}`;
      const at = now().getTime();
      const last = maskLogged.get(key);
      if (last === undefined || at - last >= MASK_LOG_WINDOW_MS) {
        maskLogged.set(key, at);
        console.warn(`Task share masked: patterns=${result.hits.join(',')} tokenHash=${prefix} surface=${surface}`);
      }
    }
    return result.html;
  }

  // ── Public guest surface ───────────────────────────────────────────────────
  // Headers on EVERY response under /t/ (200, 404 and 503 alike).
  router.use('/t', (req, res, next) => {
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex');
    next();
  });

  router.get('/t/:token', async (req, res) => {
    const { token } = req.params;
    const scoped = await resolveScopedRecord(token);
    if (scoped.kind === 'malformed' || scoped.kind === 'notfound') return notFound(res);
    if (scoped.kind === 'unavailable') return unavailablePage(res);
    const { record } = scoped;

    let access;
    try {
      access = await guestAccess(record);
    } catch {
      access = null;
    }
    // Row 5: no usable owner credential. No stored-only fallback.
    if (!access) return unavailablePage(res);

    let result;
    try {
      const key = `${record.urlKey}\u0000${record.issueIdentifier}\u0000${record.source || ''}`;
      result = await cachedLoadPage(key, () => loader.loadTaskPage({
        urlKey: record.urlKey,
        identifier: record.issueIdentifier,
        access,
      }));
    } catch (error) {
      console.error('Task share page error:', error.message);
      return unavailablePage(res);
    }
    if (result.notFound) return notFound(res);
    if (result.unavailable) return unavailablePage(res);

    // LIN-4405: the guest sees the timeline without dollars. `withoutSpend` copies; the cached result is never changed.
    const model = result.model.timeline === undefined ? result.model : { ...result.model, timeline: withoutSpend(result.model.timeline) };
    let body;
    try {
      body = maskFragment(record, 'page', renderTaskPage(model, {
        viewer: 'guest',
        // LIN-4070 B: the pill is the gathered state, or the display-only provisional one while the held set is incomplete.
        taskState: result.taskState || result.provisional || null,
        urlKey: record.urlKey,
        binding: { source: record.source },
        stateUrl: `/t/${encodeURIComponent(token)}/state`,
        timelineUrl: timelineFragment ? `/t/${encodeURIComponent(token)}/timeline` : '',
        now: now(),
        // LIN-4563: a guest's page sits in the public frame; a signed-in reader's band leads to their own Home.
        pageOptions: { deployInfo: getDeployInfo(), workspaces: [], featureFlags: {}, openRouterSource: null, viewerOfPublic: frameViewer(req.session) },
      }));
    } catch (error) {
      // Fail closed: a masker bug is not a false positive and the body is unvouched.
      console.error('Task share mask error:', error.message);
      return unavailablePage(res);
    }
    return res.send(body);
  });

  router.get('/t/:token/state', async (req, res) => {
    const { token } = req.params;
    const scoped = await resolveScopedRecord(token);
    if (scoped.kind === 'malformed' || scoped.kind === 'notfound') return jsonError(res, 404, 'Not found');
    if (scoped.kind === 'unavailable') return jsonError(res, 503, UNAVAILABLE_MESSAGE);
    const { record } = scoped;

    try {
      // LIN-4070 B2: held facts only. The loader reads the holder and starts nothing, and this router is built with no
      // refresh function, so no fetch and no credential resolve can happen on this route.
      const { model, taskState, incomplete } = await loader.loadTaskState({
        urlKey: record.urlKey,
        identifier: record.issueIdentifier,
        issueId: record.issueId,
      });
      res.set('Cache-Control', 'no-store');
      // Incomplete: no state fields. The guest page keeps the paint it loaded with; the history track still rides.
      if (incomplete) {
        return res.json({ incomplete, trackHtml: maskFragment(record, 'state', renderTaskTrack(model, { now: now() })) });
      }
      // No context fragment rides here (LIN-3975; LIN-4537 retired the brief and recap it once carried).
      const body = {
        // LIN-4071: the gathered state's status, as the private state reply carries it (no subtask line rides here: a guest
        // sees no identifier outside the shared task).
        status: pageStatusOf(taskState),
        live: model.live,
        headerHtml: maskFragment(record, 'state', renderTaskStatus(model, { now: now(), taskState })),
        trackHtml: maskFragment(record, 'state', renderTaskTrack(model, { now: now() })),
      };
      return res.json(body);
    } catch (error) {
      console.error('Task share state error:', error.message);
      return jsonError(res, 503, UNAVAILABLE_MESSAGE);
    }
  });

  // LIN-4405: the timeline fragment for a guest. The same token checks as the page, then the shared single-flight
  // timeline cache (stored facts only: the open sessions from `loadTaskState` and the task's own cost read; no tracker
  // and no GitHub call, so the page's 5-second tracker cache is not used here), then `withoutSpend`, then the mask.
  router.get('/t/:token/timeline', async (req, res) => {
    const { token } = req.params;
    const scoped = await resolveScopedRecord(token);
    if (scoped.kind === 'malformed' || scoped.kind === 'notfound' || !timelineFragment) return jsonError(res, 404, 'Not found');
    if (scoped.kind === 'unavailable') return jsonError(res, 503, UNAVAILABLE_MESSAGE);
    const { record } = scoped;
    try {
      const timeline = await timelineFragment.read({ urlKey: record.urlKey, identifier: record.issueIdentifier, issueId: record.issueId });
      res.set('Cache-Control', 'no-store');
      return res.json({ timelineHtml: maskFragment(record, 'timeline', renderTaskTimeline(withoutSpend(timeline))) });
    } catch (error) {
      console.error('Task share timeline error:', error.message);
      return jsonError(res, 503, UNAVAILABLE_MESSAGE);
    }
  });

  // ── Owner management surface ───────────────────────────────────────────────
  const ownerRefusal = (req) => resolveOwnerMintRefusal({
    ownerCheck: workspaceOwnerCheck,
    workspaceId: req.workspace.id,
    accountId: req.session?.accountId,
    subject: 'a share link',
  });

  router.post('/workspace/:urlKey/api/task/:identifier/share', workspaceFromUrl, async (req, res) => {
    const { workspace } = req;
    const refusal = await ownerRefusal(req);
    if (refusal) return ownerRefusalResponse(res, refusal, workspace);

    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');

    const body = req.body || {};
    const issueId = stringValue(body.issueId);
    // The page's create URL carries `?source=` (harbourHref); accept it either
    // way so the client can post a body or just use the rendered URL.
    const source = stringValue(body.source) || stringValue(req.query.source);
    try {
      const { token, record } = await taskShareStore.create({
        urlKey: workspace.urlKey,
        workspaceId: workspace.id,
        ownerAccountId: req.session.accountId,
        issueIdentifier: identifier,
        issueId: issueId && isValidIssueId(issueId) ? issueId : null,
        source: source || null,
        ttlMs: readsJira(workspace, source) ? TASK_SHARE_JIRA_TTL_MS : null,
      });
      return res.status(201).json({ id: record._id, path: `/t/${token}`, createdAt: record.createdAt, expiresAt: record.expiresAt || null });
    } catch (error) {
      console.error('Task share create error:', error.message);
      return jsonError(res, 500, 'Failed to create share link');
    }
  });

  router.get('/workspace/:urlKey/api/task/:identifier/shares', workspaceFromUrl, async (req, res) => {
    const { workspace } = req;
    const refusal = await ownerRefusal(req);
    if (refusal) return ownerRefusalResponse(res, refusal, workspace);

    const { identifier } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    try {
      const shares = await taskShareStore.listForTask(workspace.urlKey, identifier);
      return res.json({ shares });
    } catch (error) {
      console.error('Task share list error:', error.message);
      return jsonError(res, 500, 'Failed to list share links');
    }
  });

  router.post('/workspace/:urlKey/api/task/:identifier/shares/:id/revoke', workspaceFromUrl, async (req, res) => {
    const { workspace } = req;
    const refusal = await ownerRefusal(req);
    if (refusal) return ownerRefusalResponse(res, refusal, workspace);

    const { identifier, id } = req.params;
    if (!isValidIssueId(identifier)) return jsonError(res, 404, 'Task not found');
    try {
      const record = await taskShareStore.revoke(id, { urlKey: workspace.urlKey, issueIdentifier: identifier });
      if (!record) return jsonError(res, 404, 'Share link not found');
      return res.json({ success: true, share: shareItem(record) });
    } catch (error) {
      console.error('Task share revoke error:', error.message);
      return jsonError(res, 500, 'Failed to revoke share link');
    }
  });

  return router;
}
