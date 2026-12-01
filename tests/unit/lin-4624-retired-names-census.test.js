// LIN-4624 (R1 of LIN-4617): the retired-names census. Harbour's code uses the new names (docs/architecture/runs-and-steps.md):
// no tracked file of the code Harbour runs names an old one outside the allowlist. The old names are the plan's rename
// table (plan-c7b596d2): the stored keys `rootItemId`, `sessionGroupId`, `runRecordId` and the `lineage*` step values,
// and the retired module and function names. During the window the old keys are still written and queried, through
// one table (`STORED_KEYS` in lib/wire-names.js), so the alias file is the one place they are spelled.
//
// What it does not cover, and why:
//   - a row's `sessionId` (now `reportsTo`): the word also names the request session, an agent's own session and the
//     run page's id, so it cannot be told apart by spelling. Row reads go through `reportsToOf` (lib/wire-names.js).
//   - the records layer's `run` (now `pass`): the same, it is an ordinary word. Reads go through `recordPassOf` and
//     `isPassKind`.
//   - tests and fixtures: during the window they must carry the old shape, to prove old rows still read.
//   - docs/ (frozen research and plans record what was true when written) and scripts/ (one-off data scripts that read
//     production documents, which carry the old keys until R3). R4 widens this census to them, with the glossary and the
//     migration as the only allowlist.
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
  'lineage-membership', 'dispatch-lineage-status', 'dispatch-lineage'
];

/** Files allowed to spell an old name, each with its reason. */
const ALLOWED = new Map([
  ['lib/wire-names.js', 'the alias file: STORED_KEYS, the alias helpers and the inbound-names table spell each old name once'],
  // The runner kit's own alias: its ledger on a user's machine holds rows an earlier kit wrote under the old step name,
  // read by one accessor (`stepIdOfRow`) until R4; the kit writes only `stepId`.
  ['lib/runner-kit/runner.mjs', 'the runner kit\'s ledger accessor (stepIdOfRow) reads rows an earlier kit wrote, until R4'],
  // LIN-4626 (R3): the migration renames the old keys, so it must name them; it keeps its own table, because STORED_KEYS
  // flips to the new names. The plan keeps it on the allowlist when R4 empties the rest.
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

test('LIN-4624: no file of the code Harbour runs names a retired name outside the alias file', () => {
  const hits = retiredNameHits();
  assert.deepEqual(hits, [], `${hits.length} retired names; use the new name, an alias helper or STORED_KEYS (lib/wire-names.js):\n${hits.join('\n')}`);
});

test('LIN-4624: every allowlisted file exists and still needs its place', () => {
  const tracked = new Set(execFileSync('git', ['ls-files', '--', ...ALLOWED.keys()], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean));
  for (const [file, why] of ALLOWED) {
    assert.ok(tracked.has(file), `${file} is allowlisted (${why}) but not tracked`);
    assert.match(readFileSync(join(ROOT, file), 'utf8'), new RegExp(pattern.source), `${file} no longer names a retired name: drop it from the allowlist`);
  }
});
