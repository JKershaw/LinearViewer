/**
 * Task page renderer (LIN-3329, Subtask B of LIN-3324).
 *
 * Formats the model `lib/task-page-loader.js` builds; it derives nothing. The
 * page reads top to bottom (LIN-3324's approved mockup, polished in LIN-3356 after
 * John's phone review of a real run):
 *
 *   1. the answer — a status pill (running / needs you / done) and one sentence
 *      (LIN-4537 retired the brief's `## Current` paragraph under it; the title and
 *      id are the frame's h1 and the line under it, LIN-4563). The page's root
 *      (`[data-testid="task-page"]`) also carries `data-merge-ready` and, only when ready, the
 *      ready header's HTML as `data-ready-header` (both from `model.readyHeader`,
 *      LIN-3448), which the client paints when a poll finds nothing running;
 *   1b. subtasks (LIN-4616) — under the run area, a parent's subtasks in plain view
 *      with a done-of-total line (`renderTaskSubtasks`, shared with Home's opened task);
 *   2. stages — one bar row per stage (`model.stages`): filled when done,
 *      ticking while running, each with when
 *      it started and how long it took. A stage opens to its attempts; the
 *      orchestrator's check-ins are folded into it, closed. The one progress
 *      picture on the page (no second summary strip);
 *   2b. "Steps on one clock" (LIN-4405): every attempt that ran the task on
 *      one clock, from `model.timeline` (lib/render-task-timeline.js). Stages'
 *      markup is unchanged; this section sits under it, and is drawn only when
 *      the model carries a timeline. Its fragment URL (`timelineUrl`) is the
 *      endpoint the page script re-reads while an attempt runs;
 *   3. the pull request — a justification in plain words, the owner's one
 *      primary merge button under it (LIN-3340's close-out box), and the raw
 *      evidence and ledger in a closed disclosure;
 *   4. description and comments, from the one tracker read, closed disclosures;
 *   5. task details, closed to start with;
 *   6. the share slot (LIN-3330 fills it).
 *
 * The running or blocked stage starts open; the rest start closed. The task's
 * evidence is NOT hosted in a stage (LIN-3340): it lives in the pull request
 * section, outside every repainted mount, so the poll can neither lose it nor
 * move it.
 *
 * Viewer isolation (for LIN-3330's guest page). `viewer` is read in one place:
 * `renderOwnerControls(model, …)` holds every owner-only fragment (the owner
 * marker, the close-out box, the share slot). Nothing else is viewer-aware, so
 * the owner and guest HTML differ only by what this one function returns. Links
 * back into Harbour stay for every viewer (John's check-in), so `harbourHref`
 * takes no viewer.
 * No viewer flag goes into the run renderer (LIN-3325 history signal).
 *
 * The state endpoint repaints with `renderTaskStatus` and `renderTaskTrack` —
 * the same functions the page uses, so a poll can never draw a row the page
 * wouldn't.
 *
 * The frame (LIN-4563, LIN-4342 piece 2): the page sits in `renderFrame` (lib/components/frame.js), which owns the
 * skip link, the rail, the one h1 (the task's title: a task page's name is its title), the "← Home" or "← Backlog" way
 * back (`pageOptions.from`, where the person came from) and the footer. A guest (LIN-3330) has no rail: its page sits in
 * `renderPublicFrame`. The page's body, the sections from the answer to the share slot, is the same for both, and the
 * golden (tests/unit/render-task-page-golden.test.js) pins it unchanged by the move.
 *
 * Escaping: the frame escapes the page's name; the identifier line under it is escaped here at the call site (the
 * LIN-1567 sink, one page over).
 */

import { escapeHtml } from './utils/html.js';
import { taskPageHref, runPageHref } from './task-page-href.js';
import { READ_HORIZON_DAYS } from './read-horizon.js';
import { getStateDisplay } from './providers/state-map.js';
import { renderFrame, renderPublicFrame } from './components/frame.js';
import { renderSection } from './components/section.js';
import { renderDisclosure } from './components/disclosure.js';
import { fmtDuration } from './time-words.js';
import { timeHtml } from './components/time.js';
import { renderEvidence, renderCloseOutBox } from './render-run-evidence.js';
import { CLOSE_OUT_REASON } from './run-closeout-state.js';
import { findingsCopy, findingsHold, findingsNotRead } from './close-out-findings.js';
import { renderQuestionCards } from './question-card.js';
import { renderQuestionRecordCards } from './question-record-card.js';
import { canReplyTo, STAGE_STATE_WORD } from './run-view.js';
import { fmtWhen, stageLabel, attemptStartedAt } from './task-page-loader.js';
import { renderRunnerLink } from './components/runner-link.js';
import { renderTaskChatFold } from './render-task-chat.js';
import { isUnendedState, pageStatusOf, STATE_WORDS, subtaskProgress } from './task-state.js';
import { renderTaskTimelineSection } from './render-task-timeline.js';
import { renderTaskRecordsSection } from './render-task-records.js';

// stage-track.css (LIN-3968) is the stage piece's one home; Home links it too. run-control.css (LIN-3975) is the
// PromptSection run control's sheet, shared with Home and Swipe.
const STYLESHEETS = ['/style.css', '/common-actions.css', '/session.css', '/stage-track.css', '/run-control.css', '/chat.css', '/task-chat.css', '/task-page.css'];
// One script list for both viewers. The viewer is read in exactly one place
// (`renderOwnerControls`); owner-only behaviour starts from an owner-only DOM
// hook (`task-page-owner-marker`, the close-out box, the run control's root), so the guest loads the
// same scripts and they no-op. This keeps the owner/guest `<head>` byte-identical.
// prompt-section.js and decision-panel.js (LIN-3975) are the run control's client; a guest page never mounts it.
const SCRIPTS = ['/purify.min.js', '/marked.min.js', '/common.js', '/chat.js', '/task-chat.js', '/close-out.js', '/question-cards.js', { module: '/question-records.js' }, '/decision-panel.js', { module: '/task-page.js' }];

// LIN-3975: 'member' is a signed-in workspace member who is not the owner: read-only, like a guest, but signed in.
const VIEWERS = new Set(['owner', 'member', 'guest']);

/** The pill of a page with no decided state yet (a state read that has not landed): idle, in the queued tone. */
const IDLE_PILL = { state: 'queued', label: 'idle' };

/**
 * The ready header's state (LIN-3448, LIN-4071). Ready means the person must merge, so it reads as a wait on the person:
 * the needs-you pill, the status the ready header's HTML carries (`data-status="waiting"`) and the client keys on.
 */
const READY_TASK_STATE = Object.freeze({ state: 'needs-you' });

/** LIN-4070 B: the task page's pill for each decided task state (`taskStateOf`), in the status tones the page already has. */
// LIN-4552 (LIN-4159): the words are lib/task-state.js STATE_WORDS, the table Home's rows and opened task read too.
const TASK_PAGE_PILL_FOR_STATE = {
  'needs-you': { state: 'needs-you', label: STATE_WORDS['needs-you'] },
  parked: { state: 'queued', label: STATE_WORDS.parked },
  failed: { state: 'error', label: STATE_WORDS.failed },
  running: { state: 'running', label: STATE_WORDS.running },
  queued: { state: 'queued', label: STATE_WORDS.queued },
  done: { state: 'done', label: STATE_WORDS.done },
  backlog: { state: 'queued', label: STATE_WORDS.backlog },
  next: { state: 'queued', label: 'idle' },
  todo: { state: 'queued', label: 'idle' },
};

