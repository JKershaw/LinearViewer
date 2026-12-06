// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Settings › workspace areas built from the shell's rows (LIN-3846): Running,
 * Taking work (LIN-4698), Agent access and Change log. (Sources, Models and Health keep the existing
 * builders in render-settings.js, which they wrap.)
 *
 * Who a setting affects is in the group title; a change for everyone asks why
 * in place (`askInPlace` with `askWhy`) and lands in the change log. Halt is a
 * request the runner honours, so the controls are owner-only: a member sees
 * the state and a note instead of the buttons. The routes refuse a member too
 * (routes/settings.js, lib/runner-owner-gate.js); the note is not the guard.
 */

import { escapeHtml } from './utils/html.js';
import { formatRelativeTime } from './render.js';
import { UNNAMED_MEMBER } from './workspace-change-log.js';
import { drillRow, actionRow, staticRow } from './components/settings-row.js';
import { askInPlace } from './components/settings-ask.js';
import { keyRow, runKeyRow } from './components/settings-key-row.js';
import { modelChangeLines } from './components/model-change-lines.js';
import { group, statusLine } from './components/settings-group.js';
import { haltControls } from './components/halt-controls.js';
import { settingsAreaUrl } from './settings-areas.js';
import { wayStatus } from './taking-work.js';
import { NOBODY_LISTENING_MS } from './consumer-poll-warning.js';
import { DISPATCH_TOKEN_DEFAULT_TTL_SECONDS } from './dispatch-tokens.js';
import { RUNNER_BOOTSTRAP_TTL_SECONDS, RUNNER_WORKING_TTL_SECONDS } from './proxy-scopes.js';
import { isHandAgentKey } from './settings-keys.js';
import { KEY_LIFETIMES, GROUP_NOTES } from './key-words.js';

const workspaceUrl = (urlKey, suffix) => `/workspace/${encodeURIComponent(urlKey)}${suffix}`;

const noteHtml = (text, testid = '') => `<p class="settings-note"${testid ? ` data-testid="${escapeHtml(testid)}"` : ''}>${escapeHtml(text)}</p>`;

// LIN-3890: Settings times are relative ("in 89d", "3h ago") through the one
// formatter in lib/render.js, not exact UTC stamps. `now` is injected by the
// caller so a test can freeze the clock; without it the formatter reads Date.now()
// a second time and an elapsed millisecond can turn "in 2d" into "in 1d".
const when = (iso, now) => formatRelativeTime(iso, now);

const HALT_VALUE = { none: 'Running', pause: 'Paused', stop: 'Stopped' };

// The setting each undoable change names, so its Undo row says which setting it puts back.
const SETTING_NAME = { periodicals: 'Periodic reviews', halt: 'Runs', modelRoutingProxyWrites: 'Agents can change models', traceRetention: 'Keep prompt traces' };

// The logged settings only the workspace owner may undo (routes/settings.js gates each): a halt
// (undoing a stop resumes runs, LIN-3408) and trace retention (undoing to a shorter time deletes
// traces, LIN-4638). The renderer hides their Undo from a member; the route is the guard.
export const OWNER_ONLY_SETTINGS = Object.freeze(['halt', 'traceRetention']);

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/**
 * The latest undoable change to one setting, offered on the row it changed (LIN-3890 outcome 4:
 * Undo sits on the row, in place of a flash). Empty when there is none, or when the viewer may not
 * undo it (a halt or trace-retention change is owner-only, routes/settings.js).
 */
export function undoRowFor(changeRows = [], setting, { urlKey, isOwner = false, cancelHref = '' }) {
  const row = changeRows.find(r => r.source === 'workspace' && r.setting === setting && r.undoable);
  if (!row || (OWNER_ONLY_SETTINGS.includes(setting) && !isOwner)) return '';
  return askInPlace({
    summary: `Undo: ${SETTING_NAME[setting] || 'the last change'}`, askWhy: true, tone: 'teal', confirmLabel: 'Undo this change',
    willHappen: 'This puts the setting back as it was before that change, and is logged as a new entry. It is refused if the setting has changed since.',
    action: workspaceUrl(urlKey, `/settings/change-log/${encodeURIComponent(row.source)}/${encodeURIComponent(row.id)}/undo`),
    cancelHref, testid: `settings-undo-${row.id}`
  });
}

