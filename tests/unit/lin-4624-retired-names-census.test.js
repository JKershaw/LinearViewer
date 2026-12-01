// LIN-4624 (R1 of LIN-4617): the retired-names census. Harbour's code uses the new names (docs/architecture/runs-and-steps.md):
// no tracked file of the code Harbour runs names an old one outside the allowlist. The old names are the plan's rename
// table (plan-c7b596d2): the stored keys `rootItemId`, `sessionGroupId`, `runRecordId` and the `lineage*` step values,
// and the retired module and function names.
//
// LIN-4627 (R4): the window is over. lib/wire-names.js (the alias helpers, STORED_KEYS and the inbound table) and the
// runner kit's ledger accessor are deleted; the old names are refused 422 by one table, lib/retired-wire-names.js, which
// is the code-side twin of the glossary and so must spell them; the stored-key migration renames them, so it must too.
//
// What it does not cover, and why:
//   - a row's `sessionId` (now `reportsTo`): the word also names the request session, an agent's own session and the
//     run page's id, so it cannot be told apart by spelling.
//   - the records layer's `run` (now `pass`): the same, it is an ordinary word.
//   - tests, fixtures, docs and scripts: LIN-4627's next change widens this census to every tracked file (question-f33db76e
//     asks which frozen material is left out); this change keeps the scope R1 set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

export const RETIRED = [
  'rootItemId', 'sessionGroupId', 'runRecordId',
  'lineageStatus', 'lineageCompletedAt', 'lineageFeedbackCount', 'lineageBasis', 'lineageStatusBasis',
  'deriveLineageFields', '_buildSessions', 'getSessionsForWorkspace', 'getSessionsForIssue', 'getSessionsFor',
  'lineage-membership', 'dispatch-lineage-status', 'dispatch-lineage',
  // LIN-4627 (R4): the window's exports, deleted with lib/wire-names.js and its count store (the area lesson: a census
  // holds only the words each piece remembers to add, so the deleted exports join it).
  'wire-names', 'wire-name-uses-store', 'acceptWireNames', 'acceptWireValue', 'WIRE_NAME_CONFLICT', 'wireNameConflictMessage',
  'INBOUND_NAMES', 'INBOUND_VALUES', 'setOldNameRecorder', 'oldNameUseKey', 'createWireNameUsesStore',
  'stepIdOf', 'reportsToOf', 'runIdOf', 'passIdOf', 'stepValueOf', 'recordStepOf', 'recordPassOf', 'stepIdOfRow',
  'withOldNames', 'withNewNames', 'withBothNames', 'withOldRecordNames', 'withBothRecordNames',
  'STORED_KEYS', 'STORED_KINDS', 'PASS_KINDS', 'OLD_NAMES', 'OLD_RECORD_NAMES', 'RECORD_KEYS', 'storedKindOf',
  // LIN-4627 (finding-74c5a69c): the reports-to validator and its limits under their old names (now validateReportsTo,
  // MAX_REPORTS_TO_LENGTH, RESERVED_REPORTS_TO).
  'validateSessionId', 'MAX_SESSION_ID_LENGTH', 'RESERVED_SESSION_ID'
];

/** Files allowed to spell an old name, each with its reason. */
const ALLOWED = new Map([
  // LIN-4627 (R4): each old name is refused 422 naming its replacement, so the refusal table names each one.
  ['lib/retired-wire-names.js', 'the refusal table: each retired name and the name that replaced it, for the 422'],
  // LIN-4626 (R3): the migration renames the old keys, so it must name them; the plan keeps it on the allowlist.
  ['lib/stored-key-migration.js', 'the stored-key migration (R3): its rename table names each old key it renames']
]);

const pattern = new RegExp(`(?<![\\w-])(${RETIRED.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`, 'g');

export function retiredNameHits() {
  const files = execFileSync('git', ['ls-files', '--', 'lib', 'routes', 'public', 'server.js'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter((f) => f && !ALLOWED.has(f) && /\.(m?js|json|html|css|txt)$/.test(f));
  const hits = [];
  for (const file of files) {
    const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(pattern)) hits.push(`${file}:${i + 1} ${m[1]}`);
    });
  }
  return hits;
}

test('LIN-4624: no file of the code Harbour runs names a retired name outside the allowlist', () => {
  const hits = retiredNameHits();
  assert.deepEqual(hits, [], `${hits.length} retired names; use the new name (docs/architecture/runs-and-steps.md):\n${hits.join('\n')}`);
});

test('LIN-4624: every allowlisted file exists and still needs its place', () => {
  const tracked = new Set(execFileSync('git', ['ls-files', '--', ...ALLOWED.keys()], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean));
  for (const [file, why] of ALLOWED) {
    assert.ok(tracked.has(file), `${file} is allowlisted (${why}) but not tracked`);
    assert.match(readFileSync(join(ROOT, file), 'utf8'), new RegExp(pattern.source), `${file} no longer names a retired name: drop it from the allowlist`);
  }
});
