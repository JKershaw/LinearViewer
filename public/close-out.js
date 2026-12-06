// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Close-out client (LIN-3340).
 *
 * Drives the merge click on the TASK page, entirely off the close-out box
 * `renderCloseOutBox` renders: the task's tracker UUID (`data-issue-id`), its
 * provider kind (`data-source`), the stop-at fact and the PR ref. It never
 * reads a session reply box — the task page has none, and the run page's copy
 * (public/session.js) is left for LIN-3349 (its redesign; the not-ready 409
 * branch below is mirrored there, LIN-3634).
 *
 * The press reuses the ordinary dispatch path (GET /api/prompt/:issueId/close-out
 * + window.dispatchPrompt) then records the press; the check re-reads the PR and
 * sets Done within R1. Same routes the run page uses, no new route.
 *
 *   - the close-out prompt GET carries `?source=` when the box has one (H1,
 *     plan-review `bc8e6aab`): without it the route resolves the wrong provider
 *     and the press silently finds no issue;
 *   - the check POST carries `{ source }` in its body for the same reason
 *     (G1, plan-review `7b61c8e2`).
 *
 * Exposed as `window.CloseOut` (a plain script, no build step).
 */
(function () {
  'use strict';

  function enc(value) { return encodeURIComponent(value); }

  /**
   * The close-out prompt URL, with `?source=` when the task has a provider kind.
   * The URLSearchParams shape yields nothing when the source is absent, so a
   * source-less task keeps the bare path (byte-identical to the run page).
   *
   * @param {string} urlKey
   * @param {string} issueId - the task's tracker UUID
   * @param {string} [source]
   * @returns {string}
   */
  function promptUrl(urlKey, issueId, source) {
    const base = '/workspace/' + enc(urlKey) + '/api/prompt/' + enc(issueId) + '/close-out';
    if (!source) return base;
    const params = new URLSearchParams();
    params.set('source', source);
    return base + '?' + params.toString();
  }

  /** The check route's URL, keyed by the task identifier. */
  function checkUrl(urlKey, issueIdentifier) {
    return '/workspace/' + enc(urlKey) + '/api/run-evidence/' + enc(issueIdentifier) + '/check';
  }

  /** The check POST body: `source` when the box has one, else `{}`. */
  function checkBody(source) {
    return source ? { source: source } : {};
  }

  /**
   * Everything the client needs, read off the box's own attributes.
   * @param {HTMLElement} box
   * @returns {{urlKey: string, issueId: string, issueIdentifier: string, source: string, stopAt: string, state: string}}
   */
  function boxContext(box) {
    const get = (k) => (box ? (box.getAttribute(k) || '') : '');
    return {
      urlKey: get('data-url-key'),
      issueId: get('data-issue-id'),
      issueIdentifier: get('data-issue-identifier'),
      source: get('data-source'),
      stopAt: get('data-stop-at'),
      state: get('data-state'),
    };
  }

  /**
   * Replace the box's dynamic content with one text line (no markup injection). One `replaceChildren` call clears every
   * child and adds the line; a `firstChild` loop does the same in a browser, but the unit fake DOM does not model
   * `firstChild` (it reads as undefined, so the loop clears nothing there). LIN-4312.
   */
  function paint(box, testId, line) {
    const p = document.createElement('p');
    p.setAttribute('data-testid', testId);
    p.textContent = line;
    box.replaceChildren(p);
  }

  /** Reflect a check result's state on the box. */
  function applyCloseOutState(box, state) {
    if (!box || !state || !state.status) return;
    if (box.getAttribute('data-state') === state.status) return;
    box.setAttribute('data-state', state.status);
    if (state.status === 'ready') return;
    if (state.status === 'merged' || state.status === 'partial') {
      paint(box, 'run-evidence-closeout-neutral', state.message || 'the pull request is already merged');
    } else if (state.status === 'not-ready' || state.status === 'no-pr' || state.status === 'multiple-prs' || state.status === 'closed') {
      paint(box, 'run-evidence-closeout-setup', '○ set up ›');
    } else {
      paint(box, 'run-evidence-closeout-withheld', state.message || 'the pull request could not be read — not checked');
    }
  }

  /**
   * The press. Reads identity off the box only; dispatches the close-out and
   * records the press. On a `done` check result the page reloads so the
   * tracker's Finished header shows.
   */
  function pressCloseOut(box, btn) {
    const ctx = boxContext(box);
    if (!ctx.urlKey || !ctx.issueId || !ctx.issueIdentifier) return;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'closing out…';
    return window.api(promptUrl(ctx.urlKey, ctx.issueId, ctx.source))
      .then(function (result) {
        return window.dispatchPrompt({
          urlKey: ctx.urlKey,
          prompt: result.prompt,
          promptName: result.promptName || 'close-out',
          kind: 'close-out',
          issue: { id: ctx.issueId, identifier: ctx.issueIdentifier, title: result.issueTitle || '', source: ctx.source },
          entryRung: 'run-step'
        });
      })
      .then(function (dispatch) {
        const dispatchId = (dispatch && dispatch.item && dispatch.item.id) || (dispatch && dispatch.id) || null;
        return window.api(
          '/workspace/' + enc(ctx.urlKey) + '/api/run-evidence/' + enc(ctx.issueIdentifier) + '/close-out-press',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              prUrl: box.getAttribute('data-pr-url') || null,
              headSha: box.getAttribute('data-head-sha') || null,
              dispatchId: dispatchId
            })
          }
        );
      })
      .then(function () {
        btn.textContent = 'close-out sent ✓';
      })
      .catch(function (err) {
        btn.disabled = false;
        btn.textContent = original;
        // LIN-3634: the server refused a press whose PR head moved after the review
        // approved it. Repaint the box from the refusal's state so a stale "ready"
        // does not stay up for another 409.
        const body = err && err.body;
        if (body && body.code === 'CLOSE_OUT_NOT_READY' && body.state) applyCloseOutState(box, body.state);
        console.error('Close-out press failed:', err && err.message);
      });
  }

  /**
   * Whether the page is already showing the tracker as Done. Read off the task
   * page root's `data-status` (`[data-testid="task-page"]`). A second safeguard behind `doneNow` (B1'): a
   * missing document or no page root reports false.
   *
   * @param {Document} [doc]
   * @returns {boolean}
   */
  function pageAlreadyDone(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) return false;
    const main = d.querySelector('[data-testid="task-page"]');
    return !!(main && main.getAttribute('data-status') === 'done');
  }

  /**
   * Whether a text field on the page holds unsent text or has focus (LIN-3631).
   * A reload would discard it, so the Done reload below waits for the person.
   * Read-only fields (the share link's copy box) hold nothing to lose, and nor
   * does a field still holding only the words the page drew into it (its
   * `defaultValue`, LIN-4760: the task page's "Replace the request" form is
   * prefilled), since the reload draws them again. A missing document reports false.
   *
   * @param {Document} [doc]
   * @returns {boolean}
   */
  function pageHoldsDraft(doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null);
    if (!d) return false;
    const fields = d.querySelectorAll('textarea, input[type="text"]');
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      if (f.readOnly) continue;
      if ((f.value && f.value !== f.defaultValue) || d.activeElement === f) return true;
    }
    return false;
  }

  /** Say, under the close-out box's line, that the page is behind and reloading would drop the draft. */
  function noteReloadDeferred(box) {
    if (!box) return;
    const p = document.createElement('p');
    p.setAttribute('data-testid', 'run-evidence-closeout-reload-note');
    p.textContent = 'Done — reload to update';
    box.appendChild(p);
  }

  /**
   * The self-merge / state check. Stop-at-PR runs only, and only while the box
   * is `ready`/`merged`/`partial` (the same gate the run page uses).
   *
   * @param {HTMLElement} box
   * @param {Document} [doc] - the page document, for the B1 done-guard
   */
  function runCheck(box, doc) {
    const ctx = boxContext(box);
    if (!ctx.urlKey || !ctx.issueIdentifier) return Promise.resolve(null);
    if (ctx.stopAt !== 'pr') return Promise.resolve(null);
    if (ctx.state !== 'ready' && ctx.state !== 'merged' && ctx.state !== 'partial') return Promise.resolve(null);
    return window.api(checkUrl(ctx.urlKey, ctx.issueIdentifier), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(checkBody(ctx.source)),
    }).then(function (result) {
      applyCloseOutState(box, result && result.state);
      // B1' (review `a1845467`): reload only when THIS check call wrote the
      // tracker's Done (`doneNow`), not merely because `/check` reports
      // `done: true` — that is true on EVERY later call once a merge is
      // recorded, so a reopened task (recorded Done, tracker back In Progress)
      // would loop forever. `pageAlreadyDone` stays as a second safeguard.
      // LIN-3631: a reload throws away text the person has typed and not sent, so
      // while a text field holds text or focus the page says so and waits for them.
      if (result && result.doneNow && !pageAlreadyDone(doc) && typeof window.location !== 'undefined' && window.location.reload) {
        if (pageHoldsDraft(doc)) noteReloadDeferred(box);
        else window.location.reload();
      }
      return result;
    }).catch(function () { return null; });
  }

  const wired = new WeakSet();

  // Debounce tab-return so one return fires one check (the run page's N-a fix).
  let checkTimer = null;
  function scheduleCheck(box, doc) {
    if (checkTimer) return;
    checkTimer = setTimeout(function () {
      checkTimer = null;
      runCheck(box, doc);
    }, 300);
  }

  /**
   * Wire the box the page rendered. The task page calls this once per load;
   * the box is outside the polled mounts, so it survives polls and needs no
   * re-init.
   *
   * @param {Document} [doc]
   * @returns {HTMLElement|null}
   */
  function init(doc) {
    if (!doc) return null;
    const box = doc.querySelector('[data-testid="run-evidence-closeout"]');
    if (!box) return null;
    // Once per box: the task page calls init itself (before it renders any
    // markdown) and this script's own DOMContentLoaded call follows.
    if (wired.has(box)) return box;
    wired.add(box);
    // LIN-3385: the press listens on the button Harbour rendered inside the
    // captured box, never on the document by label. Ticket text formatted onto
    // the page can carry `data-action="closeout-press"` but is not this element.
    const btn = box.querySelector('[data-action="closeout-press"]');
    if (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        pressCloseOut(box, btn);
      });
    }
    runCheck(box, doc);
    window.addEventListener('focus', function () { scheduleCheck(box, doc); });
    doc.addEventListener('visibilitychange', function () { if (!doc.hidden) scheduleCheck(box, doc); });
    return box;
  }

  window.CloseOut = {
    init: init,
    promptUrl: promptUrl,
    checkUrl: checkUrl,
    checkBody: checkBody,
    boxContext: boxContext,
    pressCloseOut: pressCloseOut,
    runCheck: runCheck,
    applyCloseOutState: applyCloseOutState,
    pageAlreadyDone: pageAlreadyDone,
    pageHoldsDraft: pageHoldsDraft,
  };

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('DOMContentLoaded', function () { init(document); });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { promptUrl, checkUrl, checkBody, boxContext, pressCloseOut, runCheck, applyCloseOutState, pageAlreadyDone, pageHoldsDraft };
  }
})();
