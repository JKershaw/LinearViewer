/**
 * LIN-4620 (P1 of LIN-4617): the marker-import census.
 *
 * Whether a step or run has finished is decided by one rule (`docs/architecture/runs-and-steps.md`). Any
 * private derivation of it, whatever it is named, has to read the status markers, so it has to import a
 * marker parser from `lib/dispatch-terminal.js`. This census fails when a production module imports one of
 * those parsers without being listed below, or imports a parser its entry does not list.
 *
 * The allowlist is a ratchet. P1 took it from the imports at HEAD (an acorn parse of every tracked file, not a
 * guess); P2 to P4 shrink it as each consumer moves onto the rule, and the task closes with only the owner
 * module left. An entry that no longer imports what it lists fails too, so the list can only shrink to fit.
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

/** The owner: the module that holds the rule (`lib/step-state.js`, renamed from `lib/dispatch-lineage-status.js` by LIN-4620). It stays. */
const OWNERS = Object.freeze({
  'lib/step-state.js': ['deriveCompletedAt', 'deriveWireStatus', 'feedbackWithHarvestedAbort', 'findWakeEvent', 'harvestAbortedTargets', 'isResumeEntry', 'isStatusBearingEntry', 'mergeLineageFeedback', 'terminalStatusOf', 'wakeMarkerOf']
});

/**
 * Today's other importers (HEAD a5f7b7944), each with exactly the governed names it imports. P2 to P4 shrink this (P3: LIN-4622).
 * P2 (LIN-4621) removed `lib/live-console.js`: its lanes, events and timeline read the step state.
 */
const TODAY = Object.freeze({
  'lib/account-erasure.js': ['harvestAbortedTargets', 'noOwnTerminalMarkerFilter'],
  'lib/ci-wake-sweep.js': ['derivePendingPark', 'isLiveParkedWaiter', 'mergeLineageFeedback'],
  'lib/cost-read.js': ['deriveCompletedAt', 'mergeLineageFeedback'],
  'lib/digest-feedback.js': ['findTerminalFeedback', 'findWakeEvent', 'isWaitingWakeMarker'],
  'lib/dispatch-leftover-hook.js': ['deriveTerminalStatus', 'findWakeEvent'],
  'lib/dispatch-leftover.js': ['deriveTerminalStatus'],
  'lib/dispatch-lineage.js': ['feedbackWithHarvestedAbort', 'findTerminalFeedback', 'harvestAbortedTargets'],
  'lib/dispatch-store.js': ['deriveTerminalStatus', 'findWakeEvent', 'hasTerminalMarker', 'isLineageClosingTerminal', 'mergeLineageFeedback', 'noOwnTerminalMarkerFilter'],
  'lib/dispatch-wake.js': ['findTerminalFeedback', 'findWakeEvent', 'isWaitingWakeMarker'],
  'lib/effort-readout.js': ['deriveCompletedAt', 'deriveWireStatus', 'feedbackWithHarvestedAbort', 'harvestAbortedTargets', 'mergeLineageFeedback'],
  'lib/follow-up-dispatch.js': ['isRowClosed'],
  'lib/kpi-stats.js': ['__internal'],
  'lib/lineage-closure.js': ['isLineageClosingTerminal', 'isOwnTerminalEntry'],
  'lib/liveness-alarm-sweep.js': ['isLiveParkedWaiter'],
  'lib/liveness-detectors.js': ['findWakeEvent', 'isWakeEvent', 'wakeMarkerOf'],
  'lib/observer-efficacy-signal.js': ['deriveLifecycleStatus', 'isWaitingWakeMarker', 'wakeMarkerOf'],
  'lib/observer-sweep.js': ['isWaitingWakeMarker'],
  'lib/periodical-runs.js': ['deriveTerminalStatus'],
  'lib/pipeline-churn.js': ['wakeMarkerOf'],
  'lib/pipeline-loops.js': ['deriveCompletedAt', 'feedbackWithHarvestedAbort', 'harvestAbortedTargets'],
  'lib/recent-runs.js': ['deriveCompletedAt', 'derivePendingPark', 'deriveWireStatus', 'feedbackWithHarvestedAbort', 'harvestAbortedTargets'],
  'lib/run-liveness.js': ['deriveBlockedStatus', 'deriveCompletedAt', 'deriveTerminalStatus', 'isRowClosed', 'isWaitingWakeMarker'],
  'lib/run-loop-state.js': ['deriveCompletedAt', 'deriveTerminalStatus', 'findWakeEvent', 'isRowClosed', 'isWaitingWakeMarker'],
  'lib/run-records.js': ['deriveTerminalStatus'],
  // LIN-4622 (P3): the run page reads the rule; only `wakeMarkerOf` stays, to date the waiting clock (when it asked).
  'lib/run-view.js': ['wakeMarkerOf'],
  'lib/session-telemetry.js': ['deriveCompletedAt', 'findTerminalFeedback'],
  // LIN-4622 (P3): a session's state is the rule's (`sessionStateOf`); the rest picks which line a session shows.
  'lib/task-page-loader.js': ['WAKE_FEEDBACK_REGEX', 'derivePendingPark', 'findWakeEvent', 'isWaitingWakeMarker'],
  'lib/wall-clock-summary.js': ['deriveCompletedAt'],
  'routes/dispatch.js': ['deriveCompletedAt', 'deriveTerminalStatus'],
  'routes/proxy.js': ['deriveCompletedAt', 'deriveLifecycleStatus', 'deriveTerminalStatus', 'feedbackWithHarvestedAbort', 'harvestAbortedTargets', 'mergeLineageFeedback'],
  'scripts/false-live-rows.js': ['isLineageClosingTerminal'],
  'scripts/fossil-pass-lin2633.js': ['deriveTerminalStatus'],
  'scripts/lin3014/lib/equivalence-core.mjs': ['feedbackWithHarvestedAbort', 'findTerminalFeedback'],
  'scripts/stability-measures-seat.mjs': ['isWaitingWakeMarker', 'wakeMarkerOf']
});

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
