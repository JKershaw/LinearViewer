// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4620 (P1 of LIN-4617): the marker-import census.
 *
 * Whether a step or run has finished is decided by one rule (`docs/architecture/runs-and-steps.md`). Any
 * private derivation of it, whatever it is named, has to read the status markers, so it has to import a
 * marker parser from `lib/dispatch-terminal.js`. This census fails when a production module imports one of
 * those parsers without being listed below, or imports a parser its entry does not list.
 *
 * The allowlist is a ratchet. P1 took it from the imports at HEAD (an acorn parse of every tracked file, not a
 * guess); P2 to P4 shrank it as each consumer moved onto the rule. It now holds only the rule's owner
 * (`lib/step-state.js`) and the event and measurement owners, each with its reason: they read a marker as an event or
 * a measure, never to decide whether a step or run has finished. An entry that no longer imports what it lists fails
 * too, so the list can only shrink to fit.
 *
 * Scope: tracked `.js`/`.mjs`/`.cjs` files outside `tests/` and `experiments/`. Tests read the parsers to pin
 * them. `experiments/` holds frozen replay copies of old modules (some import absolute `file://` snapshot
 * paths); they are research records, not shipped code.
 *
 * Not governed: the exports of `lib/dispatch-terminal.js` that read no status marker (`NOT_MARKER_PARSERS`).
 * Every other export is a marker parser, a new one included, so the census is closed by default.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4620-marker-import-census.test.js
 */
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import * as terminal from '../../lib/dispatch-terminal.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const TARGET = 'lib/dispatch-terminal.js';

/** Exports that read no status marker, each with its reason. Everything else the module exports is governed. */
const NOT_MARKER_PARSERS = Object.freeze({
  NEVER_RAN: 'a stored-status constant (the two archive statuses of a row that never ran), owned here by LIN-4455',
  closedProjection: 'the wire projection of a closed stamp ({closedAt, closedReason}); reads no feedback',
  reportLinesOf: 'the text after a report line, for the PR a session names; decides no status',
  runOwnFeedback: 'filters entries by kind (who speaks for the run); reads no marker'
});

/** The owner: the module that holds the rule (`lib/step-state.js`, renamed from the lineage-status module by LIN-4620). It stays. */
const OWNERS = Object.freeze({
  'lib/step-state.js': ['deriveCompletedAt', 'deriveWireStatus', 'feedbackWithHarvestedAbort', 'harvestAbortedTargets', 'isResumeEntry', 'isStatusBearingEntry', 'mergeLineageFeedback', 'terminalStatusOf', 'wakeMarkerOf']
});

/**
 * LIN-4623 (P4) closes the census to two kinds of entry, each with its recorded reason (the third test below fails on an
 * entry with neither). Moved onto the rule by P4, so no longer here: lib/follow-up-dispatch.js, lib/observer-sweep.js,
 * scripts/fossil-pass-lin2633.js, lib/step-groups.js, lib/effort-readout.js, lib/run-records.js,
 * lib/liveness-alarm-sweep.js, lib/account-erasure.js, lib/periodical-runs.js, ci-wake-sweep's `isLiveParkedWaiter`,
 * run-liveness's three marker reads, and routes/proxy.js (its imports were dead). Moved by P4's deletion beat, once P2
 * and P3 had merged: lib/pipeline-loops.js (the per-row classification and the abort harvest are deleted),
 * lib/run-loop-state.js (its per-row rule is deleted; it reads the step), lib/run-liveness.js (it reads the step),
 * lib/recent-runs.js (each stage run reads its step), routes/dispatch.js's transcript-watch face (it reads the step view)
 * and task-page-loader's `derivePendingPark` (the step's `parked`). P2 had already taken lib/live-console.js off, and P3
 * routes/dashboard-feed.js, public/runs.js and public/observation.js.
 *
 * EVENT_OWNERS: modules that read a status marker as an EVENT (the entry just posted, a wait's text, the end of a written
 * record) or as a MEASUREMENT of the raw evidence, never to decide whether a step or run has finished. Deciding that is
 * the rule's; reading the marker that triggers a write, or measuring what was posted, is not.
 */
