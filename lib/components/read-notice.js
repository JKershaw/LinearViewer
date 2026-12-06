// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/components/read-notice.js — the one notice a page draws when its tracker read was cut short or partly failed
 * (LIN-4658, LIN-4647 decision 3).
 *
 * Every page that draws tracker tasks renders it from the same three facts of its read (`fetchAndPrepareProjects` in
 * server.js, or `provider.fetchProjects` for roadmap): `truncated`, `cappedTiers` (the lists cut at their limit) and
 * `failedTiers` (the lists whose read threw). Home, Backlog, the post-401 re-render, search, swipe, swim, ship, roadmap and Ship Journey
 * all call `renderReadNotice`; none spells its own words. `tests/unit/lin-4658-read-notice.test.js` pins the words and
 * `tests/unit/lin-4658-allow-cut-scan.test.js` the readers that may take a cut read.
 *
 * The words follow the product's plain-language rule (docs/papers/harbour/plain-language.md): what was cut or did not
 * load, what is still complete, and what to do. A cut and a failure read differently: a cut list shows its newest N and
 * the rest is still in the tracker; a failed list did not load and a reload may fix it.
 *
 * A list name is a pass's fixed name (`JIRA_READ_TIERS`), bare when the workspace has one source. With more than one
 * source, server.js names the provider (`jira:to-do`), and the notice says which source each sentence is about.
 */

import { getProvider, getProviderForWorkspace } from '../providers/registry.js';
import { escapeHtml } from '../utils/html.js';

/** How the notice names each list, and how the pass orders what it keeps (which is what a cut keeps). */
const LISTS = Object.freeze({
  'in-progress': { label: 'in-progress tasks', newest: true },
  'to-do': { label: 'to-do tasks', newest: true },
  done: { label: 'done tasks', newest: true },
  epics: { label: 'epics', newest: false },
  mine: { label: 'your own open tasks', newest: true },
  projects: { label: 'projects', newest: false },
});

const labelOf = (tier) => LISTS[tier]?.label || `${tier} list`;
const count = (n) => Number(n).toLocaleString('en-US');

