// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4553 (LIN-4546 piece 5): the task titles a question card names when the caller's cheap sources miss them.
 *
 * Every surface that draws a question card (the Questions feed, the run page, Flight Companion) names its task by identifier and
 * title. Each caller first hands lib/open-questions.js the titles it already holds (the held issue set, the runs it read), and
 * the reader then reads the asking run's own row. A question whose task is in none of those (a cold held set and a run older
 * than the feed's window) still needs its title, so this asks the tracker for that one issue, bounded so it can neither slow
 * nor break the surface:
 *
 *   - at most `maxPerCall` lookups start per call; the rest wait for a later call;
 *   - a call waits at most `waitMs` for them; a lookup still running finishes in the background and fills the cache, so the
 *     next poll has the title;
 *   - a found title is kept `hitTtlMs`, a miss (no title, an error, an unknown issue) `missTtlMs`, so the 5 s badge poll never
 *     repeats a tracker read; one lookup per ticket runs at a time;
 *   - a lookup that throws reads as no title, and the call never throws.
 *
 * It imports nothing: the caller injects how one title is read (`fetchTitle`), and the clock. The cache is per workspace key, so
 * it is a registered key-state holder (lib/key-state-holders.js, `question-task-titles`).
 *
 * LIN-4708: the Notes page names each note's task with the tracker's own state word beside its title ("Done", "In Progress"),
 * never a Harbour guess (LIN-4103). The one issue read that gives the title gives the state too, so `fetchTitle` may answer
 * `{title, state}` (state: the tracker's state NAME) instead of a bare title, and the cache keeps both from that single call: no
 * provider call is added. `factsFor` reads both; `titlesFor` stays the title-only read every question surface makes. A caller
 * loaded once (the Notes page, not a 5 s poll) may pass a larger per-call allowance (`maxPerCall`); the bound itself stays.
 */

const SEP = '\u0000';

/**
 * @param {object} deps
 * @param {(workspace: object, ticket: string) => Promise<string|{title: string|null, state: string|null}|null>} deps.fetchTitle - one
 *   issue's title from the tracker, or (LIN-4708) its title and its tracker state name from that same read
 * @param {() => number} [deps.now]
 * @param {number} [deps.hitTtlMs]
 * @param {number} [deps.missTtlMs]
 * @param {number} [deps.waitMs]
 * @param {number} [deps.maxPerCall]
 * @param {number} [deps.maxEntries] - the cache's bound; the oldest entry goes first
 */
export function createQuestionTaskTitles({
  fetchTitle,
  now = () => Date.now(),
  hitTtlMs = 10 * 60 * 1000,
  missTtlMs = 2 * 60 * 1000,
  waitMs = 800,
  maxPerCall = 8,
  maxEntries = 500,
} = {}) {
  // `${urlKey}\0${ticket}` -> { title: string|null, state: string|null, at: number } once settled, or { pending: Promise } while a
  // lookup runs.
  const entries = new Map();

  const keyOf = (urlKey, ticket) => `${urlKey}${SEP}${ticket}`;

  function fresh(entry) {
    if (!entry || entry.pending) return false;
    return now() - entry.at < (entry.title || entry.state ? hitTtlMs : missTtlMs);
  }

  const word = (x) => (typeof x === 'string' && x.trim() ? x.trim() : null);

  function settle(key, answer) {
    // A bare string is a title (every question surface's lookup); an object carries the state name read with it (LIN-4708).
    const facts = answer && typeof answer === 'object' ? { title: word(answer.title), state: word(answer.state) } : { title: word(answer), state: null };
    entries.delete(key);
    entries.set(key, { ...facts, at: now() });
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  function start(workspace, key, ticket) {
    let pending;
    try {
      pending = Promise.resolve(fetchTitle(workspace, ticket));
    } catch {
      pending = Promise.resolve(null);
    }
    const settled = pending.then((title) => settle(key, title), () => settle(key, null));
    entries.set(key, { pending: settled });
    return settled;
  }

  /**
   * LIN-4708: what this lookup can give for `tickets` in `workspace`, by ticket: `{title, state}` (either may be null; a ticket the
   * lookup knows nothing of is absent), the cached ones at once, and the new lookups that finish within `waitMs`. Never throws.
   * @param {object} workspace - the workspace the tickets are in (its `urlKey` keys the cache; `fetchTitle` reads the rest)
   * @param {string[]} tickets
   * @param {{maxPerCall?: number}} [opts] - this call's allowance of new lookups (the factory's `maxPerCall` when omitted)
   * @returns {Promise<Object<string, {title: string|null, state: string|null}>>}
   */
  async function factsFor(workspace, tickets, { maxPerCall: allowance = maxPerCall } = {}) {
    const urlKey = workspace?.urlKey;
    if (!urlKey || typeof fetchTitle !== 'function' || !Array.isArray(tickets)) return {};
    const waiting = [];
    let started = 0;
    for (const ticket of new Set(tickets.filter((t) => typeof t === 'string' && t))) {
      const key = keyOf(urlKey, ticket);
      const entry = entries.get(key);
      if (fresh(entry)) continue;
      if (entry?.pending) { waiting.push(entry.pending); continue; }
      if (started >= allowance) continue;
      started += 1;
      waiting.push(start(workspace, key, ticket));
    }
    if (waiting.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(waiting),
        new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
      ]);
      clearTimeout(timer);
    }
    const out = {};
    for (const ticket of tickets) {
      const entry = entries.get(keyOf(urlKey, ticket));
      if (entry && !entry.pending && (entry.title || entry.state)) out[ticket] = { title: entry.title, state: entry.state };
    }
    return out;
  }

  /**
   * The titles this lookup can give for `tickets` in `workspace`, by ticket: the cached ones at once, and the new lookups that
   * finish within `waitMs`. Never throws. The question surfaces' read: `factsFor` less the state.
   * @param {object} workspace
   * @param {string[]} tickets
   * @param {{maxPerCall?: number}} [opts]
   * @returns {Promise<Object<string, string>>}
   */
  async function titlesFor(workspace, tickets, opts) {
    const facts = await factsFor(workspace, tickets, opts);
    const out = {};
    for (const [ticket, { title }] of Object.entries(facts)) if (title) out[ticket] = title;
    return out;
  }

  /** Forget one workspace key's titles (the key-state reset). */
  function clear({ urlKey } = {}) {
    const prefix = `${urlKey}${SEP}`;
    for (const key of [...entries.keys()]) if (key.startsWith(prefix)) entries.delete(key);
  }

  /** How many titles this lookup holds for one workspace key (the key-state probe). */
  function countFor({ urlKey } = {}) {
    const prefix = `${urlKey}${SEP}`;
    let n = 0;
    for (const key of entries.keys()) if (key.startsWith(prefix)) n += 1;
    return n;
  }

  return { titlesFor, factsFor, clear, countFor };
}
