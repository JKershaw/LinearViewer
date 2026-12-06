// SPDX-License-Identifier: AGPL-3.0-or-later
// The export pipeline (LIN-4752): one ordered list of steps over one context, every "no" an
// ExportRefusal naming its rule and path. A step pushes refusals onto `ctx.refusals`; a gate step
// stops the run when any refusal is on the list, so nothing is staged while the selection is in
// doubt. Offline and fast: git objects only, no network, no tracker calls.
//
// The order (plan-62ae5ffb): resolve the source commit; read the manifest (pinned overlaps and the
// papers' shape refuse here) and the rules data from it; classify every tracked path (papers and
// held roots are part of classification, manifest.mjs classifyPath); check or refresh the lock;
// build the stage and `git add` it; then the checks on the stage, reading `ctx.stageDir` and
// `ctx.shipped`: the rules data must be absent, the rules engine, the stage checks. A new check on
// the stage goes after `stage`. Callers may pass their own `steps` (built from STEPS).
//
// LIN-4753 adds the secret scan as the last check on the stage (every run), and, when a release
// `target` is named, RELEASE_STEPS after it: a gate (no release from a stage that refused), the
// release plan (version, identity, the rules over the release texts, the target read), a gate, the
// tests gate (tests-gate.mjs: what CI runs, in the stage), a gate, and `publish`, which commits,
// tags and pushes only under `push` and otherwise reports the plan.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatLock, compareLock, parseLock } from './lock.mjs';
import { classifyPath, entryKindRefusals, papersExistenceRefusals, parseManifest } from './manifest.mjs';
import { DEFAULT_SOURCE, LOCK_PATH, MANIFEST_PATH, RULES_DATA_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';
import { parseRulesData, scanStage } from './rules.mjs';
import { stageCheckRefusals } from './stage-checks.mjs';
import { secretRefusals } from './secrets.mjs';
import {
  normalizeTarget, publishRelease, readTarget, readVersion, releaseTextRefusals, releaseTexts, stageTree, tagFor,
} from './release.mjs';
import { WORKFLOW_PATH, runTestsGate } from './tests-gate.mjs';
import {
  EXECUTABLE_FILE, PLAIN_FILE, buildStage, isFreshDir, listTrackedAt, makeStageDir, readBlobs, resolveCommit, stagedPaths,
} from './stage.mjs';

const gate = name => ({ name, gate: true });

/** A tracked file at the source commit, `{ oid, text }`, or null when the commit lacks it. */
function readTracked(ctx, path) {
  const entry = ctx.tracked.find(e => e.path === path && e.type === 'blob');
  if (!entry) return null;
  return { oid: entry.oid, text: readBlobs(ctx.repo, [entry.oid]).get(entry.oid).toString('utf8') };
}

/**
 * The `stage` step: builds the stage (adding the licence tag to covered files that lack it, listed
 * in `ctx.tagged`; stage.mjs buildStage) and checks that `git ls-files` in it lists exactly what was
 * selected, both ways. `build` is a seam for the tests, which swap in a builder that drops or adds a
 * file after the real one, to witness that guard; the real pipeline always uses buildStage.
 */
export function stageStep(build = buildStage) {
  return {
    name: 'stage',
    run(ctx) {
      const dir = ctx.stageDirOption ?? makeStageDir();
      if (!isFreshDir(dir)) {
        ctx.refusals.push(refuse(RULES.STAGE, dir, 'the stage directory must be new or empty'));
        return;
      }
      ctx.tagged = build(ctx.repo, ctx.selected, dir) ?? [];
      ctx.stageDir = dir;
      ctx.shipped = stagedPaths(dir);
      const want = ctx.selected.map(e => e.path).sort();
      const got = new Set(ctx.shipped);
      for (const p of want) if (!got.has(p)) ctx.refusals.push(refuse(RULES.STAGE, p, 'selected but git ls-files in the stage does not list it'));
      const wanted = new Set(want);
      for (const p of ctx.shipped) if (!wanted.has(p)) ctx.refusals.push(refuse(RULES.STAGE, p, 'in the stage but not selected'));
    },
  };
}

export const STEPS = [
  {
    name: 'source',
    run(ctx) {
      ctx.commit = resolveCommit(ctx.repo, ctx.source);
      if (!ctx.commit) ctx.refusals.push(refuse(RULES.SOURCE, String(ctx.source), 'the source does not name a commit in this repository'));
    },
  },
  gate('source'),
  {
    name: 'tree',
    run(ctx) {
      ctx.tracked = listTrackedAt(ctx.repo, ctx.commit);
    },
  },
  {
    name: 'manifest',
    run(ctx) {
      const file = readTracked(ctx, MANIFEST_PATH);
      if (file === null) {
        ctx.refusals.push(refuse(RULES.MANIFEST, MANIFEST_PATH, `the source commit has no ${MANIFEST_PATH}`));
        return;
      }
      const { manifest, refusals } = parseManifest(file.text);
      ctx.manifest = manifest;
      ctx.refusals.push(...refusals);
    },
  },
  gate('manifest'),
  {
    // The rules data is read before anything is selected, so a missing or malformed file refuses
    // before any work, and its blob id is known for the in-the-stage check after staging.
    name: 'rules-data',
    run(ctx) {
      const file = readTracked(ctx, RULES_DATA_PATH);
      if (file === null) {
        ctx.refusals.push(refuse(RULES.RULES_DATA, RULES_DATA_PATH, `the source commit has no ${RULES_DATA_PATH}; the rules engine never runs without its data`));
        return;
      }
      const { data, refusals } = parseRulesData(file.text);
      ctx.rulesData = data;
      ctx.rulesDataOid = file.oid;
      ctx.refusals.push(...refusals);
    },
  },
  gate('rules-data'),
  {
    name: 'classify',
    run(ctx) {
      const trackedPaths = ctx.tracked.map(e => e.path);
      ctx.refusals.push(...entryKindRefusals(ctx.manifest, trackedPaths), ...papersExistenceRefusals(ctx.manifest, trackedPaths));
      ctx.selected = [];
      for (const e of ctx.tracked) {
        const { verdict } = classifyPath(ctx.manifest, e.path);
        if (verdict === null) {
          ctx.refusals.push(refuse(RULES.UNCLASSIFIED, e.path, 'no manifest entry covers this tracked path; add it to in or out with a why'));
        } else if (verdict === 'in') {
          if (e.mode !== PLAIN_FILE && e.mode !== EXECUTABLE_FILE) {
            ctx.refusals.push(refuse(RULES.ENTRY_KIND, e.path, `git mode ${e.mode} is not a plain file; only plain files ship`));
          } else {
            ctx.selected.push(e);
          }
        }
      }
    },
  },
  gate('selection'),
  {
    name: 'lock',
    run(ctx) {
      const selectedPaths = ctx.selected.map(e => e.path);
      if (ctx.refreshLock) {
        const paths = new Set(selectedPaths);
        if (classifyPath(ctx.manifest, LOCK_PATH).verdict === 'in') paths.add(LOCK_PATH);
        const target = join(ctx.repo, LOCK_PATH);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, formatLock([...paths]));
        ctx.lockWritten = target;
        ctx.done = true;
        return;
      }
      const { paths, refusals } = parseLock(readTracked(ctx, LOCK_PATH)?.text ?? '');
      ctx.refusals.push(...refusals, ...compareLock(selectedPaths, paths));
    },
  },
  gate('lock'),
  stageStep(),
  gate('stage'),
  {
    // The data file must never ship: at its own path, or copied byte for byte under another name.
    name: 'rules-data-absent',
    run(ctx) {
      for (const e of ctx.selected) {
        if (e.path === RULES_DATA_PATH || e.oid === ctx.rulesDataOid) {
          ctx.refusals.push(refuse(RULES.RULES_DATA, e.path, `the rules data file (${RULES_DATA_PATH}) is in the stage; it must stay out`));
        }
      }
    },
  },
  {
    name: 'rules',
    run(ctx) {
      ctx.refusals.push(...scanStage({
        stageDir: ctx.stageDir, paths: ctx.shipped, data: ctx.rulesData, exceptions: ctx.manifest.exceptions ?? [],
      }));
    },
  },
  {
    name: 'stage-checks',
    run(ctx) {
      ctx.refusals.push(...stageCheckRefusals({ stageDir: ctx.stageDir, shipped: ctx.shipped, tracked: ctx.tracked.map(e => e.path) }));
    },
  },
  {
    // The same scanner and rule as CI's secret-scan job, over what ships (secrets.mjs).
    name: 'secrets',
    run(ctx) {
      ctx.refusals.push(...secretRefusals(ctx.stageDir));
    },
  },
];

