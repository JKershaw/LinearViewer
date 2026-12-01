/**
 * Sessions Section — shared client renderer.
 *
 * Renders the "Dispatched Sessions" list (the loops for one issue) inside a
 * container. Lazy-loaded when the Swipe accordion opens; fetches from
 * GET /workspace/:urlKey/api/sessions/:identifier and shows one of:
 *   - loading:  fetch in flight
 *   - empty:    issue has never been dispatched
 *   - list:     one or more sessions, newest-first, with feedback
 *   - error:    fetch failed (retryable)
 *
 * Exposed as a global `SessionsSection` since the Swipe page is a plain script
 * (no module loader / build step).
 */
(function () {
  'use strict';

  const STATE_INDICATORS = {
    queued: { symbol: '○', css: 'state-queued' },
    running: { symbol: '◐', css: 'state-running' },
    waiting: { symbol: '◑', css: 'state-waiting' },
    complete: { symbol: '✓', css: 'state-complete' },
    error: { symbol: '✕', css: 'state-error' }
  };

  const STAGE_LABELS = {
    research: 'research',
    plan: 'plan',
    breakdown: 'breakdown',
    implementation: 'impl',
    review: 'review',
    blocked: 'blocked',
    bug: 'bug'
  };

  // Canonical client escaper lives in common.js (window.escapeHtml, LIN-422),
  // guaranteed loaded before this file wherever it runs (swipe + main tree).
  const esc = window.escapeHtml;

  function stageLabel(stage) {
    return STAGE_LABELS[stage] || stage || '—';
  }

  // LIN-4622 (finding-342e6d4b): a row's glyph says the step-state rule's state for its run, the `state` the route sends
  // beside the word (routes/workspace-api-run-evidence.js, the session states of lib/run-view.js), never the agent's own
  // per-row report (`agentState`), so a finished run never shows the running glyph beside a finished word. Every way of
  // stopping takes the dim tone, as the run page gives a stopped row (lib/render-run-steps.js `PILL_OF_STATE`).
  const INDICATOR_OF_STATE = {
    queued: 'queued',
    running: 'running',
    waiting: 'waiting',
    done: 'complete',
    failed: 'error',
    stopped: 'queued',
    aborted: 'queued',
    cancelled: 'queued',
    expired: 'queued',
    closed: 'queued'
  };

  function indicatorKeyOf(state) {
    return INDICATOR_OF_STATE[state] || 'queued';
  }

  function stateIndicator(state) {
    return STATE_INDICATORS[indicatorKeyOf(state)];
  }

  // Home shows a ruling as the question card in the opened task, so the fold keeps only what a person wrote: a
  // decision's machine lines and its JSON are left out, and a [blocked] tag is dropped from the line it marks.
  // A child agent's line keeps the `agent` it names (LIN-4560), so renderFeedback groups it under that agent.
  function humanFeedback(feedback) {
    return (feedback || []).reduce((kept, f) => {
      const message = String((f && f.message) || '').replace(/^\[(blocked|decision)\]\s*/, '').trim();
      if (!message || message.startsWith('{')) return kept;
      if (/^\[decision\]/.test(f && f.message ? f.message : '')) return kept;
      kept.push({ message, timestamp: f.timestamp, ...(f.agent ? { agent: String(f.agent) } : {}) });
      return kept;
    }, []);
  }

  // Canonical relative-time helper lives in common.js (window.relativeTime,
  // LIN-421); converges onto the shared "Behavior B" formatter.
  const relativeTime = window.relativeTime;

  function sessionsUrl(urlKey, identifier) {
    return `/workspace/${encodeURIComponent(urlKey)}/api/sessions/${encodeURIComponent(identifier)}`;
  }

  // on401:false — sessions errors (incl. 401) throw with .status/.body so the
  // inline renderer shows them, rather than redirecting to /logout.
  async function fetchSessions(urlKey, identifier) {
    return window.api(sessionsUrl(urlKey, identifier), { on401: false });
  }

  function feedbackLine(f) {
    const time = relativeTime(f.timestamp);
    const timeHtml = time ? ` <span class="session-feedback-time">· ${esc(time)}</span>` : '';
    return `<div class="session-feedback-entry">${esc(f.message || '')}${timeHtml}</div>`;
  }

  // LIN-4560 (finding-6ea68b77): a child agent's words (an entry naming its `agent`, the sessions read's sparse field)
  // are not the run's lines. Each child is one collapsed group, placed where its first line falls, its summary naming
  // the child and counting its lines, the same grouping the run page and Dispatch history draw (lib/transcript.js). The
  // run's own lines are drawn as before.
  function renderFeedback(feedback) {
    if (!feedback || feedback.length === 0) return '';
    const parts = [];
    const groups = new Map();
    for (const f of feedback) {
      if (!f.agent) { parts.push(f); continue; }
      if (!groups.has(f.agent)) {
        const group = { agent: f.agent, lines: [] };
        groups.set(f.agent, group);
        parts.push(group);
      }
      groups.get(f.agent).lines.push(f);
    }
    const entries = parts.map((part) => {
      if (!part.lines) return feedbackLine(part);
      const n = part.lines.length;
      return `<details class="session-feedback-agent" data-testid="sessions-agent-group" data-agent="${esc(part.agent)}">`
        + `<summary class="session-feedback-agent-summary">child agent ${esc(part.agent)} · ${n} ${n === 1 ? 'line' : 'lines'}</summary>`
        + part.lines.map(feedbackLine).join('')
        + '</details>';
    }).join('');
    return `<div class="session-feedback">${entries}</div>`;
  }

  function renderHomeSession(s, opts) {
    const si = stateIndicator(s.state);
    // LIN-4103 beat 3: the row paints the server's label and word (the box's own words; the server decides the parked and
    // unanswered exceptions), so the list and the box name a run the same way. The client decides no word.
    const stateWord = s.word || '';
    const time = relativeTime(s.dispatchedAt);
    const stage = s.label || (opts.stageWords && opts.stageWords[s.stage]) || stageLabel(s.stage);
    const summaryHtml = s.agentSummary
      ? `<div class="session-summary">${esc(s.agentSummary)}</div>`
      : '';
    // LIN-4024: the run's own page, the one link a session row has (the same href the Live Console's lane uses).
    const runHref = window.runPageHref(opts.urlKey, s.sessionId);
    const runLink = runHref
      ? `<a class="session-run-link" data-testid="sessions-run-link" href="${esc(runHref)}">run ↗</a>`
      : '';
    return `
      <div class="session-entry" data-agent-state="${esc(indicatorKeyOf(s.state))}">
        <div class="session-header">
          <span class="session-state ${si.css}">${si.symbol}</span>
          <span class="session-stage">${esc(stage)}</span>
          <span class="session-state-word">${esc(stateWord)}</span>
          <span class="session-time">${esc(time)}</span>
          ${runLink}
        </div>
        ${summaryHtml}
        ${renderFeedback(humanFeedback(s.feedback))}
      </div>`;
  }

  function renderSession(s) {
    const si = stateIndicator(s.state);
    const time = relativeTime(s.dispatchedAt);
    const summaryHtml = s.agentSummary
      ? `<div class="session-summary">${esc(s.agentSummary)}</div>`
      : '';
    return `
      <div class="session-entry" data-agent-state="${esc(indicatorKeyOf(s.state))}">
        <div class="session-header">
          <span class="session-state ${si.css}">${si.symbol}</span>
          <span class="session-stage badge">${esc(stageLabel(s.stage))}</span>
          <span class="session-prompt-name">${esc(s.promptName || '')}</span>
          ${s.iteration ? `<span class="session-iteration">#${esc(s.iteration)}</span>` : ''}
          <span class="session-time">${esc(time)}</span>
        </div>
        ${summaryHtml}
        ${renderFeedback(s.feedback)}
      </div>`;
  }

  function header(count, opts) {
    const refresh = `<button type="button" class="sessions-refresh" data-sessions-refresh>↻ refresh</button>`;
    // Home's fold: the count and refresh only; the opened task names its own task page.
    if (opts.home) {
      return `
      <div class="sessions-header">
        <span class="sessions-count-meta">${count} ${count === 1 ? 'session' : 'sessions'}</span>
        ${refresh}
      </div>`;
    }
    // LIN-3331: the one link through to this issue's task page, built by the
    // shared client helper so the path/`?source=` matches every other surface.
    const taskHref = window.taskPageHref({
      urlKey: opts.urlKey,
      identifier: opts.identifier,
      source: opts.source
    });
    const taskLink = taskHref
      ? `<a class="sessions-task-page task-page-link" data-testid="sessions-task-page-link" href="${esc(taskHref)}">task page ↗</a>`
      : '';
    return `
      <div class="sessions-header">
        <span class="sessions-status-label">dispatched sessions</span>
        <span class="sessions-count-meta">${count}</span>
        ${taskLink}
        ${refresh}
      </div>`;
  }

  function renderList(sessions, opts) {
    if (!sessions || sessions.length === 0) {
      return `
        ${header(0, opts)}
        <div class="sessions-empty">No sessions yet. Dispatch a prompt to start one.</div>`;
    }
    const rows = opts.home ? sessions.map(s => renderHomeSession(s, opts)) : sessions.map(renderSession);
    return `${header(sessions.length, opts)}${rows.join('')}`;
  }

  function renderLoading(opts) {
    return `
      ${header('…', opts)}
      <div class="sessions-empty sessions-loading">Loading sessions…</div>`;
  }

  function renderError(message, opts) {
    const label = opts && opts.home ? 'Sessions · could not load' : 'dispatched sessions · error';
    return `
      <div class="sessions-header">
        <span class="sessions-status-label">${label}</span>
        <button type="button" class="sessions-refresh" data-sessions-refresh>↻ retry</button>
      </div>
      <div class="sessions-empty sessions-error">${esc(message || 'Could not load sessions.')}</div>`;
  }

  function applyState(container, html, state) {
    container.innerHTML = html;
    container.setAttribute('data-state', state);
  }

  function wireRefresh(container, opts) {
    const btn = container.querySelector('[data-sessions-refresh]');
    if (!btn) return;
    btn.addEventListener('click', () => load(container, opts));
  }

  async function load(container, opts) {
    applyState(container, renderLoading(opts), 'loading');
    try {
      const data = await fetchSessions(opts.urlKey, opts.identifier);
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      applyState(container, renderList(sessions, { ...opts, taskParked: !!data.taskParked }), sessions.length ? 'list' : 'empty');
      // Self-heal the accordion header count from the authoritative fetch.
      if (typeof opts.onCount === 'function') opts.onCount(sessions.length);
    } catch (err) {
      applyState(container, renderError(err && err.message, opts), 'error');
    }
    wireRefresh(container, opts);
  }

  /**
   * Initialise a sessions section inside the given container.
   *
   * @param {HTMLElement} container
   * @param {Object} opts
   * @param {string} opts.urlKey      - Workspace url key.
   * @param {string} opts.identifier  - Linear issue identifier (LIN-123) or id.
   * @param {Function} [opts.onCount] - Called with the fetched session count.
   * @param {boolean} [opts.home] - LIN-4024: Home's fold (sessions read as stage, state and time; no machine lines).
   * @param {Object} [opts.stageWords] - LIN-4024: the stage words Home names each step by ("Build", not "impl").
   */
  function init(container, opts) {
    if (!container || !opts || !opts.urlKey || !opts.identifier) return;
    container.classList.add('sessions-section');
    load(container, opts);
  }

  window.SessionsSection = { init };
})();
