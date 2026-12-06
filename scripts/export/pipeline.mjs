// The export pipeline (LIN-4752): one ordered list of steps over one context, every "no" an
// ExportRefusal naming its rule and path. A step pushes refusals onto `ctx.refusals`; a gate step
// stops the run when any refusal is on the list, so nothing is staged while the selection is in
// doubt. Offline and fast: git objects only, no network, no tracker calls.
//
// Where later pieces plug in (plan-62ae5ffb):
//   - selection filters (papers named one by one, pinned-out paths) go between `classify` and the
//     `selection` gate, narrowing `ctx.selected` and refusing what they must;
//   - checks on the built stage (the rules engine over contents and names, the stage checks) go
//     after `stage`, reading `ctx.stageDir` and `ctx.shipped`.
// Callers may pass their own `steps` (built from STEPS) to run with them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { formatLock, compareLock, parseLock } from './lock.mjs';
import { classifyPath, entryKindRefusals, parseManifest } from './manifest.mjs';
import { DEFAULT_SOURCE, LOCK_PATH, MANIFEST_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';
import {
  EXECUTABLE_FILE, PLAIN_FILE, buildStage, isFreshDir, listTrackedAt, makeStageDir, readBlobs, resolveCommit, stagedPaths,
} from './stage.mjs';

const gate = name => ({ name, gate: true });

function readTrackedText(ctx, path) {
  const entry = ctx.tracked.find(e => e.path === path);
  if (!entry || entry.type !== 'blob') return null;
  return readBlobs(ctx.repo, [entry.oid]).get(entry.oid).toString('utf8');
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
      const text = readTrackedText(ctx, MANIFEST_PATH);
      if (text === null) {
        ctx.refusals.push(refuse(RULES.MANIFEST, MANIFEST_PATH, `the source commit has no ${MANIFEST_PATH}`));
        return;
      }
      const { manifest, refusals } = parseManifest(text);
      ctx.manifest = manifest;
      ctx.refusals.push(...refusals);
    },
  },
  gate('manifest'),
  {
    name: 'classify',
    run(ctx) {
      ctx.refusals.push(...entryKindRefusals(ctx.manifest, ctx.tracked.map(e => e.path)));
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
      const { paths, refusals } = parseLock(readTrackedText(ctx, LOCK_PATH) ?? '');
      ctx.refusals.push(...refusals, ...compareLock(selectedPaths, paths));
    },
  },
  gate('lock'),
  {
    name: 'stage',
    run(ctx) {
      const dir = ctx.stageDirOption ?? makeStageDir();
      if (!isFreshDir(dir)) {
        ctx.refusals.push(refuse(RULES.STAGE, dir, 'the stage directory must be new or empty'));
        return;
      }
      buildStage(ctx.repo, ctx.selected, dir);
      ctx.stageDir = dir;
      ctx.shipped = stagedPaths(dir);
      const want = ctx.selected.map(e => e.path).sort();
      const got = new Set(ctx.shipped);
      for (const p of want) if (!got.has(p)) ctx.refusals.push(refuse(RULES.STAGE, p, 'selected but git ls-files in the stage does not list it'));
      const wanted = new Set(want);
      for (const p of ctx.shipped) if (!wanted.has(p)) ctx.refusals.push(refuse(RULES.STAGE, p, 'in the stage but not selected'));
    },
  },
  gate('stage'),
];

/**
 * Runs the export up to and including the stage.
 * @param {{ repo: string, source?: string, refreshLock?: boolean, stageDir?: string, steps?: Array }} options
 * @returns {{ ok: boolean, commit: string|null, stageDir: string|null, shipped: string[], lockWritten: string|null, refusals: import('./refusal.mjs').ExportRefusal[] }}
 */
export function runExport({ repo, source = DEFAULT_SOURCE, refreshLock = false, stageDir, steps = STEPS }) {
  const ctx = {
    repo, source, refreshLock, stageDirOption: stageDir,
    commit: null, tracked: [], manifest: null, selected: [], stageDir: null, shipped: [], lockWritten: null,
    refusals: [], done: false,
  };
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
    lockWritten: ctx.lockWritten,
    refusals: ctx.refusals,
  };
}