/**
 * The release, after every check on the stage. `release-plan` reads and checks everything the
 * release would write before anything is written, and fixes the tree from the stage's index, so
 * nothing the tests write in the stage can ship; `tests` runs what CI runs in the stage (dry run
 * too: a dry run that passes is a release that would pass); `publish` is the only step that
 * writes, and only under `push`. A refusal at either gate leaves no commit, no tag and no push.
 */
export const RELEASE_STEPS = [
  gate('stage checks'),
  {
    name: 'release-plan',
    run(ctx) {
      const identity = ctx.manifest.release;
      if (!identity) {
        ctx.refusals.push(refuse(RULES.IDENTITY, MANIFEST_PATH, 'the manifest has no release identity; add "release": { "name", "email" } with a GitHub noreply address'));
      }
      const { version, refusals } = readVersion(ctx.stageDir);
      ctx.refusals.push(...refusals);
      if (!identity || !version) return;
      const texts = releaseTexts(identity, version);
      ctx.refusals.push(...releaseTextRefusals(texts, ctx.rulesData));
      const target = readTarget(ctx.target, tagFor(version));
      ctx.refusals.push(...target.refusals);
      ctx.release = {
        target: ctx.target, version, tag: texts.tag, message: texts.message, identity: { ...identity },
        author: texts.author, parent: target.main, tree: stageTree(ctx.stageDir), files: ctx.shipped.length,
        push: ctx.push, pushed: false, commit: null,
      };
    },
  },
  gate('release plan'),
  {
    // `ctx.testsGate` (runExport's `testsGate` option) overrides the gate's env, runner, port probe
    // or browsers path; the witnesses use it to drive the gate without the real suite.
    name: 'tests',
    run(ctx) {
      const { refusals, ran } = runTestsGate({
        workflowText: readTracked(ctx, WORKFLOW_PATH)?.text ?? null, stageDir: ctx.stageDir, ...ctx.testsGate,
      });
      ctx.refusals.push(...refusals);
      ctx.release.testsRan = ran;
    },
  },
  gate('tests'),
  {
    name: 'publish',
    run(ctx) {
      if (!ctx.push) return;
      const { commit, refusals } = publishRelease(ctx.stageDir, ctx.release, ctx.rulesData);
      ctx.refusals.push(...refusals);
      if (commit) Object.assign(ctx.release, { commit, pushed: true });
    },
  },
];