/**
 * Running (LIN-3890 outcome 6): with no way to take work, no Pause, Stop or Resume is offered, because
 * none can apply. The Runs state shows only when work can be taken or the workspace is halted. Periodic
 * reviews is one row: its state is the control, and changing it asks in place.
 *
 * LIN-4698: Running no longer says anything about who takes the work. Its Runner group and its "Last
 * poll" (which folded Simple Dispatcher and the Claude Code runner into one) moved to Taking work, where
 * each way has its own key and its own state. `canTakeWork` is the either-one rule run controls use.
 */
export function runningBody({
  urlKey, workspaceName = 'this workspace', isOwner = false, canTakeWork = false,
  haltMode = 'none', periodicals = false, error = null, changeRows = []
}) {
  const cancelHref = workspaceUrl(urlKey, '/settings/running');
  // No "Saved." bar (LIN-3890 outcome 4): the changed row shows its new state, and its Undo sits on it.
  const flash = error ? statusLine({ tone: 'bad', text: error, testid: 'settings-flash' }) : '';

  // Pause / stop / resume are a request whoever takes the work applies, so they are offered only when
  // something can apply them (or, once halted, the clear). LIN-3890 outcome 3: Runs is one row whose state
  // is the control; opening it shows the asks. The controls are one implementation shared with Dispatch
  // (lib/components/halt-controls.js); the owner gate stays here.
  const halted = haltMode !== 'none';
  const runsValue = HALT_VALUE[haltMode] || HALT_VALUE.none;
  let haltRows = '';
  if (isOwner && (canTakeWork || halted)) {
    haltRows = drillRow({
      label: 'Runs', value: runsValue, testid: 'settings-halt-state',
      bodyHtml: haltControls({
        presentation: 'ask', current: haltMode, action: workspaceUrl(urlKey, '/settings/running/halt'),
        only: canTakeWork ? null : ['resume']
      })
    });
  } else if (canTakeWork || halted) {
    haltRows = staticRow({ label: 'Runs', valueHtml: escapeHtml(runsValue), testid: 'settings-halt-state' })
      + (isOwner ? '' : staticRow({ label: 'Pause and stop', valueHtml: 'only the workspace owner', testid: 'settings-halt-owner-only' }));
  }
  const periodicalsRow = askInPlace({
    summary: 'Periodic reviews', value: periodicals ? 'On' : 'Off', valueTestid: 'settings-periodicals-state',
    willHappen: periodicals
      ? 'Periodic reviews stop appearing on Home for everyone in this workspace.'
      : 'Periodic reviews appear on Home for everyone in this workspace.',
    askWhy: true, tone: periodicals ? 'red' : 'teal', confirmLabel: periodicals ? 'Turn off' : 'Turn on',
    action: workspaceUrl(urlKey, '/settings/workspace-features'),
    fields: [['feature', 'periodicals'], ['enabled', periodicals ? 'false' : 'true']],
    cancelHref, testid: 'settings-toggle-periodicals'
  });
  const everyone = group({
    title: `For everyone in ${workspaceName}`,
    testid: 'settings-section-workspace-features',
    rowsHtml: `${haltRows}${periodicalsRow}${undoRowFor(changeRows, 'periodicals', { urlKey, isOwner, cancelHref })}${undoRowFor(changeRows, 'halt', { urlKey, isOwner, cancelHref })}`,
    note: 'Periodic reviews run by hand from Home, not on a schedule. Changes ask why.'
  });

  const links = group({
    title: 'Queue',
    rowsHtml: `${drillRow({ label: 'Queue and history', value: 'Dispatch', href: workspaceUrl(urlKey, '/dispatch'), testid: 'settings-link-dispatch' })}${drillRow({ label: 'What takes the work', value: 'Taking work', href: settingsAreaUrl(urlKey, 'taking-work'), testid: 'settings-link-taking-work' })}`
  });
  return `${flash}${everyone}${links}`;
}

