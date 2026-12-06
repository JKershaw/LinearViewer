// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * tests/fixtures/task-cost-adapter.js: the old `buildTaskCost` call shape, kept for the unit tests that pin lineage
 * behaviour through it (LIN-4179). It was production code until LIN-4179 removed it: no production surface calls
 * it, and every production surface reads lib/cost-read.js directly. It holds no lineage arithmetic of its own; it
 * is `readCost` with the sibling rows flattened and the own rows' lineages selected.
 *
 * Without `identityRows` the fetched rows stand in for the founder lookup, which is right only when the fetch
 * holds whole lineages (the tests' fixtures do).
 */

import { readCostOverRecords, anchorsOfRows } from '../../lib/cost-read.js';
import { NO_RECORDS_ON_PURPOSE } from './cost-read-cores.js';
import { isMember } from '../../lib/step-state.js';

/**
 * @param {Object} params
 * @param {Array<Object>} [params.ownRows]
 * @param {Map<string, Array<Object>>} [params.siblingRowsByAnchor]
 * @param {Object} [params.appSummary]
 * @param {string} [params.issueIdentifier]
 * @param {Array<Object>} [params.identityRows]  the founder lookup's scalar rows, when the caller has one
 * @param {Array<Object>} [params.requestRows]  the lineages' request records (LIN-4201, LIN-4226: the pure core takes
 *   them as its records argument). The tests that pin lineage behaviour through this adapter read snapshot-only
 *   lineages, so it defaults to NO_RECORDS_ON_PURPOSE (named), unless the caller gives records.
 */
export function buildTaskCost({ ownRows = [], siblingRowsByAnchor = new Map(), appSummary, issueIdentifier, identityRows, requestRows = NO_RECORDS_ON_PURPOSE } = {}) {
  const siblings = [...siblingRowsByAnchor.values()].flat();
  const ownMembers = ownRows.filter(row => row && isMember(row));
  return readCostOverRecords({
    fetchedRows: [...siblings, ...ownRows],
    identityRows: identityRows ?? [],
    appSummary,
    issueIdentifier,
    selectAnchors: anchorsOfRows(ownMembers),
  }, requestRows);
}
