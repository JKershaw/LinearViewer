/**
 * LIN-4708 (LIN-4706 piece 1 of 2): the Notes page (`/workspace/:urlKey/notes`): every open note (a finding) addressed to the
 * signed-in owner, newest first, each showing what it asks the person to check.
 *
 * A note is a check someone left for the person: "after deploy, confirm X". Home's "Notes for you" showed only the first sentence
 * of `says`, which hid the check (`how`) and who asked; this page is built around acting on it. Each note shows:
 *  - its task: identifier and title, linking to the task page, and the tracker's own state word when known ("Done"), never a
 *    Harbour guess (LIN-4103; an unknown state shows nothing);
 *  - the check, in full: `how` when the note has one, else `says`;
 *  - `says` as context, when the note has a `how` and `says` adds to it;
 *  - who filed it and how long ago.
 * And three actions, each removing the line once it lands (public/notes-page.js): Clear (end `done`), Decline (end `declined`,
 * with a reason the form requires) and Make a task (routes/notes-page.js, the backlog's body). No bulk clear: a check may not
 * have been run, and ending a pile of a person's notes in one press is not reversible.
 *
 * A flat list, no cap and no fold: the person's whole pile is the reason for the page. Every control's accessible name names the
 * note's task and its first words, so 140 "Clear" buttons are told apart (docs/areas/front-end-pages.md).
 *
 * It sits in the frame at the `notes` place (lib/places.js): the frame draws the one h1 "Notes", the tab title and the rail; the
 * count is the heading's subtitle. Piece 2 (LIN-4709) takes the notes off Home and deletes Home's copies of the note line
 * (lib/waiting-section.js renderNoteLine, public/waiting-notes.js); until then both exist, which the plan accepts.
 */
import { escapeHtml } from './utils/html.js';
import { renderFrame } from './components/frame.js';
import { taskPageHref } from './task-page-href.js';
import { formatQuestionAsk } from './question-record-card.js';
import { relativeAgo } from './time-words.js';

const STYLESHEETS = ['/style.css', '/notes.css'];
const SCRIPTS = [{ module: '/notes-page.js' }];

/** How many words of a note name it in a control's accessible name. */
const LABEL_WORDS = 8;

const clean = (x) => (typeof x === 'string' ? x.trim() : '');
const folded = (x) => clean(x).replace(/\s+/g, ' ');

/** The check a note asks for: its `how` when it has one, else its `says`. */
export function checkOf(note) {
  return clean(note?.how) || clean(note?.says);
}

/** `says` as context under the check: only when the check is the `how` and `says` adds something to it. */
export function contextOf(note) {
  const how = clean(note?.how);
  const says = clean(note?.says);
  if (!how || !says) return '';
  return folded(says) === folded(how) ? '' : says;
}

/** The note's first words, for an accessible name: the check's first LABEL_WORDS words, with an ellipsis when cut. */
export function firstWordsOf(note) {
  const words = folded(checkOf(note)).split(' ').filter(Boolean);
  if (!words.length) return 'a note with no words';
  return words.length > LABEL_WORDS ? `${words.slice(0, LABEL_WORDS).join(' ')}…` : words.join(' ');
}

/** What names a note in its controls: "LIN-12: after deploy, confirm the footer…", or the words alone with no task. */
export function noteNameOf(note) {
  const ticket = clean(note?.ticket);
  return ticket ? `${ticket}: ${firstWordsOf(note)}` : firstWordsOf(note);
}

/** "filed by review, 3 days ago": who filed it (the reader's words: a stage as written, a person by name) and its age. */
export function filedWordsOf(note, now = new Date()) {
  const who = clean(note?.by) || 'someone';
  const age = relativeAgo(note?.at, now);
  return age ? `filed by ${who}, ${age}` : `filed by ${who}`;
}

/**
 * One note.
 * @param {{recordId: string, says?: string, how?: string|null, by?: string, ticket?: string|null, title?: string|null,
 *   state?: string|null, at?: string|null}} note - an openFindingsFor row (lib/open-questions.js)
 * @param {{urlKey: string, now?: Date}} ctx
 */