const EVENT_OWNERS = Object.freeze({
  'lib/dispatch-store.js': { names: ['deriveTerminalStatus', 'findWakeEvent', 'hasTerminalMarker', 'isLineageClosingTerminal', 'mergeLineageFeedback', 'noOwnTerminalMarkerFilter'],
    why: 'the write path: the wake decision, the closers and the duplicate guard react to the entry just posted, and the per-row feedback count (mergeLineageFeedback) is the stored count the rule keeps' },
  'lib/dispatch-wake.js': { names: ['findTerminalFeedback', 'findWakeEvent', 'isWaitingWakeMarker'],
    why: 'the wake pair (_planWake/_deliverWake, LIN-4373): decides whether the entry just posted wakes a parent, an event, not a state' },
  'lib/lineage-closure.js': { names: ['isLineageClosingTerminal', 'isOwnTerminalEntry'],
    why: 'the lineage closers: a closing [done] just posted closes the rows it hands on; reacts to the event, writes the stamp the rule then reads' },
  'lib/dispatch-leftover.js': { names: ['deriveTerminalStatus'],
    why: 'the leftover decision on a build\'s [done] just posted (LIN-4383): an event trigger' },
  'lib/dispatch-leftover-hook.js': { names: ['deriveTerminalStatus', 'findWakeEvent'],
    why: 'the leftover wake hook: rewords the wake for the entry just posted and quotes the build\'s own outcome line; an event' },
  'lib/digest-feedback.js': { names: ['findTerminalFeedback', 'findWakeEvent', 'isWaitingWakeMarker'],
    why: 'the digest writer: stores each row\'s own facts (feedbackDigest) for the lean reads and the KPI projection; per-row facts, not the step\'s state' },
  'lib/session-telemetry.js': { names: ['deriveCompletedAt', 'findTerminalFeedback'],
    why: 'the telemetry builder behind the digest: a row\'s runtime (dispatch to its own end entry) is a measurement of the row' },
  'lib/kpi-stats.js': { names: ['__internal'],
    why: 'the KPI aggregation projects the terminal entry with the shared regex (a query cannot call JS), the input the rule\'s stale-row fallback reads (lib/step-groups.js)' },
  'lib/cost-read.js': { names: ['deriveCompletedAt', 'mergeLineageFeedback'],
    why: 'measurement: a lineage\'s duration ends at its end entry\'s time, frozen in the cost-replay goldens (LIN-4519, LIN-4404); the outcome itself is the rule\'s (outcomes from groupDispatchLineages)' },
  'lib/wall-clock-summary.js': { names: ['deriveCompletedAt'],
    why: 'measurement: a step\'s wall-clock span falls back to its end entry\'s time when no completedAt was carried; it times, it does not decide' },
  'lib/ci-wake-sweep.js': { names: ['derivePendingPark', 'mergeLineageFeedback'],
    why: 'reads the TEXT of the [pending] wait (the PR a worker parked on); whether it is parked is the rule\'s (isParkedWaiter)' },
  'lib/liveness-detectors.js': { names: ['findWakeEvent', 'isWakeEvent', 'wakeMarkerOf'],
    why: 'the wait-for graph: a wait\'s text, its start and the activity around it; whether a lineage ended or is parked is the rule\'s (stepAt)' },
  'lib/observer-efficacy-signal.js': { names: ['deriveLifecycleStatus', 'isWaitingWakeMarker', 'wakeMarkerOf'],
    why: 'measurement: the time a person took to answer a [blocked] wake, deliberately not stamp-aware (a close is not an answer, LIN-3364)' },
  'lib/pipeline-churn.js': { names: ['wakeMarkerOf'],
    why: 'measurement: counts ruling and wait events in a lineage\'s feedback (scripts/pipeline-churn.mjs)' },
  'routes/dispatch.js': { names: ['deriveTerminalStatus'],
    why: 'the credential re-mint gate (LIN-3364): refused once this row posted its own end, an event on the row (a runner that ended its own session gets no new credential); the transcript watch\'s face reads the step view (LIN-4623)' },
  'lib/run-view.js': { names: ['wakeMarkerOf'],
    why: 'dates the run page\'s waiting clock: when the step\'s `[blocked]` was posted and by which delivery, an event; whether the step waits is the rule\'s (`stepStatesOf`, LIN-4622)' },
  'lib/task-page-loader.js': { names: ['WAKE_FEEDBACK_REGEX', 'findWakeEvent', 'isWaitingWakeMarker'],
    why: 'picks which line a task-page session shows: the text of its last wake event with the marker stripped (an event\'s text), hidden once the step has moved on; the session\'s state is the rule\'s (`attemptStateOf`)' },
  'scripts/false-live-rows.js': { names: ['isLineageClosingTerminal'],
    why: 'an audit instrument: measures posts after a row\'s own end and checks closer stamps against the evidence they cite' },
  'scripts/lin3014/lib/equivalence-core.mjs': { names: ['feedbackWithHarvestedAbort', 'findTerminalFeedback'],
    why: 'a research replay (LIN-3014) of the lean and non-lean derivations, run by hand; it compares, it decides nothing shown' },
  'scripts/stability-measures-seat.mjs': { names: ['isWaitingWakeMarker', 'wakeMarkerOf'],
    why: 'measurement: the stability readings count waits posted (docs/reviews/stability-measures/README.md)' }
});

