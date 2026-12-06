// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * One run of the dense sweep harness (scripts/eval/eval-dense.mjs) as a child process, for its tests (LIN-1693). Shared
 * by scripts/eval/eval-dense.test.mjs, which runs it on generated leaf fixtures and on the committed sample
 * (tests/fixtures/eval-sample/), and the workshop's corpus pins (tests/unit/workshop/eval-dense-corpus.test.js), which
 * LIN-4763 split from it.
 *
 * The run's cwd has no .env and OPENROUTER_API_KEY is removed from its env, so with STUB=1 it is key-free and makes
 * zero network calls.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HARNESS = fileURLToPath(new URL('../../../scripts/eval/eval-dense.mjs', import.meta.url));
/** The committed sample (LIN-4763): one deliberately synthetic workspace and its authored records, outside the corpus. */
export const SAMPLE_FIXTURES_DIR = fileURLToPath(new URL('../../fixtures/eval-sample/recommend', import.meta.url));

function leafWorkspace(ids) {
  const bundles = {};
  const targets = ids.map((id) => {
    bundles[id] = {
      issue: {
        id, identifier: id, title: `task ${id}`,
        description: `A focused ${id} task that one session can build.`,
        state: { name: 'In Progress', type: 'started' },
        createdAt: '2026-01-01T00:00:00.000Z', labels: []
      },
      parent: null, siblings: [], siblingsTotal: 0, project: null,
      children: [], comments: [], focusedChild: null
    };
    return { id, expect: ['research'] };
  });
  return { name: 'LeafTest', targets, bundles };
}

/**
 * Spawn the harness once. `overrides` sets env; OPENROUTER_API_KEY is always
 * removed so the run is key-free. `fixtureIds` (when given) writes a temp
 * leaf-only fixture dir, making each run a deterministic single hop.
 */
export function runHarness(overrides, fixtureIds) {
  const work = mkdtempSync(join(tmpdir(), 'eval-dense-test-'));
  const out = join(work, 'out');
  const env = { ...process.env, OUT_DIR: out, ...overrides };
  delete env.OPENROUTER_API_KEY;
  if (fixtureIds) {
    const fixtures = join(work, 'fixtures');
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(fixtures, 'leaf.json'), JSON.stringify(leafWorkspace(fixtureIds)));
    env.FIXTURES_DIR = fixtures;
  }
  const res = spawnSync(process.execPath, [HARNESS], { cwd: work, env, encoding: 'utf8' });
  const summaryPath = join(out, 'summary.json');
  return {
    res,
    summary: existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null,
    cleanup: () => rmSync(work, { recursive: true, force: true })
  };
}