export function renderNote(note, { urlKey, now = new Date() }) {
  const id = clean(note.recordId);
  const ticket = clean(note.ticket) || null;
  const title = ticket && clean(note.title) && clean(note.title) !== ticket ? clean(note.title) : null;
  const state = ticket ? clean(note.state) : '';
  const task = ticket
    ? `<div class="note-task"><a class="note-task-link" href="${escapeHtml(taskPageHref({ urlKey, identifier: ticket, source: null }))}" data-testid="note-task">`
      + `<span class="note-id" data-testid="note-id">${escapeHtml(ticket)}</span>${title ? ` <span class="note-title" data-testid="note-title">${escapeHtml(title)}</span>` : ''}</a>`
      + `${state ? ` <span class="note-state" data-testid="note-state">${escapeHtml(state)}</span>` : ''}</div>`
    : '<div class="note-task note-task--none" data-testid="note-no-task">No task</div>';
  const check = checkOf(note);
  const context = contextOf(note);
  const name = escapeHtml(noteNameOf(note));
  const reasonId = `note-reason-${escapeHtml(id)}`;
  return `<li class="note" data-testid="note" data-record-id="${escapeHtml(id)}"${ticket ? ` data-ticket="${escapeHtml(ticket)}"` : ''}>`
    + task
    + `<div class="note-check" data-testid="note-check">${check ? formatQuestionAsk(check) : '<p>A note with no words</p>'}</div>`
    + (context ? `<div class="note-context" data-testid="note-context"><span class="note-context-label">Why</span>${formatQuestionAsk(context)}</div>` : '')
    + `<div class="note-meta" data-testid="note-meta">${escapeHtml(filedWordsOf(note, now))}</div>`
    + '<div class="note-actions">'
    + `<button type="button" class="note-clear" data-testid="note-clear" aria-label="Clear the note on ${name}">Clear</button>`
    + `<button type="button" class="btn--quiet note-make-task" data-testid="note-make-task" aria-label="Make a task from the note on ${name}">Make a task</button>`
    + `<form class="note-decline" data-testid="note-decline-form">`
    + `<label class="note-decline-label" for="${reasonId}">Decline because</label>`
    + `<input class="token-label-input note-decline-reason" id="${reasonId}" name="reason" required maxlength="500" data-testid="note-decline-reason">`
    + `<button type="submit" class="btn--quiet note-decline-submit" data-testid="note-decline" aria-label="Decline the note on ${name}">Decline</button>`
    + '</form></div>'
    + '<span class="note-feedback" role="status" aria-live="polite" data-testid="note-feedback"></span>'
    + '</li>';
}

/** The heading's count line, both forms drawn so the browser only sets the number and toggles which shows. */
export function renderNotesCount(count) {
  const n = Number.isFinite(count) && count > 0 ? count : 0;
  return `<span data-testid="notes-count-some"${n ? '' : ' class="hidden"'}><span data-testid="notes-count">${n}</span> open, addressed to you, newest first</span>`
    + `<span data-testid="notes-count-none"${n ? ' class="hidden"' : ''}>Nothing is waiting for you</span>`;
}

/**
 * @param {object} data
 * @param {string} data.urlKey
 * @param {Array<object>} data.notes - openFindingsFor rows, newest first
 * @param {string|null} [data.refused] - a refusal to show (a make-a-task without script, answered 303 with `?refused=`)
 * @param {Date} [data.now]
 * @param {object} options - {deployInfo, workspaces, featureFlags, openRouterSource}
 */
export function renderNotesPage({ urlKey, notes = [], refused = null, now = new Date() }, options = {}) {
  const { deployInfo = {}, workspaces = [], featureFlags = {}, openRouterSource = null } = options;
  const list = Array.isArray(notes) ? notes : [];
  const refusedHtml = refused ? `<p class="notes-refused" role="alert" data-testid="notes-refused">${escapeHtml(refused)}</p>` : '';
  const body = `<ul class="notes-list${list.length ? '' : ' hidden'}" data-testid="notes-list">${list.map((note) => renderNote(note, { urlKey, now })).join('')}</ul>`;
  return renderFrame({
    place: 'notes',
    urlKey,
    workspaces,
    featureFlags,
    openRouterSource,
    deployInfo,
    subtitleHtml: `<span class="notes-count-line" data-testid="notes-count-line">${renderNotesCount(list.length)}</span>`,
    stylesheets: STYLESHEETS,
    scripts: SCRIPTS,
    content: `<div class="notes-page" data-testid="notes-page" data-url-key="${escapeHtml(urlKey)}">${refusedHtml}${body}</div>`,
  });
}
