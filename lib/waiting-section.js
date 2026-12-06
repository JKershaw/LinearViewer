// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/waiting-section.js — Home's "Waiting on you" section, one renderer for the page and the live fragment (LIN-4242).
 *
 * `lib/render.js` draws the section inside Home's document, and `GET /workspace/:urlKey/api/home-waiting` draws the same
 * section for the live refresh. Both call this function over the same reduction (`createWaitingStanding`,
 * lib/home-row-states.js), so the cards cannot differ between the page and a refresh. Open question records (LIN-4532) are in
 * the fragment: the live merge keys each by its question id (finding-dca7ac9d). LIN-4709: the section holds questions only; the
 * owner's notes are on the Notes page (/notes, lib/render-notes-page.js), and Home never reads them.
 */

import { taskPageHref } from './task-page-href.js';
import { escapeHtml } from './utils/html.js';
import { renderQuestionRecordCard } from './question-record-card.js';

// LIN-4552: the section says "Waiting on you" once, in its header, so a card's task line carries no state words of its own here
// (the "needs you" LIN-4549 gave it said the header again on every card). The state word stays where a task's state is the point:
// the rows and the task page, which read one table (lib/task-state.js STATE_WORDS).
// LIN-4709: notes (a person's open findings) are not drawn here: they have their own page (lib/render-notes-page.js, LIN-4708).

/**
 * LIN-4114: Home's "Waiting on you", the first desk section. One card per open question (`waiting.questions`, nothing capped),
 * each through the question record card (lib/question-record-card.js), which leads with its task line (LIN-4549). A row with
 * no task is labelled as the workspace. Owner only: a member gets no section at all. No `data-identifier` here, so a
 * waiting task is not counted twice on Home (the duplicate check reads `data-identifier`).
 *
 * LIN-4709: the section is always drawn for the owner, never hidden (this reverses LIN-4242's empty hide on purpose), and its
 * header says its state. Nothing waiting: the header is black (`data-state="clear"`), its chevron points right
 * (`aria-expanded="false"`) and the body is minimised. Something waiting: the header is orange (the Waiting/Running amber, --amber-dim), reads
 * "Waiting on you · N", its chevron points down and the body is open. The header is a real control (a `<button>` with
 * `aria-expanded`, finding-984125ef). It carries every label it can show (both chevrons, the count part, the empty line):
 * the browser (public/app.js syncWaitingSection) sets the number and which shows, never words (the other-features Lesson).
 *
 * The `waiting-body` is the live region the refresh merges into (public/waiting-merge.js); the empty line is its last child,
 * which the merge inserts before.
 *
 * @param {{questions?: Array<Object>}|null|undefined} waiting - the reduction's open questions (lib/open-questions.js rows,
 *   each with its task's `title` when the caller's lookup knew it)
 * @param {{urlKey: string, owner: boolean}} opts
 * @returns {string} the section's markup, or '' for a non-owner
 */
export function renderWaitingSection(waiting, { urlKey, owner }) {
  if (!owner) return '';
  // LIN-4532 (P2b): an open question record is a card in a `.waiting-question` wrapper, keyed by its question id in the live merge
  // (public/waiting-merge.js). Its answer and dismissal go through the one route each (public/question-records.js). LIN-4549: the
  // card draws its own task line (identifier linked to the task page, then the title); a question with no task is labelled as the
  // workspace, as Home's line always did.
  const questions = waiting?.questions || [];
  const taskHref = (identifier) => taskPageHref({ urlKey, identifier, source: null });
  const questionsHtml = questions.map(row => {
    const card = row.ticket ? row : { ...row, title: row.title || 'Workspace' };
    return `<div class="waiting-question" data-testid="waiting-question">${renderQuestionRecordCard(card, { urlKey, taskHref })}</div>`;
  }).join('\n');
  const count = questions.length;
  const open = count > 0;
  return `
  <div class="waiting-section" role="region" aria-label="Waiting on you" data-testid="waiting-on-you" id="waiting-on-you" data-url-key="${escapeHtml(urlKey)}" data-state="${open ? 'waiting' : 'clear'}">
    <button type="button" class="waiting-header" data-testid="waiting-header" aria-expanded="${open}" aria-controls="waiting-body"><span class="waiting-header-arrow waiting-header-arrow--open" aria-hidden="true">▼</span><span class="waiting-header-arrow waiting-header-arrow--closed" aria-hidden="true">▶</span> Waiting on you<span class="waiting-header-count${open ? '' : ' hidden'}" data-testid="waiting-header-count-part"> · <span data-testid="waiting-header-count">${count}</span></span></button>
    <div class="waiting-body${open ? '' : ' hidden'}" id="waiting-body" data-testid="waiting-body">
      ${questionsHtml}
      <p class="waiting-empty${open ? ' hidden' : ''}" data-testid="waiting-empty">Nothing is waiting on you</p>
    </div>
  </div>`;
}

/**
 * LIN-4552: the live fragment's answer (`GET .../api/home-waiting`, server.js), built here beside the section so it can be witnessed:
 * the section's markup and `count`, the number of open questions, the count line's, the badge's and the header's number. A note is
 * never in it (LIN-4709: the standing reads none).
 * @param {{questions?: Array<Object>}} waiting - the reduction (createWaitingStanding)
 * @param {{urlKey: string}} opts
 * @returns {{html: string, count: number}}
 */
export function waitingFragmentOf(waiting, { urlKey }) {
  const questions = waiting?.questions || [];
  return { html: renderWaitingSection({ questions }, { urlKey, owner: true }), count: questions.length };
}
