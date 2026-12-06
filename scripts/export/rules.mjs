// SPDX-License-Identifier: AGPL-3.0-or-later
// The export's one privacy rules engine (LIN-4752, plan-62ae5ffb items 6-7). Three rules over three
// surfaces, every hit an ExportRefusal naming the rule and the path:
//
//   rules     nickname       the owner's nickname, case-insensitive, as part of any token (a handle,
//                            a product name, a domain all carry it)
//             personal-path  a home directory with a real-looking name: /Users/<name>/, /home/<name>/,
//                            C:\Users\<name>\ (also written with / or doubled \ as in JSON). A name is
//                            [A-Za-z0-9._-]+, so placeholders such as <name>, $USER or {user} pass
//             denylist       account ids and handles, case-insensitive, as a whole token
//   surfaces  contents of text files (a binary is never read as text), file names (the repo-relative
//             path), and arbitrary text (checkText: P4 runs it on the commit message and the tag)
//
// The nickname terms and the denylist come from ONE data file (RULES_DATA_PATH), which is itself
// `out`: no literal the rules look for is spelled in this module, so the engine can ship clean. The
// data file showing up in the stage, at its own path or copied anywhere else, refuses.
//
// Exceptions live in the manifest as { path, rule, literal, why }. One excuses that exact literal
// under that rule in that one file, nothing more: the same literal in another file still refuses, and
// an exception no file needs refuses as unused so the list cannot rot.
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { RULES_DATA_PATH } from './paths.mjs';
import { RULES, refuse } from './refusal.mjs';

export const CONTENT_RULES = Object.freeze([RULES.NICKNAME, RULES.PERSONAL_PATH, RULES.DENYLIST]);
export const RULES_DATA_KEYS = new Set(['nicknames', 'denylist']);

// Read as binary whatever their bytes; anything else is binary only if git would call it so (a NUL in
// the first 8000 bytes).
export const BINARY_EXTENSIONS = new Set([
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.avif',
  '.pdf', '.zip', '.gz', '.tgz', '.br', '.mp3', '.mp4', '.webm', '.wasm',
]);
const BINARY_SNIFF_BYTES = 8000;

export function isBinary(path, buffer) {
  if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return true;
  return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Parses and validates the rules data file: `{ data, refusals }`; data is null when unusable. */
export function parseRulesData(text) {
  const bad = message => ({ data: null, refusals: [refuse(RULES.RULES_DATA, RULES_DATA_PATH, message)] });
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return bad(`not valid JSON: ${err.message}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return bad('must be a JSON object with nicknames and denylist');
  const refusals = [];
  const at = message => refusals.push(refuse(RULES.RULES_DATA, RULES_DATA_PATH, message));
  for (const key of Object.keys(data)) if (!RULES_DATA_KEYS.has(key)) at(`unknown key "${key}"`);
  for (const key of RULES_DATA_KEYS) {
    const list = data[key];
    if (!Array.isArray(list)) at(`"${key}" must be a list of strings`);
    else if (list.some(v => typeof v !== 'string' || v.trim() === '' || v !== v.trim())) at(`"${key}" holds an empty or padded entry`);
  }
  if (!refusals.length && data.nicknames.length === 0) at('"nicknames" must name at least one term: the nickname rule never runs empty');
  return { data: refusals.length ? null : data, refusals };
}

/** The compiled rules for a validated data file: `[{ rule, regex, literalOf }]`. */
export function compileRules(data) {
  const rules = [];
  const nickTerms = data.nicknames.map(escapeRegex).join('|');
  rules.push({
    rule: RULES.NICKNAME,
    // The whole token around the term, so the reported literal reads as written (a handle, a domain).
    regex: new RegExp(`[A-Za-z0-9_.-]*(?:${nickTerms})[A-Za-z0-9_.-]*`, 'gi'),
    literalOf: m => m[0].replace(/^[.-]+|[.-]+$/g, ''),
  });
  rules.push({
    rule: RULES.PERSONAL_PATH,
    regex: /\/(?:Users|users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:(\\\\|\\|\/)Users\1[A-Za-z0-9._-]+\1/g,
    literalOf: m => m[0],
  });
  if (data.denylist.length) {
    const ids = data.denylist.map(escapeRegex).join('|');
    rules.push({
      rule: RULES.DENYLIST,
      regex: new RegExp(`(?<![A-Za-z0-9_])(?:${ids})(?![A-Za-z0-9_])`, 'gi'),
      literalOf: m => m[0],
    });
  }
  return rules;
}

const lineAt = (text, index) => {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
};

/** Every distinct `{ rule, literal, line }` hit in a string (first line each literal is seen on). */
export function findInText(text, rules) {
  const seen = new Map();
  for (const { rule, regex, literalOf } of rules) {
    regex.lastIndex = 0;
    for (const m of text.matchAll(regex)) {
      const literal = literalOf(m);
      const key = `${rule}\0${literal}`;
      if (!seen.has(key)) seen.set(key, { rule, literal, line: lineAt(text, m.index) });
    }
  }
  return [...seen.values()];
}

/**
 * Surface (c): arbitrary text, such as a commit message or a tag. Returns refusals naming `label` as
 * the path; empty means clean. Exceptions never apply here: they excuse a literal in a file.
 * @param {string} text
 * @param {{ nicknames: string[], denylist: string[] }} data a validated rules data file
 * @param {string} [label]
 */
export function checkText(text, data, label = 'text') {
  return findInText(String(text), compileRules(data)).map(hit =>
    refuse(hit.rule, label, `${hit.rule} "${hit.literal}" in ${label} (line ${hit.line})`));
}

/**
 * Surfaces (a) and (b) over a built stage: every shipped path's name, and the contents of every
 * shipped text file. Applies the exceptions and refuses each one no hit used.
 * @param {{ stageDir: string, paths: string[], data: object, exceptions?: Array<{path: string, rule: string, literal: string, why: string}> }} options
 */
export function scanStage({ stageDir, paths, data, exceptions = [] }) {
  const rules = compileRules(data);
  const hits = [];
  for (const path of paths) {
    // A leading / so a root-level home/<name>/ folder reads as the path it is.
    for (const hit of findInText('/' + path, rules)) hits.push({ ...hit, path, surface: 'name' });
    const buffer = readFileSync(join(stageDir, path));
    if (isBinary(path, buffer)) continue;
    for (const hit of findInText(buffer.toString('utf8'), rules)) hits.push({ ...hit, path, surface: 'contents' });
  }
  const used = new Set();
  const refusals = [];
  for (const hit of hits) {
    const i = exceptions.findIndex(e => e.path === hit.path && e.rule === hit.rule && e.literal === hit.literal);
    if (i !== -1) {
      used.add(i);
      continue;
    }
    const where = hit.surface === 'name' ? 'the file name' : `contents (line ${hit.line})`;
    refusals.push(refuse(hit.rule, hit.path, `${hit.rule} "${hit.literal}" in ${where}; remove it, or add an exception with a why`));
  }
  exceptions.forEach((e, i) => {
    if (!used.has(i)) refusals.push(refuse(RULES.UNUSED_EXCEPTION, e.path, `no ${e.rule} hit for "${e.literal}" in this file needs the exception; remove it`));
  });
  return refusals;
}