// ---------------------------------------------------------------------------
// Agent access
// ---------------------------------------------------------------------------

function newKeyBody(urlKey) {
  return `
          <form class="settings-form settings-newkey-form" data-newkey-route="${escapeHtml(workspaceUrl(urlKey, '/api/proxy/tokens'))}" data-testid="settings-newkey-form">
            <label class="settings-ask-label">Name <input type="text" name="label" maxlength="100" class="settings-newkey-label" data-testid="settings-newkey-label" placeholder="What is it for?"></label>
            <label class="settings-ask-label"><input type="radio" name="scope" value="read" checked> Read</label>
            <label class="settings-ask-label"><input type="radio" name="scope" value="readWrite"> Read and update</label>
            <p class="settings-ask-text">It lasts ${KEY_LIFETIMES.handDays} days and is shown once. This is the one place to make a key by hand. A key that can start runs is only made by the workspace owner copying a prompt.</p>
            <button type="submit" class="btn--quiet settings-newkey-submit" data-testid="settings-newkey-submit">Create key</button>
            <p class="settings-newkey-secret" data-testid="settings-newkey-secret" hidden></p>
          </form>`;
}

/**
 * One group of short-lived keys (LIN-4699): its title says who made them, its one summary row
 * counts them and opens one `runKeyRow` per key (LIN-4690's list: a copy's row is its whole
 * lineage), and its note says how long every key in it lasts.
 */
function shortLivedGroup({ title, keys, note, testid, rowTestid, listTestid, cancelHref, now }) {
  const label = `${title} · ${keys.length}`;
  const row = keys.length
    ? drillRow({
      label, value: keys.length === 1 ? '1 key' : `${keys.length} keys`, testid: rowTestid,
      bodyHtml: `
          <div class="settings-run-keys" data-testid="${escapeHtml(listTestid)}">${keys.map(k => runKeyRow(k, { now, cancelHref })).join('')}
          </div>`
    })
    : staticRow({ label, valueHtml: 'none now', testid: rowTestid });
  return group({ title, testid, rowsHtml: row, note });
}

/**
 * Agent access (LIN-4699): every agent key, in three groups by who made it (`madeBy`,
 * lib/settings-keys.js): by hand, a copied prompt, a run. Each row is named in plain words
 * (lib/key-words.js) and says what the key can do; each group's note states the lifetimes of
 * every key in it, read from the mint constants. The sidebar counts the first group only
 * (`isHandAgentKey`, the same predicate). Simple Dispatcher and Claude Code runner keys are
 * not agent keys: they are listed, with their Revoke, under Taking work (LIN-4698).
 */
