// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4708 (LIN-4706 piece 1 of 2): the Notes page, the browser half (lib/render-notes-page.js is the markup).
 *
 * Three actions on a note, each taking its line out once Harbour says it landed:
 *  - Clear: end the finding `done` through the records end route, answered in JSON (routes/task-records.js);
 *  - Decline: end it `declined` through the same route, with the reason the form requires (an empty one is refused here and by
 *    the route);
 *  - Make a task: hand it on into a new task (routes/notes-page.js), answered in JSON.
 * A refusal keeps the line, says why on it and gives the controls back. After a line leaves, focus moves to the next note's Clear
 * (else the previous one's, else the page's heading), and the heading's count is set: the words are the server's
 * (renderNotesCount), so only the number and which form shows change here. No live merge: the page reads on load.
 *
 * A page module (LIN-4471): it touches no global at load beyond registering its DOMContentLoaded listener, unconditionally
 * (docs/areas/front-end-browser.md), and writes no global.
 */

const PAGE = '[data-testid="notes-page"]';
const LIST = '[data-testid="notes-list"]';
const NOTE = '[data-testid="note"]';
const CLEAR = '[data-testid="note-clear"]';
const MAKE_TASK = '[data-testid="note-make-task"]';
const DECLINE_FORM = '[data-testid="note-decline-form"]';
const REASON = '[data-testid="note-decline-reason"]';
const FEEDBACK = '[data-testid="note-feedback"]';

/** The note lines on the page, in page order. */
function notesIn(root) {
  const list = root?.querySelector(LIST);
  return list ? [...list.children].filter((el) => el.matches(NOTE)) : [];
}

/** Every control on a line, so a press in flight cannot be sent twice. */
function controlsOf(note) {
  return [...note.querySelectorAll('button, input')];
}

function setBusy(note, busy) {
  for (const el of controlsOf(note)) el.disabled = busy;
}

function say(note, text) {
  const feedback = note.querySelector(FEEDBACK);
  if (feedback) feedback.textContent = text;
}

/**
 * The heading's count after a change: the number of lines left, and which of the server's two forms shows.
 * @param {Document} doc
 * @param {number} count
 */
export function syncCount(doc, count) {
  const number = doc.querySelector('[data-testid="notes-count"]');
  if (number) number.textContent = String(count);
  doc.querySelector('[data-testid="notes-count-some"]')?.classList.toggle('hidden', count === 0);
  doc.querySelector('[data-testid="notes-count-none"]')?.classList.toggle('hidden', count !== 0);
  doc.querySelector(LIST)?.classList.toggle('hidden', count === 0);
}

/** Take a line out, move focus on, and set the count. */
export function removeNote(note) {
  const doc = note.ownerDocument;
  const root = note.closest(PAGE) || doc;
  const lines = notesIn(root);
  const at = lines.indexOf(note);
  const next = lines[at + 1] || lines[at - 1] || null;
  note.remove();
  syncCount(doc, notesIn(root).length);
  const focusTo = next?.querySelector(CLEAR) || doc.querySelector('[data-testid="frame-main"] h1') || doc.querySelector('h1');
  if (focusTo) {
    if (!focusTo.matches('button')) focusTo.setAttribute('tabindex', '-1');
    focusTo.focus();
  }
}

/**
 * Send one action and take the line out when it lands. Never throws.
 * @param {Element} note
 * @param {{url: string, body: object, failed: string}} action
 * @returns {Promise<boolean>} whether the line left
 */
async function act(note, { url, body, failed }) {
  if (!note || note.dataset.busy === 'true') return false;
  note.dataset.busy = 'true';
  setBusy(note, true);
  say(note, '');
  let error = failed;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const answer = await res.json().catch(() => ({}));
    if (res.ok) {
      removeNote(note);
      return true;
    }
    if (answer && typeof answer.error === 'string' && answer.error) error = answer.error;
  } catch {
    error = 'Could not reach Harbour; try again';
  }
  delete note.dataset.busy;
  setBusy(note, false);
  say(note, error);
  return false;
}

const base = (urlKey) => `/workspace/${encodeURIComponent(urlKey)}`;
const idOf = (note) => note?.dataset?.recordId || '';

/** Clear: end the note `done`. */
export function clearNote(note, { urlKey }) {
  if (!idOf(note)) return Promise.resolve(false);
  return act(note, {
    url: `${base(urlKey)}/records/${encodeURIComponent(idOf(note))}/end`,
    body: { state: 'done', reason: 'cleared from Notes' },
    failed: 'Could not clear it; try again',
  });
}

/** Decline: end the note `declined` with the reason typed on its line; an empty reason is refused before anything is sent. */
export function declineNote(note, { urlKey }) {
  if (!idOf(note)) return Promise.resolve(false);
  const input = note.querySelector(REASON);
  const reason = typeof input?.value === 'string' ? input.value.trim() : '';
  if (!reason) {
    say(note, 'Say why you are declining it');
    input?.focus();
    return Promise.resolve(false);
  }
  return act(note, {
    url: `${base(urlKey)}/records/${encodeURIComponent(idOf(note))}/end`,
    body: { state: 'declined', reason },
    failed: 'Could not decline it; try again',
  });
}

/** Make a task: hand the note on into a new task addressed to the project. */
export function makeTaskOf(note, { urlKey }) {
  if (!idOf(note)) return Promise.resolve(false);
  return act(note, {
    url: `${base(urlKey)}/notes/${encodeURIComponent(idOf(note))}/make-task`,
    body: {},
    failed: 'Could not make a task of it; try again',
  });
}

/**
 * Bind the actions on the page Harbour drew: one delegated click and one submit listener on the page root.
 * @param {Element} page - the `[data-testid="notes-page"]` element
 */
export function bindNotesPage(page) {
  const urlKey = page?.dataset?.urlKey || '';
  if (!page || !urlKey) return false;
  page.addEventListener('click', (ev) => {
    const target = ev && ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
    if (!target) return null;
    const note = target.closest(NOTE);
    if (!note) return null;
    if (target.closest(CLEAR)) return clearNote(note, { urlKey });
    if (target.closest(MAKE_TASK)) return makeTaskOf(note, { urlKey });
    return null;
  });
  page.addEventListener('submit', (ev) => {
    // A submit's target is the form itself (an Element), so it is read without a guard.
    const form = ev.target.closest(DECLINE_FORM);
    if (!form) return null;
    ev.preventDefault();
    return declineNote(form.closest(NOTE), { urlKey });
  });
  return true;
}

document.addEventListener('DOMContentLoaded', () => {
  const page = document.querySelector(PAGE);
  if (page) bindNotesPage(page);
});