/**
 * WAITING: modules still reading markers until a named piece moves them. LIN-4623's deletion beat emptied it, so the
 * allowlist holds only the rule's owner (OWNERS) and the event and measurement owners, each with its reason
 * (EVENT_OWNERS). It stays as the place a future exception would have to be named; the fourth test below fails while it
 * holds anything.
 */
const WAITING = Object.freeze({});

const TODAY = Object.freeze(Object.fromEntries([...Object.entries(EVENT_OWNERS), ...Object.entries(WAITING)].map(([f, e]) => [f, e.names])));

const ALLOWLIST = { ...OWNERS, ...TODAY };
const MARKER_PARSERS = new Set(Object.keys(terminal).filter(name => !(name in NOT_MARKER_PARSERS)));

/**
 * The names `src` (at repo path `file`) imports from `lib/dispatch-terminal.js`: static imports, re-exports,
 * a namespace import or `export *` (reported as `*`, which takes every parser) and a dynamic `import()` of it
 * (`*` too). Pure; throws on a file acorn cannot parse, so nothing is skipped silently.
 */
function terminalImportsOf(file, src) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const isTarget = (spec) => typeof spec === 'string' && spec.startsWith('.')
    && relative(REPO, resolve(dirname(join(REPO, file)), spec)).split('\\').join('/') === TARGET;
  const names = new Set();
  walk.full(ast, (node) => {
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source && isTarget(node.source.value)) {
      if (node.type === 'ExportAllDeclaration') names.add('*');
      for (const s of node.specifiers || []) {
        if (s.type === 'ImportNamespaceSpecifier' || s.type === 'ImportDefaultSpecifier') names.add('*');
        else {
          const imported = node.type === 'ExportNamedDeclaration' ? s.local : s.imported;
          names.add(imported.name ?? imported.value);
        }
      }
    }
    if (node.type === 'ImportExpression' && node.source.type === 'Literal' && isTarget(node.source.value)) names.add('*');
  });
  return names;
}