export function agentAccessBody({ urlKey, keys = [], workspaceName = 'this workspace', modelWrites = false, error = null, now = Date.now(), changeRows = [] }) {
  const selfHref = workspaceUrl(urlKey, '/settings/agent-access');
  const handKeys = keys.filter(isHandAgentKey);
  const agentKeys = keys.filter(k => !k.way);
  const copyKeys = agentKeys.filter(k => k.madeBy === 'copy');
  const runKeys = agentKeys.filter(k => k.madeBy === 'run');
  const list = handKeys.length
    ? handKeys.map(k => keyRow(k, { now, cancelHref: selfHref })).join('')
    : staticRow({ label: 'Keys', valueHtml: 'none yet', testid: 'settings-keys-empty' });
  const keysGroup = group({
    title: 'Made by hand',
    testid: 'settings-section-keys',
    rowsHtml: `${list}${drillRow({ label: 'New key', value: 'Read, or read and update', bodyHtml: newKeyBody(urlKey), testid: 'settings-newkey' })}`,
    note: GROUP_NOTES.hand
  });
  const copiesGroup = shortLivedGroup({
    title: 'Copied prompts', keys: copyKeys, note: GROUP_NOTES.copy, now, cancelHref: selfHref,
    testid: 'settings-section-copy-keys', rowTestid: 'settings-keys-copies', listTestid: 'settings-copy-keys'
  });
  const runsGroup = shortLivedGroup({
    title: 'Made for runs', keys: runKeys, note: GROUP_NOTES.run, now, cancelHref: selfHref,
    testid: 'settings-section-run-keys', rowTestid: 'settings-keys-runs', listTestid: 'settings-run-keys'
  });
  const links = group({
    title: 'Related',
    rowsHtml: `${drillRow({ label: 'Event log', value: 'Proxy', href: workspaceUrl(urlKey, '/proxy#events'), testid: 'settings-link-events' })}${drillRow({ label: 'Agent prompt', value: 'Proxy', href: workspaceUrl(urlKey, '/proxy'), testid: 'settings-link-agent-prompt' })}`
  });
  // LIN-3854: whether agents with a read-write proxy token may change model routing. For everyone,
  // so it asks why in place and is logged (no proxy endpoint can change it). One row: the state is
  // the control (LIN-3890 outcome 3).
  const cancelHref = workspaceUrl(urlKey, '/settings/agent-access');
  const flash = error ? statusLine({ tone: 'bad', text: error, testid: 'settings-flash' }) : '';
  const modelWritesGroup = group({
    title: `For everyone in ${workspaceName}`,
    testid: 'settings-section-agent-models',
    rowsHtml: `${askInPlace({
      summary: 'Agents can change models', value: modelWrites ? 'On' : 'Off', valueTestid: 'settings-modelRoutingProxyWrites-state',
      willHappen: modelWrites
        ? 'Agents with a read-write proxy token can only read the model table again.'
        : 'Agents with a read-write proxy token can change which model each job runs on, apply a preset or undo a change. Every change they make is logged and can be undone.',
      askWhy: true, tone: modelWrites ? 'red' : 'teal', confirmLabel: modelWrites ? 'Turn off' : 'Turn on',
      action: workspaceUrl(urlKey, '/settings/workspace-features'),
      fields: [['feature', 'modelRoutingProxyWrites'], ['enabled', modelWrites ? 'false' : 'true']],
      cancelHref, testid: 'settings-toggle-modelRoutingProxyWrites'
    })}${undoRowFor(changeRows, 'modelRoutingProxyWrites', { urlKey, isOwner: true, cancelHref })}`,
    note: 'Agents cannot change this switch. Any member can, and each change is logged.'
  });
  return `${flash}${keysGroup}${copiesGroup}${runsGroup}${modelWritesGroup}${links}`;
}

// ---------------------------------------------------------------------------
// Taking work (LIN-4698)
// ---------------------------------------------------------------------------

const DISPATCHER_DAYS = Math.round(DISPATCH_TOKEN_DEFAULT_TTL_SECONDS / 86400);
const RUNNER_BOOTSTRAP_HOURS = RUNNER_BOOTSTRAP_TTL_SECONDS / 3600;
const RUNNER_WORKING_HOURS = RUNNER_WORKING_TTL_SECONDS / 3600;

/** The "is it working?" row each section leads with: the way's state in words, and Check again. */
function wayStatusRow(way, { testid, href, now }) {
  const { text, tone } = wayStatus(way, (iso) => when(iso, now));
  const toneAttr = tone ? ` data-tone="${escapeHtml(tone)}"` : '';
  return staticRow({
    label: 'Working?',
    valueHtml: `<span class="settings-way-status" data-testid="${escapeHtml(testid)}"${toneAttr}>${escapeHtml(text)}</span>`,
    extraHtml: ` <a class="settings-check-again" href="${escapeHtml(href)}" data-testid="${escapeHtml(testid)}-check">Check again</a>`,
    testid: `${testid}-row`
  });
}

/**
 * The Simple Dispatcher mint, in place (the shape of the New key form): the key is shown once,
 * inline, with a copy button. It posts to the existing owner-only session route; the route,
 * not this form, refuses a member (403 GRANT_OWNER_ONLY). public/settings.js drives it.
 */
