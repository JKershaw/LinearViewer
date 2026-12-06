// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-3729: pin the code-shape area map for files that a name pattern in
// the area registry used to misfile. First matching area wins. The registry is docs/areas/areas.json
// since LIN-4371 (it was scripts/code-shape/areas.json).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { areaNameOf as areaOf, ROOT } from './helpers/area-registry.js';

describe('code-shape area map placement (LIN-3729)', () => {
  // LIN-4201: the cost code gets a real area. The one read, the snapshot fold, the lineage membership and the request-record vocabulary
  // sit in Runs & dispatch beside the request-usage modules (the record fold and the loader); without their names they fell
  // through to the catch-all `^lib/` in "Other features". The workspace KPIs page cache sits with the page's read.
  test('the cost read and its folds land in Runs & dispatch, beside request-usage-*', () => {
    for (const path of ['lib/cost-read.js', 'lib/cost-read-calls.js', 'lib/row-usage.js', 'lib/step-membership.js', 'lib/request-usage-vocabulary.js',
      'lib/request-usage-fold.js', 'lib/request-usage-loader.js']) {
      assert.strictEqual(areaOf(path), 'Runs & dispatch', path);
    }
    assert.strictEqual(areaOf('lib/workspace-kpis-cache.js'), 'Reports & operator tools');
    assert.strictEqual(areaOf('lib/workspace-kpi-stats.js'), 'Reports & operator tools');
    // LIN-4404: the task's own cost read, lifted out of the /cost route, sits beside the read it calls. Its pattern
    // replaced a dead `task-cost` entry (no lib/task-cost.js since buildTaskCost was retired), which it would not match.
    assert.strictEqual(areaOf('lib/task-cost-read.js'), 'Runs & dispatch');
  });

  // LIN-4627: the pass kind lives in the records leaf; the step-state rule in Runs & dispatch.
  test('the pass kind lands in Records and the step-state rule in Runs & dispatch', () => {
    assert.strictEqual(areaOf('lib/records/pass-kind.js'), 'Records');
    assert.strictEqual(areaOf('lib/step-state.js'), 'Runs & dispatch');
  });

  // LIN-4493 (piece 2): the records leaf is its own area, ahead of the ^lib/ catch-all. Its proxy router stays in
  // Agent API by first match, and the run lifecycle seam stays in Runs & dispatch by its run- pattern.
  test('the records leaf lands in its own Records area; its router and the run seam stay where they were', () => {
    for (const path of ['lib/records/kinds.json', 'lib/records/check.js', 'lib/records/views.js', 'lib/records/brief.js', 'lib/records-store.js']) {
      assert.strictEqual(areaOf(path), 'Records', path);
    }
    assert.strictEqual(areaOf('routes/proxy-records.js'), 'Agent API (proxy)');
    assert.strictEqual(areaOf('lib/run-records.js'), 'Runs & dispatch');
  });

  // LIN-4556: the plain-text masker sits beside the rules it runs (secret-scan); the HTML masker that calls it stays a
  // page module, and feedback intake's masking sits with dispatch by its dispatch- name.
  test('the plain-text masker lands in Platform & plumbing beside secret-scan', () => {
    assert.strictEqual(areaOf('lib/mask-secrets.js'), 'Platform & plumbing');
    assert.strictEqual(areaOf('lib/secret-scan.js'), 'Platform & plumbing');
    assert.strictEqual(areaOf('lib/mask-secrets-in-html.js'), 'Front end: server-rendered pages');
    assert.strictEqual(areaOf('lib/dispatch-feedback-masking.js'), 'Runs & dispatch');
  });

  test('the three relabelled files land in their owning areas', () => {
    assert.strictEqual(areaOf('lib/proxy-fetch.js'), 'Platform & plumbing');
    assert.strictEqual(areaOf('lib/openrouter-key-resolver.js'), 'Auth, accounts & workspaces');
    assert.strictEqual(areaOf('lib/guest-task-path.js'), 'Auth, accounts & workspaces');
    // LIN-4683: the public list and the signed-out gate sit beside the exemption predicate, not in the ^lib/ catch-all.
    assert.strictEqual(areaOf('lib/public-routes.js'), 'Auth, accounts & workspaces');
    // LIN-4687: the shared rate-limit store sits with the signed-out doors it guards, not in the ^lib/ catch-all.
    assert.strictEqual(areaOf('lib/rate-limit-store.js'), 'Auth, accounts & workspaces');
    assert.strictEqual(areaOf('lib/vendor-assets.js'), 'Platform & plumbing'); // LIN-3787
  });

  test('sibling files the lookaheads must not steal stay where they were', () => {
    assert.strictEqual(areaOf('lib/proxy-wire.js'), 'Agent API (proxy)');
    assert.strictEqual(areaOf('lib/openrouter.js'), 'LLM & prompts');
    // LIN-4465: the code routes list sits with the route modules it orders, not in the catch-all.
    assert.strictEqual(areaOf('lib/code-routes.js'), 'LLM & prompts');
    assert.strictEqual(areaOf('lib/pat-session.js'), 'Auth, accounts & workspaces');
  });

  // LIN-3554: task ordering is its own area; graph-features is relabelled into it
  // (first match wins, so Task model must sit ahead of LLM & prompts).
  test('task ordering and the blocking-graph primitives land in Task model', () => {
    assert.strictEqual(areaOf('lib/task-order.js'), 'Task model');
    assert.strictEqual(areaOf('lib/graph-features.js'), 'Task model');
    assert.strictEqual(areaOf('lib/tree.js'), 'Front end: server-rendered pages');
  });

  // LIN-3852: the LLM job registry is a leaf of the LLM area; without its pattern
  // it would fall through to the catch-all `^lib/` in "Other features".
  test('the LLM job registry lands in LLM & prompts', () => {
    assert.strictEqual(areaOf('lib/llm-jobs.js'), 'LLM & prompts');
    assert.strictEqual(areaOf('lib/llm-call-log.js'), 'LLM & prompts');
  });

  // LIN-3829: the retention checker is a new production file in the code-shape kit. Its pattern is
  // narrow: a directory-wide pattern would re-file the kit's existing files and change cochange pair counts.
  test('the retention checker lands in Reports & operator tools; its siblings stay unmapped', () => {
    assert.strictEqual(areaOf('scripts/code-shape/retention.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/code-shape/retention-core.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/code-shape/verbatim.mjs'), undefined);
    assert.strictEqual(areaOf('scripts/code-shape/code-shape-lib.mjs'), undefined);
  });

  // LIN-4420: the stability measures (the CLI and its pure core) are production files for the Stability Review, filed
  // the way LIN-3829 filed the retention checker: by exact name, so no existing script is re-filed and no census or
  // co-change count moves. The measurer it sits beside, and the kit's other tools, stay unmapped. LIN-4421 adds the
  // tracker reads (the paced proxy client and the reads behind finished tasks, speed, cost and minted) by exact name too.
  // LIN-4422 adds measure 1's blind module (the shared Balance-to-sign rule) and measure 4's seat module, by exact name.
  test('the stability measures land in Reports & operator tools; neighbouring scripts stay unmapped', () => {
    assert.strictEqual(areaOf('scripts/stability-measures.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/stability-measures-core.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/stability-measures-tracker.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/stability-measures-blind.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/stability-measures-seat.mjs'), 'Reports & operator tools');
    assert.strictEqual(areaOf('scripts/steady-base-code.mjs'), undefined);
    assert.strictEqual(areaOf('scripts/code-shape/verbatim.mjs'), undefined);
    assert.strictEqual(areaOf('scripts/stability-measures-old.mjs'), undefined, 'the pattern names five files, not a prefix');
    assert.strictEqual(areaOf('scripts/stability-measures-trackers.mjs'), undefined);
    assert.strictEqual(areaOf('scripts/stability-measures-seats.mjs'), undefined);
  });

  // LIN-3754: the task board view model composes the ordering rules for the
  // three boards. It is filed with the pages because each board's composition is
  // a page choice; under Task model it would add a new "pages ⇄ Task model" pair.
  test('the task board view model lands in the server-rendered pages', () => {
    assert.strictEqual(areaOf('lib/task-board-view.js'), 'Front end: server-rendered pages');
  });

  // LIN-4371: the `## As asked` words' owner sits with what renders them. It used to fall through to the catch-all `^lib/`
  // in "Other features", which filed every area note about the words under the catch-all. LIN-4502 retired the block's
  // module and its seal; LIN-4536 retired the brief's quote, so the heading's owner is the records brief's words
  // (lib/records/words.js, Records), and the legacy reader lib/asked-of.js stays in LLM & prompts.
  test('the heading\'s owner lands in Records, and the legacy reader in LLM & prompts', () => {
    assert.strictEqual(areaOf('lib/records/words.js'), 'Records');
    assert.strictEqual(areaOf('lib/asked-of.js'), 'LLM & prompts');
  });

  // LIN-4504: the one recognition rule for old plan text (lib/legacy-plan-text.js) sits beside asked-of.js, its first user;
  // the selector view, the kept section and the proxy's write refusal are its other users. Not the catch-all.
  test('the legacy plan-text rule lands in LLM & prompts', () => {
    assert.strictEqual(areaOf('lib/legacy-plan-text.js'), 'LLM & prompts');
  });

  // LIN-4383: the registry's path is the product's, spelled once in a zero-import leaf under lib/prompts/, so the
  // existing `^lib/prompts/` pattern files it with the prompt that names it (`AREA_NOTES_WHERE`, LIN-4346) and the
  // registry needs no new pattern. The scripts and the tests' helper import it from there, never the other way.
  test('the registry path leaf lands in LLM & prompts, imports nothing, and is the one spelling its readers use', () => {
    const LEAF = 'lib/prompts/area-registry-path.js';
    assert.strictEqual(areaOf(LEAF), 'LLM & prompts');
    const read = (path) => readFileSync(join(ROOT, path), 'utf8');
    assert.doesNotMatch(read(LEAF), /^\s*import\b/m, 'the leaf imports nothing');
    for (const reader of ['lib/prompt-formatters.js', 'scripts/code-shape/code-shape-lib.mjs', 'tests/unit/helpers/area-registry.js']) {
      const src = read(reader);
      assert.match(src, /import \{ REGISTRY_PATH \} from '[./]+(lib\/)?prompts\/area-registry-path\.js';/, `${reader} imports the leaf`);
      // A quoted or template spelling (the pointer's is backslash-escaped inside its template literal); prose may name it.
      assert.doesNotMatch(src, /['"`]docs\/areas\/areas\.json\\?['"`]/, `${reader} does not spell the path itself`);
    }
  });

  // LIN-4471: the one served leaf the browser imports (`lib/cost-format.js`, /lib/cost-format.js) is a front-end file, in
  // the server-rendered pages area beside the other leaves a page renders with (task-page-href, timeline-zoom), not the
  // `^lib/` catch-all. The usage-snapshot intake counter is the feedback intake's, so it sits in Runs & dispatch.
  test('the served formatter leaf lands in front-end pages; the usage-snapshot intake counter lands in Runs & dispatch', () => {
    assert.strictEqual(areaOf('lib/cost-format.js'), 'Front end: server-rendered pages');
    assert.strictEqual(areaOf('lib/usage-snapshot-intake.js'), 'Runs & dispatch');
  });

  // LIN-4679: the one deployment signal sits in Platform & plumbing beside deploy-info and response-headers, not the
  // `^lib/` catch-all.
  test('the deployment-mode signal lands in Platform & plumbing', () => {
    assert.strictEqual(areaOf('lib/deployment-mode.js'), 'Platform & plumbing');
  });
});