/** LIN-4016: the pill a decided task state reads on Home's opened task (its row's words, the status tones; LIN-4552: STATE_WORDS). */
const PILL_FOR_TASK_STATE = {
  'needs-you': { word: STATE_WORDS['needs-you'], tone: 'needs-you', decided: true },
  parked: { word: STATE_WORDS.parked, tone: 'queued', decided: true },
  failed: { word: STATE_WORDS.failed, tone: 'error', decided: true },
  // LIN-4070 D2: a finished task reads done on every reader, the task page's words too. Without this entry a Done task
  // whose last stage failed fell through to the raw status and read "failed" beside a "done" row and page.
  done: { word: STATE_WORDS.done, tone: 'done', decided: true },
  // LIN-4071: the tracker's own word for a backlog task, which the row record carried before the browser patches went.
  backlog: { word: STATE_WORDS.backlog, tone: 'backlog', decided: true },
};

function assertViewer(viewer) {
  if (!VIEWERS.has(viewer)) throw new Error(`render-task-page: unknown viewer ${JSON.stringify(viewer)}`);
}

/**
 * Every link back into Harbour goes through here, the same for every viewer.
 * `query` carries the issue's provider-kind provenance (`?source=`, as the Edit
 * and Chat links do); empty values are dropped so a source-less task gets a bare
 * path.
 *
 * @param {string} path - already-encoded Harbour path
 * @param {Object<string,string|null|undefined>} [query]
 * @returns {string} href (unescaped; escape at the attribute)
 */
export function harbourHref(path, query = {}) {
  const params = Object.entries(query || {}).filter(([, v]) => v != null && v !== '');
  if (!params.length) return path;
  return `${path}?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')}`;
}

/** A Harbour link to another task's page, keeping this page's provider-kind source. */
function taskLink(ctx, ref, testid) {
  const href = taskPageHref({
    urlKey: ctx.urlKey,
    identifier: ref.identifier,
    source: ctx.binding?.source,
  });
  return `<a class="task-ref-ident" data-testid="${testid}" href="${escapeHtml(href)}">${escapeHtml(ref.identifier)}</a>`;
}