function dispatcherMintBody(urlKey) {
  return `
          <form class="settings-form settings-dispatcher-form" data-dispatcher-mint-route="${escapeHtml(workspaceUrl(urlKey, '/api/dispatch/tokens'))}" data-testid="settings-dispatcher-form">
            <label class="settings-ask-label">Name <input type="text" name="label" maxlength="50" class="settings-dispatcher-label" data-testid="settings-dispatcher-label" value="Simple Dispatcher" aria-label="Name for the Simple Dispatcher key"></label>
            <p class="settings-ask-text">It lasts ${DISPATCHER_DAYS} days and is shown once. It goes in Simple Dispatcher’s <code>workspaces.json</code>, as this workspace’s <code>token</code>.</p>
            <button type="submit" class="btn--quiet settings-dispatcher-submit" data-testid="settings-dispatcher-submit" aria-label="Make a Simple Dispatcher key">Make the key</button>
            <div class="settings-dispatcher-secret" data-testid="settings-dispatcher-secret" hidden>
              <p class="settings-ask-text">Copy this now, it is shown once:</p>
              <code class="settings-dispatcher-token" data-testid="settings-dispatcher-token"></code>
              <button type="button" class="btn--quiet settings-dispatcher-copy" data-testid="settings-dispatcher-copy" aria-label="Copy the Simple Dispatcher key">copy</button>
            </div>
          </form>`;
}

/**
 * Taking work (LIN-4698): the two ways Harbour's queued work gets taken, each set up on its own
 * and apart from agent keys. Each section says what it is, what you need and where to get it,
 * lists its keys with Revoke (the same key row as Agent access), and whether it is working.
 *
 *   - Simple Dispatcher: its long-lived key is made here.
 *   - The Claude Code runner: its short-lived key is made on /runner, from the pasted prompt.
 *
 * `takingWork` is `takingWorkOf` (lib/taking-work.js); `keys` is the one key list, of which
 * this area shows the rows whose `way` is set. A member sees the state and the keys, and no
 * mint or Revoke (each route still enforces owner-only).
 */
export function takingWorkBody({ urlKey, keys = [], takingWork = null, isOwner = false, error = null, now = Date.now() }) {
  const flash = error ? statusLine({ tone: 'bad', text: error, testid: 'settings-flash' }) : '';
  const self = settingsAreaUrl(urlKey, 'taking-work');
  const tw = takingWork || { dispatcher: { state: 'none' }, runner: { state: 'none' } };
  const rowsFor = (way, testid) => keys.filter(k => k.way === way)
    .map(k => keyRow(k, { now, cancelHref: self, testid }))
    .join('');

  const dispatcherKeys = rowsFor('dispatcher', 'settings-dispatcher-key');
  const dispatcherMint = isOwner
    ? drillRow({ label: 'New Simple Dispatcher key', value: `lasts ${DISPATCHER_DAYS} days`, bodyHtml: dispatcherMintBody(urlKey), testid: 'settings-dispatcher-new' })
    : staticRow({ label: 'New Simple Dispatcher key', valueHtml: 'only the workspace owner', testid: 'settings-dispatcher-owner-only' });
  const dispatcher = group({
    title: 'Simple Dispatcher',
    testid: 'settings-section-dispatcher',
    rowsHtml: `
      <p class="settings-ask-text settings-way-about" data-testid="settings-dispatcher-about">A program on your machine that polls Harbour for queued work and starts a Claude Code session for each item. It needs a Simple Dispatcher key, made here.</p>${wayStatusRow(tw.dispatcher, { testid: 'settings-dispatcher-status', href: self, now })}${dispatcherKeys}${dispatcherMint}`,
    note: `Working means Simple Dispatcher called Harbour with its key in the last ${Math.round(NOBODY_LISTENING_MS / 60000)} minutes.`
  });

  const runnerKeys = rowsFor('runner', 'settings-runner-key');
  const runnerSetup = isOwner
    ? actionRow({ label: 'Set up the runner', href: workspaceUrl(urlKey, '/runner'), testid: 'settings-runner-setup', note: `Its key is made there, from a prompt you paste into Claude Code within ${RUNNER_BOOTSTRAP_HOURS}h.` })
    : staticRow({ label: 'Set up the runner', valueHtml: 'only the workspace owner', testid: 'settings-runner-owner-only' });
  const runner = group({
    title: 'Claude Code runner',
    testid: 'settings-section-runner-way',
    rowsHtml: `
      <p class="settings-ask-text settings-way-about" data-testid="settings-runner-about">Your own Claude Code session takes the work, with no Simple Dispatcher. It needs a Claude Code runner key, which lasts ${RUNNER_WORKING_HOURS}h and is made on the runner page.</p>${wayStatusRow(tw.runner, { testid: 'settings-runner-status', href: self, now })}${runnerKeys}${runnerSetup}`,
    note: 'Last used is the key’s last call to Harbour, not a heartbeat. An experiment.'
  });

  return `${flash}${dispatcher}${runner}`;
}

