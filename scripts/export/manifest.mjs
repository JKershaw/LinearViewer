// The export manifest (LIN-4752, plan-62ae5ffb item 3): `scripts/export/manifest.json` says, for
// every tracked path, whether it goes (`in`) or stays (`out`). An entry is a file (`README.md`) or a
// tree (`lib/`, ending in `/`), each with a one-line `why`. `out` wins over `in` whatever the
// specificity, and a tracked path no entry covers is "unclassified": the export refuses it, so a new
// file stays out until someone classifies it on purpose.
//
// The shape is strict (an unknown key refuses) so a typo cannot pass as an entry. A later step adds
// its own keys (pinned paths, papers, exceptions) to the KEYS tables below and validates them.
import { MANIFEST_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';

export const TOP_LEVEL_KEYS = new Set(['in', 'out', 'exceptions']);
export const ENTRY_KEYS = { in: new Set(['path', 'why']), out: new Set(['path', 'why']) };
export const EXCEPTION_KEYS = ['path', 'rule', 'literal', 'why'];
// The rules an exception may name (rules.mjs CONTENT_RULES); spelled here so the manifest has no
// import cycle with the engine.
export const EXCEPTION_RULES = new Set(['nickname', 'personal-path', 'denylist']);

export const isTreeEntry = path => path.endsWith('/');

/** True when a manifest entry path covers a repo-relative file path. */
export function entryCovers(entryPath, filePath) {
  return isTreeEntry(entryPath) ? filePath.startsWith(entryPath) : filePath === entryPath;
}

/** Why a manifest path is not a clean repo-relative file or tree path, or null when it is. */
export function pathProblem(path) {
  if (typeof path !== 'string' || path === '') return 'path must be a non-empty string';
  if (path.startsWith('/')) return 'path must be repo-relative, not absolute';
  if (path.includes('\\')) return 'path must use / separators';
  const segments = (isTreeEntry(path) ? path.slice(0, -1) : path).split('/');
  if (segments.some(s => s === '')) return 'path has an empty segment';
  if (segments.some(s => s === '.' || s === '..')) return 'path has a . or .. segment';
  return null;
}

/** Every structural problem in a parsed manifest, as refusals. Empty means valid. */
export function validateManifest(manifest) {
  const refusals = [];
  const atManifest = message => refusals.push(refuse(RULES.MANIFEST, MANIFEST_PATH, message));
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    atManifest('the manifest must be a JSON object with in and out lists');
    return refusals;
  }
  for (const key of Object.keys(manifest)) {
    if (!TOP_LEVEL_KEYS.has(key)) atManifest(`unknown top-level key "${key}"`);
  }
  const seen = new Map();
  for (const side of ['in', 'out']) {
    const list = manifest[side];
    if (!Array.isArray(list)) {
      atManifest(`"${side}" must be a list of entries`);
      continue;
    }
    list.forEach((entry, i) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        atManifest(`${side}[${i}] must be an object with path and why`);
        return;
      }
      const label = typeof entry.path === 'string' && entry.path !== '' ? entry.path : `${side}[${i}]`;
      const atEntry = message => refusals.push(refuse(RULES.MANIFEST, label, `${side} entry: ${message}`));
      for (const key of Object.keys(entry)) {
        if (!ENTRY_KEYS[side].has(key)) atEntry(`unknown key "${key}"`);
      }
      const problem = pathProblem(entry.path);
      if (problem) atEntry(problem);
      if (typeof entry.why !== 'string' || entry.why.trim() === '') atEntry('needs a one-line why');
      else if (/[\r\n]/.test(entry.why)) atEntry('why must be one line');
      if (!problem) {
        if (seen.has(entry.path)) atEntry(`the same path is already a ${seen.get(entry.path)} entry`);
        else seen.set(entry.path, side);
      }
    });
  }
  refusals.push(...validateExceptions(manifest.exceptions));
  return refusals;
}

/**
 * Exceptions are optional: `[{ path, rule, literal, why }]`, all four non-empty strings, `path` one
 * file (an exception never covers a tree), `rule` one the engine applies, no exact duplicates.
 */
export function validateExceptions(exceptions) {
  if (exceptions === undefined) return [];
  const refusals = [];
  if (!Array.isArray(exceptions)) {
    return [refuse(RULES.MANIFEST, MANIFEST_PATH, '"exceptions" must be a list of { path, rule, literal, why }')];
  }
  const seen = new Set();
  exceptions.forEach((e, i) => {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) {
      refusals.push(refuse(RULES.MANIFEST, MANIFEST_PATH, `exceptions[${i}] must be an object with path, rule, literal and why`));
      return;
    }
    const label = typeof e.path === 'string' && e.path !== '' ? e.path : `exceptions[${i}]`;
    const at = message => refusals.push(refuse(RULES.MANIFEST, label, `exception: ${message}`));
    for (const key of Object.keys(e)) if (!EXCEPTION_KEYS.includes(key)) at(`unknown key "${key}"`);
    for (const key of EXCEPTION_KEYS) {
      if (typeof e[key] !== 'string' || e[key].trim() === '') at(`needs a non-empty ${key}`);
    }
    if (typeof e.why === 'string' && /[\r\n]/.test(e.why)) at('why must be one line');
    if (typeof e.path === 'string' && e.path !== '') {
      const problem = pathProblem(e.path);
      if (problem) at(problem);
      else if (isTreeEntry(e.path)) at('an exception names one file, not a tree');
    }
    if (typeof e.rule === 'string' && e.rule !== '' && !EXCEPTION_RULES.has(e.rule)) at(`unknown rule "${e.rule}"`);
    const key = JSON.stringify([e.path, e.rule, e.literal]);
    if (seen.has(key)) at('the same path, rule and literal are already excepted');
    seen.add(key);
  });
  return refusals;
}

/** Parses manifest text: `{ manifest, refusals }`; manifest is null when it cannot be used. */
export function parseManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    return { manifest: null, refusals: [refuse(RULES.MANIFEST, MANIFEST_PATH, `not valid JSON: ${err.message}`)] };
  }
  const refusals = validateManifest(manifest);
  return { manifest: refusals.length ? null : manifest, refusals };
}

/**
 * Classifies one tracked path: `{ verdict: 'in' | 'out' | null, entry }`. `out` wins over `in`
 * whatever the specificity; null means no entry covers it (unclassified).
 */
export function classifyPath(manifest, filePath) {
  const out = manifest.out.find(e => entryCovers(e.path, filePath));
  if (out) return { verdict: 'out', entry: out };
  const inEntry = manifest.in.find(e => entryCovers(e.path, filePath));
  if (inEntry) return { verdict: 'in', entry: inEntry };
  return { verdict: null, entry: null };
}

/**
 * Entries that name a file where the commit holds a tree (`lib` for `lib/a.js`): the entry would
 * match nothing and the tree would read unclassified, so it refuses with the fix.
 */
export function entryKindRefusals(manifest, trackedPaths) {
  const dirs = new Set();
  for (const p of trackedPaths) {
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) dirs.add(p.slice(0, i));
  }
  const refusals = [];
  for (const side of ['in', 'out']) {
    for (const entry of manifest[side]) {
      if (!isTreeEntry(entry.path) && dirs.has(entry.path)) {
        refusals.push(refuse(RULES.MANIFEST, entry.path, `${side} entry names a tree as a file; write it "${entry.path}/"`));
      }
    }
  }
  return refusals;
}
