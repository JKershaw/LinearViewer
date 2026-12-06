// SPDX-License-Identifier: AGPL-3.0-or-later
// The export manifest (LIN-4752, plan-62ae5ffb item 3): `scripts/export/manifest.json` says, for
// every tracked path, whether it goes (`in`) or stays (`out`). An entry is a file (`README.md`) or a
// tree (`lib/`, ending in `/`), each with a one-line `why`. `out` wins over `in` whatever the
// specificity, and a tracked path no entry covers is "unclassified": the export refuses it, so a new
// file stays out until someone classifies it on purpose.
//
// The shape is strict (an unknown key refuses) so a typo cannot pass as an entry.
//
// Papers and essays (plan item 4): everything under a held root (HELD_ROOTS: docs/papers/,
// docs/archive/) stays out unless a `papers` entry names it, one file at a time, with `cleared-by`
// (the LIN-4609 decision that cleared it) and every figure it uses. Pinned paths (item 5): an `out`
// entry may carry `pinned` (a note naming the ticket that holds it, e.g. dispatcher/ for LIN-4723);
// no `in` entry or paper may overlap a pinned path in either direction.
//
// The release identity (LIN-4753, item 9): an optional `release` object, `{ name, email }`, the
// fixed name and GitHub noreply address every release commit and tag carry. A manifest without it
// stages; a release refuses without it (release.mjs). When present its shape is strict.
import { HELD_ROOTS, MANIFEST_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';
import { CONTENT_RULES } from './rules.mjs';

export const TOP_LEVEL_KEYS = new Set(['in', 'out', 'exceptions', 'papers', 'release']);
export const RELEASE_KEYS = ['name', 'email'];
// A GitHub noreply address: `<login>@users.noreply.github.com`, or the newer `<id>+<login>@…`.
export const NOREPLY_EMAIL = /^(?:\d+\+)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})@users\.noreply\.github\.com$/;
export const ENTRY_KEYS = { in: new Set(['path', 'why']), out: new Set(['path', 'why', 'pinned']) };
export const PAPER_KEYS = new Set(['path', 'figures', 'cleared-by', 'why']);
export const EXCEPTION_KEYS = ['path', 'rule', 'literal', 'why'];
// The rules an exception may name: the engine's content rules, one list.
export const EXCEPTION_RULES = new Set(CONTENT_RULES);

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
  refusals.push(...validateExceptions(manifest.exceptions), ...validateRelease(manifest.release));
  if (Array.isArray(manifest.in) && Array.isArray(manifest.out)) {
    const wellFormed = e => e && typeof e === 'object' && typeof e.path === 'string';
    const shaped = { ...manifest, in: manifest.in.filter(wellFormed), out: manifest.out.filter(wellFormed) };
    refusals.push(...validatePinned(shaped), ...validatePapers(shaped), ...pinnedOverlapRefusals(shaped));
  }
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

/**
 * The release identity is optional: `{ name, email }`, a one-line name with no `<` or `>` (it is
 * written into `Name <email>`), and a GitHub noreply address, so no real address ever ships.
 */