/**
 * Runs the export: selection, lock, stage, then the checks on the stage. A refusal from a check
 * after staging leaves `stageDir` in place for inspection; `ok` is false whenever any refusal stands.
 *
 * With `target` (a git URL or a local repository path) the release steps follow: a dry run that
 * fills `release` with what would be committed, tagged and pushed, or, with `push`, the commit,
 * tag and atomic push. `release` is null when no target is named or a refusal came first.
 * `testsGate` passes options through to the tests gate (tests-gate.mjs runTestsGate: env, run,
 * portsInUse, browsersPath); the CLI never sets it.
 * @param {{ repo: string, source?: string, refreshLock?: boolean, stageDir?: string, target?: string, push?: boolean, testsGate?: object, steps?: Array }} options
 * @returns {{ ok: boolean, commit: string|null, stageDir: string|null, shipped: string[], tagged: string[], lockWritten: string|null, release: object|null, refusals: import('./refusal.mjs').ExportRefusal[] }}
 */
export function runExport({ repo, source = DEFAULT_SOURCE, refreshLock = false, stageDir, target, push = false, testsGate = {}, steps }) {
  if (push && !target) throw new Error('push needs a target');
  const ctx = {
    repo, source, refreshLock, stageDirOption: stageDir,
    target: target ? normalizeTarget(target) : null, push, testsGate,
    commit: null, tracked: [], manifest: null, rulesData: null, rulesDataOid: null,
    selected: [], stageDir: null, shipped: [], tagged: [], lockWritten: null, release: null,
    refusals: [], done: false,
  };
  steps ??= ctx.target ? [...STEPS, ...RELEASE_STEPS] : STEPS;
  for (const step of steps) {
    if (step.gate) {
      if (ctx.refusals.length) break;
      continue;
    }
    step.run(ctx);
    if (ctx.done) break;
  }
  return {
    ok: ctx.refusals.length === 0,
    commit: ctx.commit,
    stageDir: ctx.stageDir,
    shipped: ctx.shipped,
    tagged: ctx.tagged,
    lockWritten: ctx.lockWritten,
    release: ctx.refusals.length ? null : ctx.release,
    refusals: ctx.refusals,
  };
}
