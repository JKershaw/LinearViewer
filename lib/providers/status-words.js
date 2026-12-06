// SPDX-License-Identifier: AGPL-3.0-or-later
// =============================================================================
// Status words — the one list of free-text status names that mean "backlog"
// and "canceled" (LIN-4642).
// =============================================================================
//
// Jira reads a status NAME for meaning (a status's category cannot say backlog
// or cancelled, so the name refines it, lib/providers/jira/index.js). The lists
// live here so a second provider that reads names (a GitHub board provider did,
// until LIN-4696 removed it) shares them rather than drifting into a different
// idea of what "Backlog" or "Won't Do" means.
//
// Matching is on the whole name, never a substring: "Selected for Development"
// or "Backlog Grooming Done" must not read as backlog because a word appears
// inside them. Entries are lowercase with a straight apostrophe; compare a
// name through `normalizeStatusName` first.

export const BACKLOG_STATUS_WORDS = Object.freeze(['backlog', 'triage', 'icebox'])

export const CANCELED_STATUS_WORDS = Object.freeze(['cancelled', 'canceled', 'not planned', "won't do", 'wont do', 'abandoned'])

/**
 * Lowercase, trim, and fold a curly apostrophe (’ ‘) to a straight one, so
 * "Won’t Do" as Jira's own UI often renders it matches "won't do".
 * @param {unknown} name
 * @returns {string} '' for a non-string
 */
export function normalizeStatusName(name) {
  if (typeof name !== 'string') return ''
  return name.trim().toLowerCase().replace(/[‘’]/g, "'")
}