export function validateRelease(release) {
  if (release === undefined) return [];
  const at = message => refuse(RULES.MANIFEST, MANIFEST_PATH, `release: ${message}`);
  if (release === null || typeof release !== 'object' || Array.isArray(release)) return [at('must be an object with name and email')];
  const refusals = [];
  for (const key of Object.keys(release)) if (!RELEASE_KEYS.includes(key)) refusals.push(at(`unknown key "${key}"`));
  const { name, email } = release;
  if (typeof name !== 'string' || name.trim() === '' || name !== name.trim()) refusals.push(at('needs a name with no leading or trailing space'));
  else if (/[<>\r\n]/.test(name)) refusals.push(at('name must be one line with no < or >'));
  if (typeof email !== 'string' || !NOREPLY_EMAIL.test(email)) {
    refusals.push(at('email must be a GitHub noreply address (<login>@users.noreply.github.com or <id>+<login>@users.noreply.github.com)'));
  }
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
 * Classifies one tracked path: `{ verdict: 'in' | 'out' | null, entry }`, first match wins:
 *   1. an out entry covers it: out (out wins over in whatever the specificity);
 *   2. a papers entry names it (the paper or a figure): in;
 *   3. it is under a held root (docs/papers/, docs/archive/): out, held back until cleared;
 *   4. an in entry covers it: in;
 *   5. nothing does: null, unclassified.
 */
export function classifyPath(manifest, filePath) {
  const out = manifest.out.find(e => entryCovers(e.path, filePath));
  if (out) return { verdict: 'out', entry: out };
  const paperEntry = (manifest.papers ?? []).find(p => p.path === filePath || p.figures.includes(filePath));
  if (paperEntry) return { verdict: 'in', entry: paperEntry };
  if (isHeld(filePath)) return { verdict: 'out', entry: null, held: true };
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

/** True when two manifest paths (files or trees) share any file: equal, or one tree holds the other. */
export function pathsOverlap(a, b) {
  return a === b || (isTreeEntry(a) && b.startsWith(a)) || (isTreeEntry(b) && a.startsWith(b));
}

export const isHeld = filePath => HELD_ROOTS.some(root => filePath.startsWith(root));

/** `pinned` is optional on an out entry; when present it is a one-line note naming what holds it. */
export function validatePinned(manifest) {
  const refusals = [];
  for (const entry of manifest.out) {
    if (entry.pinned === undefined) continue;
    if (typeof entry.pinned !== 'string' || entry.pinned.trim() === '' || /[\r\n]/.test(entry.pinned)) {
      refusals.push(refuse(RULES.MANIFEST, entry.path, 'out entry: pinned must be a one-line note naming the ticket that holds the path'));
    }
  }
  return refusals;
}

/** Every path a papers entry ships: the paper and each figure. */
export function papersPaths(manifest) {
  return (manifest.papers ?? []).flatMap(p => [p.path, ...p.figures]);
}

/**
 * Papers: optional list of { path, figures, cleared-by, why? }. path and each figure name one file;
 * figures is a list (empty for a paper with none); cleared-by is the LIN-4609 decision id, one token.
 * A path named twice refuses. An `in` entry at or inside a held root refuses: those files ship only
 * through this list, never by a plain entry.
 */
export function validatePapers(manifest) {
  const refusals = [];
  const papers = manifest.papers;
  if (papers !== undefined && !Array.isArray(papers)) {
    return [refuse(RULES.PAPER, MANIFEST_PATH, '"papers" must be a list of { path, figures, cleared-by }')];
  }
  const seen = new Set();
  (papers ?? []).forEach((p, i) => {
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      refusals.push(refuse(RULES.PAPER, MANIFEST_PATH, `papers[${i}] must be an object with path, figures and cleared-by`));
      return;
    }
    const label = typeof p.path === 'string' && p.path !== '' ? p.path : `papers[${i}]`;
    const at = message => refusals.push(refuse(RULES.PAPER, label, `papers entry: ${message}`));
    for (const key of Object.keys(p)) if (!PAPER_KEYS.has(key)) at(`unknown key "${key}"`);
    const cleared = p['cleared-by'];
    if (typeof cleared !== 'string' || cleared.trim() === '') at('needs cleared-by: the LIN-4609 decision that cleared it');
    else if (/\s/.test(cleared)) at('cleared-by is one decision id, with no spaces');
    if (p.why !== undefined && (typeof p.why !== 'string' || p.why.trim() === '' || /[\r\n]/.test(p.why))) at('why, when given, is one line');
    if (!Array.isArray(p.figures)) at('needs figures: a list naming each figure it uses (empty when it has none)');
    const files = [p.path, ...(Array.isArray(p.figures) ? p.figures : [])];
    files.forEach(f => {
      const problem = pathProblem(f);
      if (problem) at(`${typeof f === 'string' ? f : String(f)}: ${problem}`);
      else if (isTreeEntry(f)) at(`${f}: a paper or figure is one file, not a tree`);
      else if (seen.has(f)) at(`${f} is named by another papers entry`);
      else seen.add(f);
    });
  });
  for (const entry of manifest.in) {
    if (HELD_ROOTS.some(root => entry.path.startsWith(root))) {
      refusals.push(refuse(RULES.PAPER, entry.path, 'in entry inside a held tree; papers and archive files ship only through the papers list'));
    }
  }
  return refusals;
}

/** An in entry, a paper or a figure overlapping a pinned out entry refuses, in either direction. */
export function pinnedOverlapRefusals(manifest) {
  const pinned = manifest.out.filter(e => typeof e.pinned === 'string' && e.pinned.trim() !== '');
  if (!pinned.length) return [];
  const refusals = [];
  const candidates = [
    ...manifest.in.map(e => ({ path: e.path, what: 'in entry' })),
    ...(Array.isArray(manifest.papers) ? papersPaths(manifest).filter(f => typeof f === 'string').map(f => ({ path: f, what: 'papers entry' })) : []),
  ];
  for (const c of candidates) {
    for (const pin of pinned) {
      if (pathsOverlap(c.path, pin.path)) {
        refusals.push(refuse(RULES.PINNED, c.path, `${c.what} overlaps ${pin.path}, which is pinned out (${pin.pinned})`));
      }
    }
  }
  return refusals;
}

/** Papers entry files that are not tracked files at the source commit. */
export function papersExistenceRefusals(manifest, trackedPaths) {
  const tracked = new Set(trackedPaths);
  return papersPaths(manifest).filter(f => !tracked.has(f))
    .map(f => refuse(RULES.PAPER, f, 'a papers entry names this file, and the source commit does not track it'));
}
