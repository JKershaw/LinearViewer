// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The eval's authored records, seeded the way the dense sweep seeds them (LIN-4518, finding-004175cc): each workspace
 * under `fixturesDir` that has a records sidecar of the same name in `recordsDir` is handed to attachRecordsContext
 * (scripts/eval/records-context.mjs), which writes the events into a real records store and sets each bundle's
 * recordsContext. Shared by tests/unit/lin-4518-eval-records.test.js (on the committed sample) and the workshop's corpus
 * check (tests/unit/workshop/lin-4518-eval-records-corpus.test.js), which LIN-4763 split from it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { attachRecordsContext } from '../../../scripts/eval/records-context.mjs';

/**
 * @param {string} fixturesDir - the workspaces (`<name>.json`, each with targets and bundles)
 * @param {string} recordsDir - the authored records (`<name>.json`, keyed by bundle id)
 * @returns {Promise<{ harness: { close(): Promise<void> }, bundlesOf: { file: string, id: string, bundle: object, entry: object }[] }>}
 */
export async function seedAuthoredBundles(fixturesDir, recordsDir) {
  const sidecars = readdirSync(recordsDir);
  const workspaces = readdirSync(fixturesDir).filter((f) => f.endsWith('.json')).sort()
    .filter((f) => sidecars.includes(f))
    .map((f) => {
      const ws = JSON.parse(readFileSync(join(fixturesDir, f), 'utf8'));
      return { file: f, targets: ws.targets, bundles: ws.bundles };
    });
  const { harness } = await attachRecordsContext(workspaces, recordsDir);
  const bundlesOf = [];
  for (const ws of workspaces) {
    const sidecar = JSON.parse(readFileSync(join(recordsDir, ws.file), 'utf8'));
    for (const id of Object.keys(sidecar)) {
      if (id.startsWith('_') || !ws.bundles[id]) continue;
      bundlesOf.push({ file: ws.file, id, bundle: ws.bundles[id], entry: sidecar[id] });
    }
  }
  return { harness, bundlesOf };
}