// ---------------------------------------------------------------------------
// Change log
// ---------------------------------------------------------------------------

// Who made the change, as the viewer reads it (LIN-3890): "You" for their own
// change; a proxy change carries "via an agent key" (the key's creator is the
// actor, so "You, via an agent key" when the viewer minted that key), and a
// creator with no display name reads "via an agent key" alone. The account id
// is compared here and never written into the markup.
export function actorLabel(row, viewerAccountId) {
  const mine = Boolean(viewerAccountId) && row.actorId === viewerAccountId;
  if (row.actorVia === 'proxy') {
    if (mine) return 'You, via an agent key';
    return row.actorName === UNNAMED_MEMBER ? 'via an agent key' : `${row.actorName}, via an agent key`;
  }
  return mine ? 'You' : row.actorName;
}

function changeRow(row, { urlKey, isOwner, viewerAccountId, now }) {
  const meta = `${actorLabel(row, viewerAccountId)} · ${when(row.at, now)}${row.reason ? ` · “${row.reason}”` : ''}`;
  // A model change names what it changed, in the words the Models log uses (LIN-3952); the summary is the fallback.
  const label = row.source === 'model' && row.changes?.length ? modelChangeLines(row.changes).join('; ') : row.summary;
  const base = {
    label, note: meta, className: 'settings-change-row',
    testid: `settings-change-${row.source}`, attrs: ` data-change-id="${escapeHtml(row.id)}"`
  };
  if (row.kind === 'undo') return staticRow({ ...base, valueHtml: 'undo' });
  if (row.undone) return staticRow({ ...base, valueHtml: 'undone' });
  if (!row.undoable) return staticRow(base);
  if (OWNER_ONLY_SETTINGS.includes(row.setting) && !isOwner) {
    return staticRow({ ...base, valueHtml: '<span data-testid="settings-change-owner-only">Only the owner can undo this</span>' });
  }
  // The Undo is an ask on its own row, after the change it undoes; its summary names the change.
  return staticRow(base) + askInPlace({
    summary: `Undo: ${row.summary}`, askWhy: true, tone: 'teal', confirmLabel: 'Undo this change',
    willHappen: 'This puts the setting back as it was before this change, and is logged as a new entry. It is refused if the setting has changed since.',
    action: workspaceUrl(urlKey, `/settings/change-log/${encodeURIComponent(row.source)}/${encodeURIComponent(row.id)}/undo`),
    testid: `settings-undo-${row.id}`
  });
}

export function changeLogBody({ urlKey, rows = [], isOwner = false, viewerAccountId = null, error = null, now = Date.now() }) {
  // No "Change undone." bar (LIN-3890 outcome 4): the undo entry at the top of the log is the confirmation.
  const flash = error ? statusLine({ tone: 'bad', text: error, testid: 'settings-flash' }) : '';
  const body = rows.length
    ? rows.map(r => changeRow(r, { urlKey, isOwner, viewerAccountId, now })).join('')
    : staticRow({ label: 'Changes', valueHtml: 'none yet', testid: 'settings-change-empty' });
  return `${flash}${group({
    title: 'Changes made for everyone',
    testid: 'settings-section-change-log',
    rowsHtml: body,
    note: 'Changes for everyone, newest first. Keys and sources are not logged.'
  })}`;
}