/** "a", "a and b", "a, b and c". */
function joinWords(words) {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** Capitalise the first letter of a sentence. */
const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Split `jira:to-do` into its provider and list; a bare name belongs to the workspace's own provider.
 * @returns {{provider: string, tier: string}}
 */
function parseEntry(entry) {
  const text = String(entry);
  const at = text.indexOf(':');
  return at === -1 ? { provider: '', tier: text } : { provider: text.slice(0, at), tier: text.slice(at + 1) };
}

/** One list cut at its limit, in words: "the 200 most recently updated to-do tasks", "the first 500 epics". */
function cutPhrase(tier, cap) {
  const list = LISTS[tier];
  const label = labelOf(tier);
  if (!Number.isFinite(cap)) return list?.newest === false ? `only part of the ${label}` : `only the most recently updated ${label}`;
  return list?.newest === false ? `the first ${count(cap)} ${label}` : `the ${count(cap)} most recently updated ${label}`;
}

/**
 * The sentences for one source: what was cut, whether the person's own open tasks are all there, what did not load,
 * and what to do. Only a read that has a pass for the person's own tasks (`readTierCaps.mine`, Jira) says whether they
 * are complete; any other read cannot know, so it says nothing about them.
 * @returns {Array<{kind: string, text: string}>}
 */
function sentencesFor({ capped, failed, provider }) {
  const caps = provider?.readTierCaps || {};
  const sourceName = provider?.ui?.displayName || 'the tracker';
  const out = [];
  const listsCut = capped.filter((tier) => tier !== 'mine' && tier !== 'projects');
  if (listsCut.length > 0) {
    out.push({ kind: 'cut', text: `Cut short: this page shows only ${joinWords(listsCut.map((tier) => cutPhrase(tier, caps[tier])))}.` });
  }
  const projectsCut = capped.includes('projects');
  if (projectsCut) {
    const first = Number.isFinite(caps.projects) ? `only the first ${count(caps.projects)} were` : 'only some were';
    out.push({ kind: 'cut', text: `Some projects were not read (${first}), so tasks in the rest are missing.` });
  }
  if (caps.mine !== undefined) {
    let mine;
    if (failed.includes('mine')) mine = 'Your own tasks didn’t load, so some of yours may be missing.';
    else if (capped.includes('mine')) mine = `Your own open tasks were cut too: only ${Number.isFinite(caps.mine) ? `your ${count(caps.mine)}` : 'your'} most recently updated are here.`;
    else if (projectsCut) mine = 'Your own open tasks are all here, except any in the projects that were not read.';
    else mine = 'Your own open tasks are all here.';
    out.push({ kind: 'mine', text: mine });
  }
  const listsFailed = failed.filter((tier) => tier !== 'mine');
  if (listsFailed.length > 0) {
    out.push({ kind: 'failed', text: `${sentence(joinWords(listsFailed.map((tier) => `the ${labelOf(tier)}`)))} didn’t load, so some tasks are missing. Reload to try again.` });
  } else if (failed.includes('mine')) {
    out.push({ kind: 'failed', text: 'Reload to try again.' });
  }
  if (listsCut.length > 0) {
    out.push({ kind: 'cut', text: `Older ones are still in ${sourceName}.` });
  }
  return out;
}

/**
 * The facts a page passes to the notice, picked off a prepared read (or a provider's own result).
 * @param {Object|null|undefined} read
 * @returns {{truncated: boolean, cappedTiers: string[], failedTiers: string[]|null}}
 */
export function readCutOf(read) {
  return {
    truncated: !!read?.truncated,
    cappedTiers: Array.isArray(read?.cappedTiers) ? read.cappedTiers : [],
    // null means a source said it was cut short but not why (every provider but Jira, LIN-4648); kept as null.
    failedTiers: Array.isArray(read?.failedTiers) ? read.failedTiers : (read?.truncated ? null : []),
  };
}

/**
 * The notice, or '' when the read was whole. Keeps the `.truncation-notice` class every page already styles.
 *
 * @param {Object} [opts]
 * @param {boolean} [opts.truncated] - any source was cut or partly failed (LIN-2006)
 * @param {string[]} [opts.cappedTiers] - lists cut at their limit (`in-progress`, or `jira:in-progress` with >1 source)
 * @param {string[]|null} [opts.failedTiers] - lists whose read threw; null when a source was cut short and gave no reason
 * @param {Object|null} [opts.workspace] - the page's workspace, whose provider names the limits of bare list names
 * @param {Object|null} [opts.provider] - that provider itself, in place of `workspace` (tests, and readers holding it)
 * @returns {string}
 */
export function renderReadNotice({ truncated = false, cappedTiers = [], failedTiers = [], workspace = null, provider = null } = {}) {
  const capped = Array.isArray(cappedTiers) ? cappedTiers : [];
  const failed = Array.isArray(failedTiers) ? failedTiers : [];
  // A cut no list explains: a source that gives no reason (`failedTiers` null), or a cut flag with both lists empty.
  // Never drawn as a whole read.
  const unexplained = !!truncated && (!Array.isArray(failedTiers) || (capped.length === 0 && failed.length === 0));
  if (capped.length === 0 && failed.length === 0 && !unexplained) return '';

  const primary = provider || (workspace ? getProviderForWorkspace(workspace) : null);
  // One group per source, in the order the lists name them; a bare name is the workspace's own provider.
  const groups = new Map();
  const groupOf = (name) => {
    if (!groups.has(name)) groups.set(name, { capped: [], failed: [] });
    return groups.get(name);
  };
  for (const entry of capped) { const { provider: name, tier } = parseEntry(entry); groupOf(name).capped.push(tier); }
  for (const entry of failed) { const { provider: name, tier } = parseEntry(entry); groupOf(name).failed.push(tier); }
  const named = [...groups.keys()].some((name) => name !== '');

  const lines = [];
  for (const [name, group] of groups) {
    const source = name ? getProvider(name) : primary;
    const prefix = named ? `${source?.ui?.displayName || name || 'Tracker'}: ` : '';
    for (const { kind, text } of sentencesFor({ ...group, provider: source })) {
      lines.push(`<p data-testid="read-notice-${kind}">⚠ ${escapeHtml(prefix + text)}</p>`);
    }
  }
  if (unexplained) {
    // A source cut its read short and did not say which list (every provider but Jira): no list can be named.
    lines.push('<p data-testid="read-notice-unexplained">⚠ Some tasks may be missing: the tracker’s answer was cut short, so this page is incomplete. Reload to try again.</p>');
  }
  const attrs = `data-capped="${escapeHtml(capped.join(' '))}" data-failed="${escapeHtml(failed.join(' '))}"`;
  return `<div class="truncation-notice" role="status" data-testid="read-notice" ${attrs}>
    ${lines.join('\n    ')}
  </div>`;
}
