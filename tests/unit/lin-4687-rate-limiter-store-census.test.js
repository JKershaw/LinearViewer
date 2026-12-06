// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687 (finding-b883452c): the census of `rateLimit(` sites.
 *
 * A limiter that keeps the library's default `MemoryStore` counts in one
 * process's memory: the budget restarts with every restart or deploy overlap
 * and is multiplied by the instance count if production scales out. Every
 * `rateLimit(` call in `routes/`, `lib/` and `server.js` must either pass a
 * `store` (the shared one, `lib/rate-limit-store.js`) or be named on the
 * allowlist below with its reason. A new limiter therefore has to choose. The
 * signed-out doors build theirs through `sharedRateLimit` (that module), so the
 * only `rateLimit(` passing a store is the one inside it.
 *
 * The repeatable search: `grep -rn "rateLimit(" lib routes server.js`.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4687-rate-limiter-store-census.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

// Per credential or per account, not signed-out account creation; several run
// a 60 s window at up to 300 requests, where a database write per request
// costs too much. They need a different design (finding-bcaf5af7), not this store.
const PER_CREDENTIAL = 'keyed per credential or account, not a signed-out door; a high-rate window where a write per request costs too much (finding-bcaf5af7)';
const PER_PROCESS_ALLOWED = Object.freeze({
  'routes/proxy.js::proxyLimiter': PER_CREDENTIAL,
  'routes/proxy.js::proxyTokenCreationLimiter': PER_CREDENTIAL,
  'routes/proxy.js::defaultCopyTokenCreationLimiter': PER_CREDENTIAL,
  'routes/dispatch.js::feedbackLimiter': PER_CREDENTIAL,
  'routes/dispatch.js::heartbeatLimiter': PER_CREDENTIAL,
  'routes/dispatch.js::dispatchQueueLimiter': PER_CREDENTIAL,
  'routes/dispatch.js::tokenCreationLimiter': PER_CREDENTIAL,
  'routes/proxy-flight-companion.js::proxyTurnHourlyLimiter': PER_CREDENTIAL,
  'routes/proxy-flight-companion.js::proxyTurnDailyLimiter': PER_CREDENTIAL,
  'routes/task-mode.js::taskModeLimiter': PER_CREDENTIAL,
  'routes/workspace-api-feedback.js::feedbackSubmitLimiter': PER_CREDENTIAL,
});

function jsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...jsFiles(path));
    else if (name.endsWith('.js')) out.push(path);
  }
  return out;
}

/**
 * Every `rateLimit(` call in `src`: the name it is bound to (`const X =`, or
 * the enclosing `function X` for a `return rateLimit(`), and whether its
 * options pass a `store`.
 * @returns {{ name: string, line: number, hasStore: boolean }[]}
 */
function limiterSites(src) {
  const sites = [];
  const call = /\brateLimit\(/g;
  let m;
  while ((m = call.exec(src))) {
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    const lineText = src.slice(lineStart, src.indexOf('\n', m.index));
    if (/^\s*(\/\/|\*)/.test(lineText)) continue; // a comment
    // The call's argument text, by paren depth.
    let depth = 0;
    let end = m.index + 'rateLimit'.length;
    for (; end < src.length; end++) {
      if (src[end] === '(') depth++;
      else if (src[end] === ')' && --depth === 0) break;
    }
    const args = src.slice(m.index, end);
    const bound = /(?:const|let|var)\s+(\w+)\s*=\s*$/.exec(src.slice(lineStart, m.index));
    const enclosing = [...src.slice(0, m.index).matchAll(/function\s+(\w+)\s*\(/g)].at(-1)?.[1];
    sites.push({
      name: bound?.[1] ?? enclosing ?? '(anonymous)',
      line: src.slice(0, m.index).split('\n').length,
      hasStore: /[\s,{]store\s*[,:}\n]/.test(args),
    });
  }
  return sites;
}

function census() {
  const files = [...jsFiles(join(ROOT, 'lib')), ...jsFiles(join(ROOT, 'routes')), join(ROOT, 'server.js')];
  const all = [];
  for (const path of files) {
    const src = readFileSync(path, 'utf8');
    if (!src.includes('rateLimit(')) continue;
    const file = relative(ROOT, path);
    for (const site of limiterSites(src)) all.push({ ...site, file, id: `${file}::${site.name}` });
  }
  return all;
}

describe('every rateLimit( site passes a shared store or is allowlisted with a reason', () => {
  test('no unlisted per-process limiter', () => {
    const problems = census()
      .filter(s => !s.hasStore && !Object.hasOwn(PER_PROCESS_ALLOWED, s.id))
      .map(s => `${s.file}:${s.line} ${s.name}: pass a store (lib/rate-limit-store.js SharedRateLimitStore) or allowlist it with a reason`);
    assert.deepEqual(problems, []);
  });

  test('the only rateLimit( with a store is sharedRateLimit\'s, and the three signed-out doors build through it', () => {
    const withStore = census().filter(s => s.hasStore).map(s => `${s.file}::${s.name}`);
    assert.deepEqual(withStore, ['lib/rate-limit-store.js::sharedRateLimit']);
    for (const file of ['routes/email-auth.js', 'routes/jira-auth.js', 'routes/workspace.js']) {
      const src = readFileSync(join(ROOT, file), 'utf8');
      assert.match(src, /\bsharedRateLimit\(\{/, `${file} builds its limiter through sharedRateLimit`);
      assert.doesNotMatch(src, /import rateLimit\b/, `${file} no longer calls rateLimit( itself`);
    }
  });

  test('the allowlist is not stale: each entry still exists and still keeps its own count', () => {
    const sites = new Map(census().map(s => [s.id, s]));
    const stale = Object.keys(PER_PROCESS_ALLOWED).filter(id => !sites.has(id) || sites.get(id).hasStore);
    assert.deepEqual(stale, []);
  });

  test('the tripwire: a throwaway unlisted limiter is reported, one with a store is not', () => {
    const src = [
      "const throwawayLimiter = rateLimit({ windowMs: 1000, limit: 1 })",
      "export function createDoor({ store }) {",
      "  return rateLimit({",
      "    windowMs: 1000,",
      "    store,",
      "  })",
      "}",
      "// rateLimit( in a comment is not a site",
    ].join('\n');
    assert.deepEqual(limiterSites(src), [
      { name: 'throwawayLimiter', line: 1, hasStore: false },
      { name: 'createDoor', line: 3, hasStore: true },
    ]);
  });
});