/** The governed names each production file imports, from the tracked tree. */
function governedImportsByFile() {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' })
    .split('\n')
    .filter(f => /\.(m?js|cjs)$/.test(f) && !f.startsWith('tests/') && !f.startsWith('experiments/') && f !== TARGET);
  const out = new Map();
  for (const file of files) {
    let src;
    try { src = readFileSync(join(REPO, file), 'utf8'); } catch { continue; } // deleted but still in the index
    if (!src.includes('dispatch-terminal')) continue;
    const governed = [...terminalImportsOf(file, src)].filter(n => n === '*' || MARKER_PARSERS.has(n)).sort();
    if (governed.length) out.set(file, governed);
  }
  return out;
}

test('every export of lib/dispatch-terminal.js is a marker parser unless it is listed, with a reason, as not one', () => {
  for (const name of Object.keys(NOT_MARKER_PARSERS)) assert.ok(name in terminal, `${name} is still exported`);
  for (const name of ['deriveWireStatus', 'deriveTerminalStatus', 'isStatusBearingEntry']) assert.ok(MARKER_PARSERS.has(name), name);
});

test('no production module imports a marker parser unless the allowlist names it and that parser', () => {
  const strays = [];
  for (const [file, names] of governedImportsByFile()) {
    const allowed = new Set(ALLOWLIST[file] || []);
    const extra = names.filter(n => !allowed.has(n));
    if (extra.length) strays.push(`${file}: ${extra.join(', ')}`);
  }
  assert.deepEqual(strays, [], 'a module reads the status markers outside the step-state rule. Read the rule (docs/architecture/runs-and-steps.md) instead of a parser; the allowlist only shrinks');
});

test('the allowlist is exact: every entry still imports every name it lists (it only shrinks)', () => {
  const actual = governedImportsByFile();
  const stale = [];
  for (const [file, names] of Object.entries(ALLOWLIST)) {
    const have = new Set(actual.get(file) || []);
    const gone = names.filter(n => !have.has(n));
    if (gone.length) stale.push(`${file}: ${gone.join(', ')}`);
  }
  assert.deepEqual(stale, [], 'remove these from the allowlist: the module no longer imports them');
});

test('LIN-4623: every allowlisted module outside the rule\'s owner has a recorded reason, or names the piece it waits on', () => {
  for (const [file, e] of Object.entries(EVENT_OWNERS)) assert.ok(typeof e.why === 'string' && e.why.length > 20, `${file}: an owner needs its reason`);
  for (const [file, e] of Object.entries(WAITING)) assert.match(e.on, /LIN-462[1-3]|finding-[0-9a-f]{8}/, `${file}: names the piece (or the open finding) it waits on`);
  for (const file of Object.keys(EVENT_OWNERS)) assert.ok(!(file in WAITING), `${file} is either an owner or waiting, never both`);
});

test('LIN-4623: the allowlist holds only the owner modules: nothing waits', () => {
  assert.deepEqual(Object.keys(WAITING), [], 'move each onto the step-state rule, or record it as an owner with its reason');
});

test('the scanner sees every import form (multi-line, aliased, re-export, namespace, export *, dynamic)', () => {
  const file = 'lib/some-new-reader.js';
  const src = [
    "import {\n  deriveWireStatus,\n  NEVER_RAN as never\n} from './dispatch-terminal.js';",
    "export { deriveTerminalStatus as dt } from './dispatch-terminal.js';",
    "import * as t from './dispatch-terminal.js';",
    "export * from './dispatch-terminal.js';",
    "const m = await import('./dispatch-terminal.js');",
    "import { other } from './dispatch-terminal-notes.js';",
    "import { deriveWireStatus as x } from '../lib/dispatch-terminal.js';"
  ].join('\n');
  assert.deepEqual([...terminalImportsOf(file, src)].sort(), ['*', 'NEVER_RAN', 'deriveTerminalStatus', 'deriveWireStatus']);
  assert.deepEqual([...terminalImportsOf('routes/x.js', "import { isStatusBearingEntry } from '../lib/dispatch-terminal.js';")], ['isStatusBearingEntry']);
});