/** An external link (tracker, PR, evidence), opened in a new tab; http(s) only. */
function externalLink(url, text, testid) {
  if (!/^https?:\/\//i.test(String(url || ''))) return `<span data-testid="${testid}">${escapeHtml(text)}</span>`;
  return `<a class="task-ext" data-testid="${testid}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
}

// ─── 1. The answer ───────────────────────────────────────────────────────────

/**
 * The exact time a state sentence names (LIN-3991): local time with the zone once the page script runs
 * (`data-local-time="zoned"`); the UTC text is only the no-JS fallback. '' when there is none.
 * LIN-4009: it sits inside the sentence's own paragraph, after a middle dot, so the sentence and its time
 * read as one line. The dot is decoration, so it is hidden from assistive tech.
 */
function sentenceTime(at, now) {
  const text = at ? fmtWhen(at, now) : null;
  if (!text) return '';
  return `<span class="task-sentence-sep" aria-hidden="true"> · </span><time class="task-sentence-at" data-testid="task-page-sentence-at" datetime="${escapeHtml(at)}" data-local-time="zoned">${escapeHtml(text)}</time>`;
}

/**
 * The status pill and its one sentence (LIN-3356). Viewer-blind; the state
 * endpoint repaints exactly this fragment.
 *
 * @param {Object} model
 * @returns {string}
 */
export function renderTaskStatus(model, { now = new Date(), taskState = null } = {}) {
  // LIN-4070 B / LIN-4071: the pill and the page status are the gather's (`taskState`), the one Home's row shows; no state
  // read yet paints idle. LIN-4038: a parked wait reads parked in the queued tone, and its page status stays `waiting`,
  // which the client and Go key on (`pageStatusOf`).
  const pill = taskState ? TASK_PAGE_PILL_FOR_STATE[taskState.state] || IDLE_PILL : IDLE_PILL;
  return `<div class="task-status" data-testid="task-page-status" data-status="${escapeHtml(pageStatusOf(taskState))}">
      <span class="status-pill status-pill--${pill.state} task-status-pill" data-testid="task-page-status-pill"><span class="status-pill__dot" aria-hidden="true"></span>${escapeHtml(pill.label)}</span>
      <p class="task-sentence" data-testid="task-page-sentence">${escapeHtml(model.sentence)}${sentenceTime(model.sentenceAt, now)}</p>
    </div>`;
}

/**
 * LIN-4010: Home's one-line state for the opened task. The pill and its sentence, with no "Harbour:" label, so the
 * state is said once and the run box below carries the step. A waiting task says what it waits for: "needs you" for
 * an open ruling, "parked" for a park. The task page and Swipe keep `renderTaskStatus`, which says the same "parked" word (LIN-4038).
 *
 * A running task has no line here: the running box says "Running now" once, with Stop beside it (LIN-4010 review).
 * LIN-4106: an idle task says the task page's own sentence ("Last run: … · all N runs"); no separate Last clause.
 * An idle task with no attempts has no line either (LIN-4024, items 9 and 20): "idle · No runs yet." led the box
 * and said nothing the run box's "the next step for this task" does not, and on a parent with work under it, it read
 * as if nothing was happening.
 *
 * @param {Object} model
 * @param {{now?: Date}} [opts]
 * @returns {string}
 */
export function renderHomeStatus(model, { now = new Date(), taskState = null } = {}) {
  // LIN-4016 / LIN-4071: the pill is the task's decided state (`taskStateOf`, the one its row shows). Running and queued are
  // the Go slot's line, so they say nothing here. A parent whose subtask names the attention and which is otherwise idle says
  // nothing here: the subtask line says it once (`attention`, LIN-4024). No state read yet says nothing.
  if (!taskState) return '';
  const state = taskState.state;
  if (state === 'running' || state === 'queued') return '';
  // The parent's own idle line: no wait of its own, no finish and no failed stage of its own (the same test the box used).
  const ownIdle = !model.waitingFor && !model.finished && !(model.nextStep && model.nextStep.failed);
  if (taskState.attention && ownIdle) return '';
  const hasAttempts = Array.isArray(model.attempts) && model.attempts.length > 0;
  let pill = PILL_FOR_TASK_STATE[state] || null;
  // A task the tracker and the attempts leave open reads idle, with the pill "idle" when it has attempts.
  if (!pill) {
    if (!hasAttempts) return '';
    pill = { word: IDLE_PILL.label, tone: IDLE_PILL.state };
  }
  // LIN-4106: Home's line is the task page's line: the same pill and the same sentence, the server's own words ("Last run:
  // … · all N runs" for an idle task, "Finished …" for a finished one). Home says nothing else about the last run.
  // A backlog task with no attempts keeps its pill and no sentence (LIN-4024, items 9 and 20): "backlog · No runs yet."
  // said nothing the pill does not. (The task page keeps the sentence; this is Home's line only.)
  const bare = state === 'backlog' && !hasAttempts;
  const sentence = bare ? '' : `${escapeHtml(model.sentence)}${sentenceTime(model.sentenceAt, now)}`;
  return `<div class="task-status task-status--home" data-testid="home-task-status" data-status="${escapeHtml(pageStatusOf(taskState))}">`
    + `<span class="status-pill status-pill--${pill.tone} task-status-pill" data-testid="home-task-status-pill"><span class="status-pill__dot" aria-hidden="true"></span>${escapeHtml(pill.word)}</span>`
    + ` <span class="task-sentence" data-testid="home-task-sentence">${sentence}</span>`
    + `</div>`;
}

/**
 * "What comes next" for a viewer with no run control (a member, a guest, or a finished task), in plain words
 * (LIN-3975). Viewer-blind and page-load only, so it sits in the slot the owner's run control takes.
 *
 * @param {Object} model
 * @param {{taskState?: object|null, questionShown?: boolean}} [opts] - `questionShown`: the page draws the question above (LIN-4554)
 * @returns {string}
 */
export function renderNextLine(model, { taskState = null, questionShown = true } = {}) {
  // LIN-4071: the wait is the gather's (`taskState`); `model.finished` is the tracker's own word, read once by the loader.
  const state = taskState ? taskState.state : null;
  let text;
  // LIN-4048: a held run reads as running even on a finished task (its tracker word says done while the run goes on).
  if (state === 'running' || state === 'queued') text = 'A step is running, so nothing else is offered yet.';
  else if (model.finished) text = 'Nothing comes next: this task is finished.';
  // LIN-4038: a parked wait has no card above to point at, so it reads as Home does.
  else if (state === 'parked') text = 'Nothing comes next while it is parked.';
  // LIN-4554: "above" only when the page draws the question above (the owner's card); a member or a reader has no card there.
  else if (state === 'needs-you' && model.waitingFor === 'ruling') text = questionShown ? 'Nothing comes next until the question above is answered.' : 'Nothing comes next until its question is answered.';
  else if (model.nextStep && model.nextStep.failed) text = `${model.nextStep.label} failed, so it comes next, to run again.`;
  else if (model.nextStep && model.nextStep.why === 'again') text = `${model.nextStep.label} was cancelled, so it comes next again.`;
  // LIN-4103 beat 2: no guessed step. A task nothing has run on says so; one that ran says nothing is queued.
  else if (!model.stages || !model.stages.length) text = 'Nothing has run on this task yet.';
  else text = 'Nothing is queued to run on this task.';
  return `<p class="task-next" data-testid="task-page-next">${escapeHtml(text)}</p>`;
}

// ─── 2. Stages ───────────────────────────────────────────────────────────────


/** The word a stage's state is spoken as (never colour alone). */

/** Bar tone per stage state: the run-status vocabulary the page already uses. */
function stageTone(state) {
  if (state === 'done') return 'done';
  if (state === 'running') return 'running';
  if (state === 'queued') return 'queued';
  if (state === 'waiting') return 'waiting';
  // LIN-3364: closed at the source is not a failure; it must not fall through to error red. LIN-4622: nor is a step the
  // run rule shows stopped because its run ended around it (`stopped`, lib/task-page-loader.js `attemptStateOf`).
  if (state === 'closed' || state === 'stopped') return 'neutral';
  return 'error';
}

/** "started 2h 5m ago" / "took 1h 40m" / "running 4m": the stage's time line. */
function stageTime(stage, now) {
  const started = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
  const ago = Number.isFinite(started) ? fmtDuration(now.getTime() - started) : null;
  const parts = [];
  if (ago) {
    parts.push(`<span class="task-stage-ago" data-testid="task-page-stage-ago" data-started-at="${escapeHtml(stage.startedAt)}" title="${escapeHtml(fmtWhen(stage.startedAt, now) || '')}">started ${escapeHtml(ago)} ago</span>`);
  }
  const live = stage.state === 'running';
  if (live && Number.isFinite(started)) {
    parts.push(`<span class="task-stage-took" data-testid="task-page-stage-took" data-running-since="${escapeHtml(stage.startedAt)}">running ${escapeHtml(fmtDuration(now.getTime() - started) || '')}</span>`);
  } else if (stage.durationMs != null) {
    parts.push(`<span class="task-stage-took" data-testid="task-page-stage-took">took ${escapeHtml(fmtDuration(stage.durationMs) || '')}</span>`);
  }
  return parts.join(' · ');
}

/**
 * An attempt's link to its run (LIN-3975). A run it can resolve links to its run page; an attempt the run page
 * cannot open says why in plain words (older than the read window, or no attempt at all), rather than linking to a
 * page that cannot open it. Nothing for a viewer with no run page (a guest).
 */
function attemptRunLink(attempt, ctx) {
  if (!ctx.runLinks) return '';
  if (attempt.runId) {
    return ` <a class="task-stage-run" data-testid="task-page-attempt-run" href="${escapeHtml(runPageHref(ctx.urlKey, attempt.runId))}">open run ›</a>`;
  }
  const why = attempt.agedOut ? `older than ${READ_HORIZON_DAYS} days: no run page` : 'no run page for this attempt';
  return ` <span class="task-stage-run sess-muted" data-testid="task-page-attempt-unlinked">${why}</span>`;
}

/** One attempt line inside an opened stage. */
function renderStageAttempt(attempt, index, now, ctx = {}) {
  const line = [`attempt ${index + 1}`, STAGE_STATE_WORD[attempt.state] || attempt.state];
  const when = !isUnendedState(attempt.state)
    ? timeHtml(attempt.endedAt, { now })
    : '';
  const message = attempt.message
    ? `<p class="task-stage-message" data-testid="task-page-session-message">${escapeHtml(attempt.message)}</p>`
    : '<p class="task-stage-message sess-muted" data-testid="task-page-session-message">no message recorded</p>';
  const links = attempt.links.length
    ? `<ul class="task-stage-links" data-testid="task-page-session-links">${attempt.links.map(l => `<li>${externalLink(l.url, l.label || l.url, 'task-page-session-link')}</li>`).join('')}</ul>`
    : '';
  return `<li class="task-stage-session" data-testid="task-page-session" data-state="${escapeHtml(attempt.state)}" data-loop-id="${escapeHtml(String(attempt.loopId || ''))}">
          <div class="task-stage-session-line" data-testid="task-page-session-line">${escapeHtml(line.join(' · '))}${when ? ` · ${when}` : ''}${attemptRunLink(attempt, ctx)}</div>${message}${links}
        </li>`;
}

/** The folded check-ins: a closed disclosure, one quiet line each. */
function renderCheckIns(checkIns, now) {
  if (!checkIns.length) return '';
  const rows = checkIns.map((c) => {
    const when = timeHtml(attemptStartedAt(c), { now });
    return `<li class="task-checkin" data-testid="task-page-checkin" data-kind="${escapeHtml(c.kind || '')}">${escapeHtml(c.label)}${when ? ` · ${when}` : ''}${c.message ? `<span class="task-checkin-message">${escapeHtml(c.message.split('\n')[0])}</span>` : ''}</li>`;
  }).join('');
  return `<details class="task-checkins" data-testid="task-page-checkins"><summary>${checkIns.length} check-in${checkIns.length === 1 ? '' : 's'}</summary><ul class="task-checkin-list">${rows}</ul></details>`;
}

function renderStage(stage, now, ctx = {}) {
  const tone = stageTone(stage.state);
  const attemptsHtml = stage.attemptCount > 1 ? ` <span class="task-stage-attempts" data-testid="task-page-stage-attempts">${stage.attemptCount} attempts</span>` : '';
  const classes = ['task-stage', 'task-step'];
  if (stage.open) classes.push('sess-run--expanded');
  const body = stage.attempts.map((s, i) => renderStageAttempt(s, i, now, ctx)).join('');
  return `<li class="${classes.join(' ')}" data-testid="task-page-stage" data-state="${escapeHtml(stage.state)}" data-tone="${tone}" data-kind="${escapeHtml(stage.kind || '')}" data-loop-id="${escapeHtml(String(stage.id || ''))}">
        <button type="button" class="task-stage-head" data-testid="task-page-stage-head" aria-expanded="${stage.open ? 'true' : 'false'}">
          <span class="task-stage-top"><span class="task-stage-name" data-testid="task-page-stage-name">${escapeHtml(stage.label)}</span>${attemptsHtml} <span class="task-stage-state" data-testid="task-page-stage-state">${escapeHtml(STAGE_STATE_WORD[stage.state] || stage.state)}</span></span>
          <span class="task-stage-bar" aria-hidden="true"><span class="task-stage-fill"></span></span>
          <span class="task-stage-time" data-testid="task-page-stage-time">${stageTime(stage, now)}</span>
        </button>
        <div class="task-stage-body" data-testid="task-page-stage-body">
          <ol class="task-stage-sessions">${body}</ol>
          ${renderCheckIns(stage.checkIns, now)}
        </div>
      </li>`;
}


/**
 * The stages (replaces LIN-3329's session-by-session progress feed; same name so
 * both state endpoints keep repainting through it). Viewer-blind.
 *
 * @param {Object} model
 * @param {Object} [opts]
 * @param {Date} [opts.now]
 * @returns {string}
 */
export function renderTaskTrack(model, { now = new Date(), urlKey = '', runLinks = false } = {}) {
  const stages = Array.isArray(model.stages) ? model.stages : [];
  const empty = !stages.length
    ? '<p class="sess-muted task-track-empty" data-testid="task-page-track-empty">○ no runs yet</p>'
    : '';
  // `runLinks`: the viewer has a run page to open (LIN-3975). A guest's page does not.
  const ctx = { urlKey, runLinks };
  // LIN-4103 beat 2: the track draws the stages that ran (done, failed, running, waiting); no usual stage is ahead.
  const rows = stages.map(st => renderStage(st, now, ctx)).join('');
  return `${empty}${rows ? `<ol class="task-stages-list" data-testid="task-page-track">${rows}</ol>` : ''}`;
}

/** The chip's state word: the stage's own word (LIN-4103 beat 2: no "usual" or "next" chip). */
function stripWord(stage) {
  return STAGE_STATE_WORD[stage.state] || stage.state;
}

/**
 * The chip's state, as HTML. A running chip shows only the elapsed minutes: the running box says "Running now" once
 * (LIN-4010 review), and the word stays for screen readers in a visually hidden span.
 */
function stripStateHtml(stage, now) {
  if (stage.state !== 'running') return escapeHtml(stripWord(stage));
  const started = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
  const elapsed = Number.isFinite(started) ? fmtDuration(now.getTime() - started) : null;
  return `${elapsed ? escapeHtml(elapsed) : ''}<span class="task-strip-srword"> running</span>`;
}

/**
 * The stage strip (LIN-3968): every stage on one row, one chip each, for Home's opened task.
 * The rule: the stages this task reached, in the order it first reached them (LIN-4103 beat 2: no usual stage is drawn
 * ahead of them). A stage that reached more than once shows its latest attempt. The offered step, a failed one, is
 * marked `data-offered`. Viewer-blind.
 *
 * @param {Object} model
 * @param {Object} [opts]
 * @param {Date} [opts.now]
 * @returns {string}
 */
export function renderStageStrip(model, { now = new Date() } = {}) {
  const stages = Array.isArray(model.stages) ? model.stages : [];
  const offeredKind = model.nextStep ? model.nextStep.kind : null;
  const chips = new Map();
  for (const st of stages) {
    // A later attempt of the same kind replaces the chip's state; the first position stays.
    chips.set(st.kind, st);
  }
  if (!chips.size) return '';
  const items = [...chips.values()].map((st) => {
    const offered = st.kind === offeredKind;
    const tone = stageTone(st.state);
    return `<li class="task-strip-chip" data-testid="task-page-strip-chip" data-state="${escapeHtml(st.state)}" data-tone="${tone}" data-kind="${escapeHtml(st.kind || '')}"${offered ? ' data-offered="true"' : ''}>`
      + `<span class="task-strip-name">${escapeHtml(st.label)}</span> <span class="task-strip-state">${stripStateHtml(st, now)}</span></li>`;
  });
  return `<ol class="task-strip" data-testid="task-page-strip">${items.join('')}</ol>`;
}

// ─── 3. Pull request ─────────────────────────────────────────────────────────

/** Does the evidence model have anything to show? (a PR or a ledger) */
function hasEvidence(evidence) {
  return !!(evidence && ((evidence.state && evidence.state.pr) || evidence.ledger));
}

/** The plain-words lead per close-out status (every `CLOSE_OUT_STATUS`). */
function prLead(closeOut, pr) {
  const n = (closeOut && closeOut.pr && closeOut.pr.number != null ? closeOut.pr.number : pr && pr.number);
  const label = n != null ? `PR #${n}` : 'The pull request';
  switch (closeOut && closeOut.status) {
    case 'ready': return `${label} is approved and ready to merge.`;
    // A guest's load has no runner, so it reads 'not-ready' for a PR the owner
    // sees as ready; that reason is about the viewer, not the PR. A moved head
    // (LIN-3418) is about the PR, so the guest reads the owner's sentence.
    case 'not-ready':
      if (closeOut.reason === CLOSE_OUT_REASON.RUNNER_NOT_SET_UP && !closeOut.headMoved) return `${label} is approved and ready to merge.`;
      return `${label} is open, but it isn't ready to merge yet.`;
    case 'merged': return `${label} is merged.`;
    case 'partial': return 'Some of this task\'s pull requests are merged and others are still open.';
    case 'closed': return `${label} was closed without being merged.`;
    case 'multiple-prs': return 'This task has more than one pull request, so it can\'t be merged from here.';
    case 'no-pr': return 'No pull request has been opened for this task yet.';
    default: return `${label} couldn't be read just now, so its state isn't known.`;
  }
}

/**
 * The finished task's merge sentence: third person for every viewer, from the
 * stored close-out events (never a viewer-specific merger claim). No merge
 * time is stored, so the "when" is the close-out's date, worded as such.
 */
function mergerSentence(closeOut, summary, now) {
  const n = closeOut.pr && closeOut.pr.number != null ? closeOut.pr.number : null;
  const label = n != null ? `PR #${n}` : 'The pull request';
  let base;
  if (closeOut.mergedBy === 'person') base = `${label} was merged by hand`;
  else if (closeOut.mergedBy === 'close-out') base = `${label} was merged by Harbour's close-out, after the owner pressed merge`;
  else base = `${label} is merged`;
  // LIN-3975 (finding 3): the close-out's time is the tap piece, in the sentence's own relative words. HTML, so the
  // sentence is escaped here, piece by piece, and the time is never escaped again.
  const when = summary ? timeHtml(summary.at, { now }) : '';
  return `${escapeHtml(base)}${when ? `, as reported in the close-out ${when}` : ''}.`;
}

const REVIEW_COPY = {
  approve: 'Review approved it',
  'request-changes': 'Review asked for changes',
};

const CHECKS_COPY = {
  passing: 'Checks are passing',
  failing: 'Checks are failing',
  pending: 'Checks are still running',
  unknown: "Checks couldn't be read",
};

// LIN-3443: the PR was read but reports no checks — distinct from unreadable.
const CHECKS_UNSET_COPY = 'No checks are set up for this pull request';

/** The review, checks and ledger as plain sentences (no SHAs, ids or ISO times). */
function prDetail(evidence, now, finished = false, settling = false) {
  const status = evidence.closeOut && evidence.closeOut.status;
  // With no single PR there is nothing to check; say only what the review said.
  const singlePr = status !== 'no-pr' && status !== 'multiple-prs';
  const review = evidence.evidence && evidence.evidence.checked && evidence.evidence.checked.review;
  const check = evidence.evidence && evidence.evidence.checked && evidence.evidence.checked.now;
  // HTML pieces (LIN-3975, finding 3): every static sentence is escaped here, and the review's time is the tap piece.
  const sentences = [];
  if (review) {
    const base = REVIEW_COPY[review.verdict] || 'A review is on record';
    const when = timeHtml(review.at, { now });
    sentences.push(`${escapeHtml(base)}${when ? `, ${when}` : ''}.`);
  } else {
    sentences.push(escapeHtml('No review is on record yet.'));
  }
  if (!singlePr) {
    // no PR to check
  } else if (check && check.state && CHECKS_COPY[check.state]) {
    const copy = check.state === 'unknown' && check.read === true
      ? CHECKS_UNSET_COPY : CHECKS_COPY[check.state];
    sentences.push(escapeHtml(`${copy}${check.headMoved ? ', but the code has changed since the review' : ''}.`));
  } else if (check && check.headMoved) {
    sentences.push(escapeHtml('The code has changed since the review.'));
  }
  // LIN-4495: what is still open to close-out is the records' count (the reading the gate reads), not the review's
  // items. A settling or finished task keeps no count (LIN-3373, LIN-3379): its close-out words follow instead.
  const reading = (evidence.closeOut && evidence.closeOut.openFindings) || findingsNotRead('not read by the page');
  if (!finished && !settling) sentences.push(escapeHtml(`${findingsCopy(reading)}.`));
  return sentences.join(' ');
}

/**
 * The task's pull request: its justification in plain words for EVERY viewer,
 * the owner's merge button under it (passed in as the owner fragment), and the
 * raw evidence and ledger in a closed disclosure. Rendered only when there is a
 * PR or a ledger, so a task with no run shows no empty section. The section sits
 * outside every repainted mount, so a poll cannot move or lose it.
 *
 * @param {Object} model
 * @param {string} [ownerBox] - `renderOwnerControls().pullRequest`
 * @param {Date} [now]
 * @returns {string}
 */
export function renderTaskPullRequest(model, ownerBox = '', now = new Date()) {
  if (!hasEvidence(model.evidence)) return '';
  const evidence = model.evidence;
  const closeOut = evidence.closeOut || null;
  const prInfo = evidence.state && evidence.state.pr;
  const finished = !!model.finished;
  const summary = evidence.closeOutSummary || null;
  // HTML (LIN-3975, finding 3): the lead and the detail carry their own escaping and the time piece.
  const lead = finished && closeOut && closeOut.status === 'merged'
    ? mergerSentence(closeOut, summary, now)
    : escapeHtml(prLead(closeOut, prInfo));
  // LIN-3379: merged but not Done yet. Say plainly that the close-out is still
  // finishing rather than counting items against a ledger it may have settled.
  // Never read discharge out of the close-out text. Only status `merged` settles;
  // `partial` and every other status keep today's behaviour.
  const settling = !finished && !!closeOut && closeOut.status === 'merged';
  let detail = prDetail(evidence, now, finished, settling);
  // A page with no reading holds the close (not measured), never reads as none open (LIN-4495).
  const hasFindings = findingsHold((evidence.closeOut && evidence.closeOut.openFindings) || findingsNotRead('not read by the page'));
  if (settling) {
    // With no finding to close-out held open there is nothing to settle, so the sentence stops short.
    if (hasFindings) detail = `${detail} ${escapeHtml('The pull request is merged and the close-out is still finishing; it settles these findings.')}`;
    else if (summary) detail = `${detail} ${escapeHtml('The pull request is merged and the close-out is still finishing.')}`;
  }
  if (finished && (summary || hasFindings)) {
    const endType = model.tracker && model.tracker.state ? model.tracker.state.type : null;
    const end = endType === 'canceled' || endType === 'duplicate' ? 'This task was cancelled.' : 'This task is done.';
    detail = `${detail} ${escapeHtml(`${end} ${summary ? "The close-out's summary and the review's ledger are" : "The review's ledger is"} under “The checks and the review ledger”.`)}`;
  }
  const says = `<div class="task-pr-says" data-testid="task-page-pr-summary" data-state="${escapeHtml((closeOut && closeOut.status) || 'unknown')}">
      <p class="task-pr-lead" data-testid="task-page-pr-lead">${lead}</p>
      <p class="task-pr-detail" data-testid="task-page-pr-detail">${detail}</p>
    </div>`;
  // The quote's label is HTML (LIN-3975, finding 3): its time is the tap piece, not the UTC text.
  const quoteWhen = summary ? timeHtml(summary.at, { now }) : '';
  const quote = (finished || settling) && summary
    ? { labelHtml: `${escapeHtml('Close-out summary')}${quoteWhen ? `, ${quoteWhen}` : ''}${escapeHtml(' — its own words, not re-reviewed')}`, text: summary.text }
    : null;
  const raw = renderDisclosure({
    summary: 'The checks and the review ledger',
    body: renderEvidence(evidence, { ...(finished ? { finished: true, closeOutQuote: quote } : (settling ? { settling: true, closeOutQuote: quote } : {})), formatAt: (at) => timeHtml(at, { now }) }),
    className: 'task-pr-raw',
    attrs: 'data-testid="task-page-pr-raw"',
  });
  return renderSection({
    className: 'sess-section task-pr-section',
    title: 'Pull request',
    body: `<div class="task-pr-mount" data-testid="task-page-pr-mount">${says}${ownerBox}${raw}</div>`,
  });
}

// ─── 4. Description and comments ─────────────────────────────────────────────

/**
 * The task's description and its comments, from the ONE tracker read, as closed
 * disclosures for both viewers. Placed outside every repainted mount, so the
 * poll never touches them: they show the tracker as of page load and a reload
 * refreshes them. Text is escaped here; the client upgrades `[data-md]` bodies
 * to markdown once at load.
 *
 * @param {Object} model
 * @param {Date} now
 * @returns {string}
 */
/** The description's cut (LIN-3975): about a dozen lines, or a long single paragraph. */
const DESCRIPTION_CUT_LINES = 12;
const DESCRIPTION_CUT_CHARS = 700;

export function renderTaskDocs(model, now = new Date()) {
  const description = typeof model.description === 'string' && model.description.trim() ? model.description : null;
  const comments = Array.isArray(model.comments) ? model.comments : [];
  if (!description && comments.length === 0) return '';
  // The description is what the task is about, so it shows without a fold (LIN-3975). A long one is cut at about a
  // dozen lines with a fade and "Read all of it"; the cut is a height, not a character count, because the client
  // renders the Markdown and a character cut would split its structure.
  const cut = description && (description.split('\n').length > DESCRIPTION_CUT_LINES || description.length > DESCRIPTION_CUT_CHARS);
  const descHtml = description
    ? `<section class="task-description" data-testid="task-page-description">`
      + `<h3 class="section-header">Description</h3>`
      + `<div class="task-md${cut ? ' task-md--cut' : ''}" data-md="description" data-testid="task-page-description-body">${escapeHtml(description)}</div>`
      + (cut ? `<button type="button" class="btn--quiet task-md-more" data-testid="task-page-description-more" aria-expanded="false">Read all of it</button>` : '')
      + `</section>`
    : '';
  const commentsHtml = comments.length
    ? renderDisclosure({
        summary: `Comments (${comments.length})`,
        body: comments.map(c => `<article class="task-comment" data-testid="task-page-comment">`
          + `<div class="task-comment-head"><span class="task-comment-author" data-testid="task-page-comment-author">${escapeHtml(c.author || 'unknown')}</span>`
          + (c.createdAt ? ` ${timeHtml(c.createdAt, { now, className: 'task-comment-time', testid: 'task-page-comment-time' })}` : '')
          + `</div><div class="task-md task-comment-body" data-md="comment" data-testid="task-page-comment-body">${escapeHtml(c.body)}</div></article>`).join(''),
        className: 'task-doc',
        attrs: 'data-testid="task-page-comments"',
      })
    : '';
  return `<div class="task-docs" data-testid="task-page-docs">${descHtml}${commentsHtml}</div>`;
}

// ─── 5. Task details ─────────────────────────────────────────────────────────

function kv(key, valueHtml, testid) {
  return `<div class="sess-kv"><span class="sess-k">${escapeHtml(key)}</span><span class="sess-v" data-testid="${testid}">${valueHtml}</span></div>`;
}

function refList(ctx, refs, testid) {
  return `<ul class="task-ref-list" data-testid="${testid}">${refs.map(r => `<li class="task-ref"><span class="task-ref-glyph" aria-hidden="true">${getStateDisplay(r.state && r.state.type).char}</span> ${taskLink(ctx, r, `${testid}-link`)} <span class="task-ref-title">${escapeHtml(r.title || '')}</span>${r.state && r.state.name ? ` <span class="task-ref-state">${escapeHtml(r.state.name)}</span>` : ''}</li>`).join('')}</ul>`;
}

/**
 * LIN-4616: a parent's subtasks in plain view, under one done-of-total line. The one renderer for both places a person
 * reads them: the task page (its own section, repainted from the `/state` poll) and Home's opened task (pasted from
 * `/state`'s `subtasksHtml`). The server draws every word (docs/areas/other-features.md, LIN-4552); the browser pastes it.
 *
 * The count is `subtaskProgress` (lib/task-state.js): a subtask closed without being done (cancelled, duplicate) is left
 * out of the list and the count. The line does not name how many were left out: the held set `/state` reads never holds a
 * cancelled issue (LIN-769), so a "· 1 cancelled" drawn from the page's tracker read would vanish on the first poll and
 * never show on Home. One line, from facts both readers have. `capped` (the tracker read held the list to its cap,
 * `childrenCapped`) says the total is a floor ("of 100+"). Each row links to the subtask's own task page, where its run
 * control is: that is the way in to work on one subtask. No live subtask (none, or all cancelled): ''.
 *
 * @param {Array<{identifier: string, title?: string|null, state?: {name?: string|null, type?: string|null}}>|null} subtasks
 *   - the parent's full list of direct subtasks (a tracker read's `tracker.subtasks`, or the held node's children)
 * @param {{urlKey?: string, source?: string|null, capped?: boolean}} [opts]
 * @returns {string}
 */
export function renderTaskSubtasks(subtasks, { urlKey = '', source = null, capped = false } = {}) {
  const { shown, done, total } = subtaskProgress(subtasks);
  if (!total) return '';
  const words = `${done} of ${total}${capped ? '+' : ''} subtask${total === 1 && !capped ? '' : 's'} done`;
  const list = refList({ urlKey, binding: { source } }, shown, 'task-page-subtasks');
  return `<div class="task-subtasks" data-testid="task-subtasks" data-done="${done}" data-total="${total}">`
    + `<p class="task-subtasks-progress" data-testid="task-subtasks-progress">${escapeHtml(words)}</p>${list}</div>`;
}

/**
 * The task page's subtasks section (LIN-4616): drawn only when the task has subtasks, right after the run area, with its
 * own grid area (public/task-page.css). Its mount is what the page script repaints from the poll's `subtasksHtml`.
 */
function renderTaskSubtasksSection(model, ctx) {
  const t = model.tracker || {};
  const inner = renderTaskSubtasks(t.subtasks, { urlKey: ctx.urlKey, source: ctx.binding?.source || null, capped: t.subtasksCapped === true });
  if (!inner) return '';
  return `<section class="section sess-section task-subtasks-section" data-testid="task-page-subtasks-section">`
    + `<h3 class="section-header">Subtasks</h3><div class="task-subtasks-mount" data-testid="task-page-subtasks-mount">${inner}</div></section>`;
}

/**
 * What the attempts row counts, so it agrees with the stage bars above it: every
 * attempt inside the stages, grouped by the word the bars speak (`STAGE_STATE_WORD`,
 * the whole vocabulary incl. closed/expired; an unknown state still appears under
 * its own name), plus the folded check-ins. Only non-zero groups are named, so the
 * parts sum to the total by construction. No stages: no row.
 */
export function attemptsLine(model) {
  const stages = Array.isArray(model.stages) ? model.stages : [];
  if (!stages.length) return null;
  const groups = new Map();
  let total = 0;
  let checkIns = 0;
  for (const st of stages) {
    checkIns += (st.checkIns || []).length;
    for (const sess of st.attempts || []) {
      const word = STAGE_STATE_WORD[sess.state] || sess.state;
      groups.set(word, (groups.get(word) || 0) + 1);
      total += 1;
    }
  }
  const parts = [...groups].map(([word, n]) => `${n} ${word}`).join(', ');
  return `${total} across ${stages.length} stage${stages.length === 1 ? '' : 's'} (${parts})${checkIns ? `, plus ${checkIns} check-in${checkIns === 1 ? '' : 's'}` : ''}`;
}

/** Task details (closed to start with). Viewer-blind. */
function renderTaskDetails(model, ctx, now) {
  const d = model.details;
  if (!d) return '';
  const t = model.tracker || {};
  const mono = (v) => `<code>${escapeHtml(String(v))}</code>`;
  const rows = [
    kv('id', mono(d.identifier), 'task-page-detail-id'),
    d.issueId ? kv('tracker id', mono(d.issueId), 'task-page-detail-issue-id') : '',
    d.state ? kv('state', escapeHtml(d.state.name || d.state.type || ''), 'task-page-detail-state') : '',
    d.labels.length ? kv('labels', escapeHtml(d.labels.join(', ')), 'task-page-detail-labels') : '',
    d.createdAt ? kv('created', timeHtml(d.createdAt, { now }), 'task-page-detail-created') : '',
    d.updatedAt ? kv('updated', timeHtml(d.updatedAt, { now }), 'task-page-detail-updated') : '',
    attemptsLine(model) ? kv('attempts', escapeHtml(attemptsLine(model)), 'task-page-detail-sessions') : '',
    d.firstAttemptAt ? kv('first attempt', timeHtml(d.firstAttemptAt, { now }), 'task-page-detail-first') : '',
    d.lastAttemptAt ? kv('last attempt', timeHtml(d.lastAttemptAt, { now }), 'task-page-detail-last') : '',
    d.prUrl ? kv('pull request', externalLink(d.prUrl, d.prUrl.replace(/^https:\/\/github\.com\//, ''), 'task-page-detail-pr-link'), 'task-page-detail-pr') : '',
    d.headSha ? kv('head commit', mono(d.headSha), 'task-page-detail-head') : '',
    d.url ? kv('tracker', externalLink(d.url, 'open in tracker ↗', 'task-page-detail-tracker-link'), 'task-page-detail-tracker') : '',
  ].filter(Boolean).join('');
  const parent = t.parent ? `<div class="task-refs"><span class="task-refs-label">parent</span>${refList(ctx, [t.parent], 'task-page-parent')}</div>` : '';
  // LIN-4616: the subtasks left this fold for their own section (renderTaskSubtasksSection), so they show once.
  const blockers = t.blockedBy && t.blockedBy.length ? `<div class="task-refs"><span class="task-refs-label">blocked by</span>${refList(ctx, t.blockedBy, 'task-page-blocked-by')}</div>` : '';
  return renderDisclosure({
    summary: 'Task details — ids, times, counts and related tasks',
    body: `<div class="sess-kv-grid">${rows}</div>${parent}${blockers}`,
    className: 'task-details',
    attrs: 'data-testid="task-page-details"',
  });
}

// ─── Owner-only controls ─────────────────────────────────────────────────────

/**
 * The question and its answer box, owner-only (LIN-3499): the same card the run
 * page pins (lib/question-card.js), shown exactly when the owner is being asked:
 * the wait is on an open ruling (`model.waitingFor`, the page's own attempt read)
 * (`model.waitingFor === 'ruling'`, LIN-4038). A bare
 * `[blocked]` reads parked, as on Home, so it gets no card. This is the one gate:
 * the page-load caller (`renderOwnerControls`) and the state read
 * (`routes/task-page.js`, `questionHtml`) both render through here, so neither
 * keeps its own copy of the rule. Called from `renderOwnerControls`, the one
 * place the viewer is read, so a guest and a non-owner get nothing (hidden, not
 * disabled).
 *
 * It sits in its own section OUTSIDE `task-page-answer`: the poll repaints that
 * section's innerHTML, which would wipe a half-typed answer. The client removes
 * the section when a poll's `questionHtml` is empty.
 *
 * The card's inputs come from the waiting loop (`model.question`, built by the
 * loader). `canReply` is the run page's rule: the waiting loop's target must be
 * a session target. Values the run page supplies that this page cannot:
 * `producer.case` (the bare-blocked "why" fallback), so that card shows its
 * question without a "why" when there is no decision case.
 *
 * @param {Object} model
 * @param {{urlKey?: string, binding?: {source?: string}}} ctx
 * @returns {string}
 */
export function renderTaskQuestion(model, { urlKey = '', binding = {} } = {}) {
  // LIN-4532 (P2b): the open question RECORDS on this task (`model.questionRecords`, routes/task-page.js) ride in the same section,
  // after any ruling card. Both come from the one gate, so the page and the state read cannot disagree.
  const records = renderQuestionRecordCards(model.questionRecords || [], { urlKey, testid: 'task-page-question-records' });
  const q = model.waitingFor === 'ruling' ? model.question : null;
  if (!q) return records ? `<section class="section sess-section task-question" data-testid="task-page-question">${records}</section>` : '';
  const producer = q.producer
    ? { ...q.producer, issueSource: q.producer.issueSource || (binding && binding.source) || null }
    : null;
  const canReply = canReplyTo(producer);
  const cards = renderQuestionCards({
    covered: (model.questionRecords || []).length > 0,
    waiting: true,
    waitingMessage: q.waitingMessage,
    decision: q.decision,
    decisionCase: q.decisionCase,
    producer,
    urlKey,
    canReply,
    runTerminal: false,
  });
  if (!cards && !records) return '';
  return `<section class="section sess-section task-question" data-testid="task-page-question">${cards}${records}</section>`;
}

/**
 * The owner's run control (LIN-3975): the shared PromptSection (public/prompt-section.js, surface `task`), mounted
 * under the answer from the page-load model, never from a poll. Its options ride in `data-run-opts`, which the client
 * reads before any Markdown renders (public/task-page.js). A finished task offers no step, so it has no control, unless
 * a run is held (LIN-4048): then it mounts for Stop / Undo, as Home does. The offer itself is still the server's (`/state`).
 * With no runner, the copy-first view is the control, with the runner link beside it (lib/components/runner-link.js).
 *
 * @param {Object} model
 * @param {{urlKey: string, binding?: {source?: string}, promptOpts?: Object|null}} ctx
 * @returns {string}
 */
function renderTaskRunControl(model, { urlKey, binding = {}, promptOpts = null }) {
  if (!promptOpts || (model.finished && !model.live) || !model.issueId) return '';
  const opts = {
    ...promptOpts,
    urlKey,
    surface: 'task',
    issue: {
      id: model.issueId,
      identifier: model.identifier,
      title: model.title || '',
      url: model.tracker?.url || '',
      source: binding.source || undefined,
      stateType: model.tracker?.state?.type || '',
    },
    why: [],
    subtaskNeedsYou: null,
    idPrefix: `task-${model.identifier}`,
    // LIN-3975: the chat proposals still pending for this task's runs, as staged changes (routes/task-page.js).
    proposals: Array.isArray(model.proposals) ? model.proposals : [],
  };
  const runner = promptOpts.dispatchEnabled
    ? ''
    : `<p class="task-runner-line" data-testid="task-page-runner-line">${renderRunnerLink(urlKey)}</p>`;
  return `<section class="section sess-section task-run" data-testid="task-page-run"><div class="task-run-mount" data-testid="task-page-run-control" data-run-opts="${escapeHtml(JSON.stringify(opts))}"></div>${runner}</section>`;
}

/**
 * Every owner-only fragment, and the only function that emits one:
 *   - `marker`: a hidden marker that is the client's owner signal (`public/task-page.js`
 *     reloads for a question only on an owner page). LIN-4537: it no longer mounts brief/recap widgets.
 *   - `pullRequest`: the close-out box (the merge click), keyed from the task's
 *     own data — the tracker UUID and the provider kind — by `public/close-out.js`.
 *   - `share`: the share/revoke controls (LIN-3330). The button, list and
 *     one-time URL box are wired by `public/task-page.js`; the guest render omits
 *     the whole fragment (so a guest has no controls at all).
 *   - `question`: the question card and its answer box while the owner is being asked (an open ruling)
 *     (LIN-3499, LIN-4038), see `renderTaskQuestion`.
 *   - `runControl`: the run control and, with no runner, the runner link (LIN-3975),
 *     see `renderTaskRunControl`.
 *
 * @param {Object} model
 * @param {{urlKey: string, binding: Object, promptOpts?: Object|null}} ctx
 * @returns {{marker: string, pullRequest: string, share: string, question: string, runControl: string, chat: string}}
 */
export function renderOwnerControls(model, { urlKey, binding = {}, promptOpts = null, taskChat = false }) {
  const question = renderTaskQuestion(model, { urlKey, binding });
  const runControl = renderTaskRunControl(model, { urlKey, binding, promptOpts });
  // LIN-3975: the chat fold is the owner's, behind the per-user `taskChat` flag; a member or guest gets none.
  const chat = taskChat && model.identifier ? renderTaskChatFold({ urlKey, identifier: model.identifier, source: binding.source || null }) : '';
  const marker = '<span class="task-owner-marker" data-testid="task-page-owner-marker" hidden></span>';
  const closeOut = model.evidence ? model.evidence.closeOut : null;
  const prNumber = closeOut && closeOut.pr && closeOut.pr.number != null ? closeOut.pr.number : null;
  // The PR's state is said once, in the pull request's lead sentence; the box beside it keeps only the press (LIN-3975).
  const pullRequest = renderCloseOutBox(closeOut, { issueId: model.issueId, source: binding.source, pressLabel: prNumber != null ? `Merge PR #${prNumber}` : 'Merge', sayState: false, pressClass: 'btn btn--primary' });
  const shareBase = `/workspace/${encodeURIComponent(urlKey || '')}/api/task/${encodeURIComponent(model.identifier || '')}`;
  const share = `<div class="task-share" data-testid="task-page-share-slot" data-create-url="${escapeHtml(harbourHref(`${shareBase}/share`, binding))}" data-shares-url="${escapeHtml(harbourHref(`${shareBase}/shares`, binding))}">
      <div class="task-share-head">
        <span class="task-share-label">Share this task</span>
        <button type="button" class="btn btn--quiet task-share-create" data-action="task-share-create" data-testid="task-share-create">Create share link</button>
        <span class="task-share-note" data-testid="task-share-note" role="status" aria-live="polite"></span>
      </div>
      <div class="task-share-new" data-testid="task-share-new" hidden></div>
      <ul class="task-share-list" data-testid="task-share-list"></ul>
    </div>`;
  return { marker, pullRequest, share, question, runControl, chat };
}

// ─── The page ────────────────────────────────────────────────────────────────

/**
 * @param {Object} model - `loadTaskPage(...).model`
 * @param {Object} [opts]
 * @param {'owner'|'guest'} [opts.viewer='owner']
 * @param {string} opts.urlKey
 * @param {{source?: string}} [opts.binding] - carried on Harbour links and owner POSTs
 * @param {string} [opts.stateUrl] - the stored-data state endpoint the client polls
 * @param {string} [opts.timelineUrl] - the "Steps on one clock" fragment endpoint (LIN-4405)
 * @param {Date} [opts.now]
 * @param {Object} [opts.pageOptions] - shell options (deployInfo, workspaces, featureFlags, openRouterSource, proxyDefault)
 * @returns {string} Complete HTML document
 */
export function renderTaskPage(model, { viewer = 'owner', urlKey = '', binding = {}, stateUrl = '', timelineUrl = '', now = new Date(), pageOptions = {}, promptOpts = null, taskState = null, records = null } = {}) {
  assertViewer(viewer);
  // LIN-4494: records are a signed-in read. A guest page never carries them: the guest route does not pass them, and the
  // renderer refuses them for a guest too, so a stripping miss cannot reach a guest's page.
  if (viewer === 'guest' && records) throw new TypeError('renderTaskPage: records are not drawn for a guest viewer (LIN-4494)');
  const ctx = { urlKey, binding, promptOpts };
  const taskChat = viewer === 'owner' && pageOptions.featureFlags?.taskChat === true;
  const owner = viewer === 'owner' ? renderOwnerControls(model, { ...ctx, taskChat }) : { marker: '', pullRequest: '', share: '', question: '', runControl: '', chat: '' };
  // LIN-4554: the open questions the question section draws as cards (the owner's, from the same rows renderTaskQuestion draws and
  // the state poll's `questionHtml` repaints), so Records leaves them out and a question shows once. A member draws no card.
  const shownAsCards = viewer === 'owner' ? (model.questionRecords || []).map((row) => row.questionId) : [];

  // A task page's name is its title (the identifier when it has none); the identifier is the line under it.
  const title = model.title || '';
  const pageName = title || model.identifier || 'Task';
  const identHtml = `<span class="task-ident" data-testid="task-page-ident">${escapeHtml(model.identifier)}</span>`;

  const binding_ = binding || {};
  const mergeReady = !!model.readyHeader;
  const unsettled = !taskState || taskState.unsettled === true;
  const mainAttrs = [
    'class="sess-page task-page"',
    'data-testid="task-page"',
    `data-url-key="${escapeHtml(urlKey)}"`,
    `data-identifier="${escapeHtml(model.identifier)}"`,
    `data-state-url="${escapeHtml(stateUrl)}"`,
    `data-status="${escapeHtml(pageStatusOf(taskState))}"`,
    `data-live="${model.live ? 'true' : 'false'}"`,
    // LIN-4071: an unsettled page (no complete held state yet, or a provisional first render) polls soon, not on the slow
    // cadence: its status is a guess until the first complete reply, and a provisional Done never stops the poll.
    unsettled ? 'data-settled="false"' : '',
    `data-merge-ready="${mergeReady ? 'true' : 'false'}"`,
    // The ready header's HTML, only when ready (LIN-3448).
    mergeReady ? `data-ready-header="${escapeHtml(renderTaskStatus({ ...model, ...model.readyHeader }, { now, taskState: READY_TASK_STATE }))}"` : '',
    binding_.source ? `data-source="${escapeHtml(binding_.source)}"` : '',
  ].filter(Boolean).join(' ');

  const runLinks = viewer !== 'guest';
  // The body is a <div>: the frame's <main> holds it (one <main> per page). Its attributes and sections are unchanged.
  const content = `<div ${mainAttrs}>
    <section class="section sess-section task-answer" data-testid="task-page-answer"><div class="task-answer-status" data-testid="task-page-answer-status">${renderTaskStatus(model, { now, taskState })}</div></section>
    ${owner.question}
    ${owner.runControl || renderNextLine(model, { taskState, questionShown: Boolean(owner.question) })}
    ${renderTaskSubtasksSection(model, ctx)}
    ${owner.chat}${records ? renderTaskRecordsSection({ views: records.views, identifier: model.identifier, urlKey, canAct: records.canAct, refused: records.refused || null, shownAsCards, people: records.people || [], now }) : ''}
    ${renderSection({ className: 'sess-section task-stages', title: 'Stages', body: `<div class="task-track-mount" data-testid="task-page-track-mount">${renderTaskTrack(model, { now, urlKey, runLinks })}</div>` })}${renderTaskTimelineSection(model.timeline, { fragmentUrl: timelineUrl })}
    ${renderTaskPullRequest(model, owner.pullRequest, now)}
    ${owner.marker}
    ${renderTaskDocs(model, now)}
    ${renderTaskDetails(model, ctx, now)}
    ${owner.share}
  </div>`;

  return renderTaskFrame({ viewer, urlKey, pageName, subtitleHtml: identHtml, content, stylesheets: STYLESHEETS, scripts: SCRIPTS, pageOptions });
}

/**
 * The task family's frame: a signed-in viewer's page in `renderFrame` under `place` (lighting Home or Backlog by
 * `pageOptions.from`), a guest's in `renderPublicFrame` (no rail; the band's way back is Harbour's front page). The
 * task page, its not-found page and the edit and create pages all map their options onto the frame here, so the task
 * family has one mapping: each passes its own `place`, `stylesheets` and `scripts` (the stylesheets are named at each call, where the blue-sweep test reads them).
 * @param {Object} opts
 * @returns {string} the complete document
 */
export function renderTaskFrame({ viewer = 'owner', place = 'task', urlKey, pageName, subtitleHtml, content, stylesheets, scripts = [], pageOptions = {} }) {
  const { deployInfo = {}, openRouterSource = null, workspaces = [], featureFlags = {}, from, workspaceName, viewerOfPublic, proxyDefault } = pageOptions;
  if (viewer === 'guest') {
    return renderPublicFrame({ title: pageName, subtitleHtml, viewer: viewerOfPublic, deployInfo, content, stylesheets, scripts });
  }
  // LIN-4637: the person's agent-access default, read by ProxyToggle.isActive (public/common.js) when the opened task's
  // Copy decides whether to append the agent block. The same rule as Home, Swipe and Dispatch (LIN-2944 P3 addendum 16):
  // unset means ON, only an explicit false is off. Without it the task page's copy-first box started unchecked and its
  // Copy left the block out, so an agent given a prompt copied from a task page could not reach Harbour's API.
  const bodyAttrs = `data-proxy-active="${proxyDefault !== false ? 'true' : 'false'}"`;
  return renderFrame({
    place, title: pageName, subtitleHtml, from,
    urlKey, workspaceName, workspaces, featureFlags, openRouterSource, deployInfo,
    stylesheets, scripts, content, bodyAttrs,
  });
}

/**
 * The not-found body (unknown id, or an id with no attempts the tracker doesn't
 * know): a rendered page on the shared shell, never a leak of whether the id
 * exists in some other workspace.
 *
 * @param {{identifier: string, urlKey: string}} data
 * @param {Object} [pageOptions]
 * @returns {string}
 */
export function renderTaskNotFoundPage({ identifier = '', urlKey = '' } = {}, pageOptions = {}) {
  const content = `<div class="sess-page task-page" data-testid="task-page">
    ${renderSection({
      className: 'sess-section',
      title: 'Not found',
      body: `<p class="sess-notfound" data-testid="task-page-not-found">○ no task <code>${escapeHtml(identifier)}</code> in this workspace.</p>`,
    })}
  </div>`;
  return renderTaskFrame({ urlKey, pageName: 'Task not found', content, stylesheets: STYLESHEETS, pageOptions });
}
