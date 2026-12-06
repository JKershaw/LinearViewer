// SPDX-License-Identifier: AGPL-3.0-or-later
// Checks on the finished stage (LIN-4752, plan-62ae5ffb item 12). Each reads the built stage, never
// the source, and refuses with the shared ExportRefusal:
//
//   import-missing  a shipped JS file imports a stage path the stage lacks (names importer and target);
//                   import-shaped text in a string or comment refuses only when it names a file the
//                   source commit tracks and the stage lacks (LIN-4754)
//   required-file   README.md, package.json, LICENSE or CONTRIBUTING.md missing at the root
//   font-licence    a *.woff2 ships with no SIL Open Font License text anywhere in the stage
//   package-files   a path package.json `files` names matches nothing in the stage
import { existsSync, readFileSync, statSync } from 'node:fs';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { extname, join, posix } from 'node:path';
import { RULES, refuse } from './refusal.mjs';
import { isBinary } from './rules.mjs';

export const REQUIRED_ROOT_FILES = Object.freeze(['README.md', 'package.json', 'LICENSE', 'CONTRIBUTING.md']);
// The folder the server serves at its root (server.js: express.static('public')).
const STATIC_ROOT = 'public';
export const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
// What Node's CommonJS resolver tries for an extensionless require; ESM specifiers carry their
// extension, so for them the exact path is the only candidate that matters.
const RESOLVE_SUFFIXES = ['', '.js', '.mjs', '.cjs', '.json', '/index.js', '/index.mjs', '/index.cjs'];

const IMPORT_PATTERNS = [
  // import x from '…', import { a } from '…', export * from '…', export { a } from '…' (multi-line too)
  /(?:^|[\s;}])(?:import|export)\s+[^'"`;]*?\bfrom\s*(['"])([^'"\n]+)\1/g,
  // import '…' (side effect)
  /(?:^|[\s;}])import\s*(['"])([^'"\n]+)\1/g,
  // import('…') and require('…') with a literal specifier (a template with ${} is not a literal)
  /\b(?:import|require)\s*\(\s*(['"`])([^'"`\n$]+)\1\s*\)/g,
];

/** Every literal module specifier in a JS source, in order of appearance, deduplicated. */
export function importSpecifiers(source) {
  const found = new Set();
  for (const re of IMPORT_PATTERNS) {
    re.lastIndex = 0;
    for (const m of source.matchAll(re)) found.add(m[2]);
  }
  return [...found];
}

/**
 * The repo-relative path a specifier points at, or null when the specifier does not name a stage
 * path: bare package names (`express`, `@scope/x`), builtins (`node:fs`), URLs, and absolute `/…`
 * specifiers outside `public/`. An absolute `/x` is a server URL, not a repo path; server.js serves
 * `public/` at the root (express.static('public')), so in a browser module under `public/` it
 * names `public/x`. Other absolute URLs, and URL references in HTML strings (a `<script src>` in
 * lib/components), are not read here: served assets are left to P6's pack smoke.
 */
export function resolveSpecifier(importer, specifier) {
  const clean = specifier.split(/[?#]/)[0];
  if (clean.startsWith('/') && !clean.startsWith('//') && importer.startsWith(`${STATIC_ROOT}/`)) {
    return posix.normalize(posix.join(STATIC_ROOT, clean));
  }
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  return posix.normalize(posix.join(posix.dirname(importer), clean));
}

// Parse options that accept every shipped module and script shape: a hashbang, top-level await or
// return, and import/export anywhere (a CommonJS file read as a module parses as a script instead).
const PARSE_OPTIONS = {
  ecmaVersion: 'latest', allowHashBang: true, allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
  allowImportExportEverywhere: true,
};

const literalString = node => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};

/**
 * The specifiers a JS source really imports, read from its syntax tree: import and export-from
 * declarations, `import('…')` and `require('…')` with a literal specifier. Null when the source does
 * not parse (the caller then treats every import-shaped text as an import: it fails closed). Text
 * that only looks like an import (inside a string, a template's text or a comment) is not in it:
 * that is a test fixture or a census pattern, not something the file loads (LIN-4754).
 */
export function codeImportSpecifiers(source) {
  let ast = null;
  for (const sourceType of ['module', 'script']) {
    try {
      ast = acorn.parse(source, { ...PARSE_OPTIONS, sourceType });
      break;
    } catch {
      // try the next source type
    }
  }
  if (!ast) return null;
  const found = new Set();
  walk.full(ast, node => {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') && node.source) {
      found.add(node.source.value);
    } else if (node.type === 'ImportExpression') {
      const s = literalString(node.source);
      if (s !== null) found.add(s);
    } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length === 1) {
      const s = literalString(node.arguments[0]);
      if (s !== null) found.add(s);
    }
  });
  return found;
}

const resolvesIn = (target, paths) => RESOLVE_SUFFIXES.some(s => paths.has(target + s));

/**
 * import-missing over the stage. A real import (codeImportSpecifiers) of a stage path the stage
 * lacks refuses, whether or not the source tracks it. Import-shaped text that is not a real import
 * (a string, a template's text, a comment) refuses only when it names a file the source commit
 * tracks and the stage lacks: the manifest withheld something that text may load at run time (a
 * `node -e` line, an eval'd fixture), while a path nothing tracks was never the export's to keep.
 * Without `tracked` every import-shaped text counts as an import (the check before LIN-4754).
 */
function importRefusals(stageDir, shipped, tracked) {
  const present = new Set(shipped);
  const trackedSet = tracked ? new Set(tracked) : null;
  const refusals = [];
  for (const importer of shipped) {
    if (!SCRIPT_EXTENSIONS.has(extname(importer))) continue;
    const buffer = readFileSync(join(stageDir, importer));
    if (isBinary(importer, buffer)) continue;
    const source = buffer.toString('utf8');
    const code = trackedSet ? codeImportSpecifiers(source) : null;
    const specifiers = new Set([...importSpecifiers(source), ...(code ?? [])]);
    for (const specifier of specifiers) {
      const target = resolveSpecifier(importer, specifier);
      if (target === null) continue;
      if (!target.startsWith('../') && resolvesIn(target, present)) continue;
      const isImport = code === null || code.has(specifier);
      if (!isImport && (target.startsWith('../') || !resolvesIn(target, trackedSet))) continue;
      const message = isImport
        ? `imports "${specifier}", which resolves to ${target}, and the stage lacks it`
        : `holds "${specifier}" in a string or comment, which names ${target}, a tracked file the stage lacks`;
      const r = refuse(RULES.IMPORT_MISSING, importer, message);
      r.target = target;
      refusals.push(r);
    }
  }
  return refusals;
}

function requiredFileRefusals(shipped) {
  const present = new Set(shipped);
  return REQUIRED_ROOT_FILES.filter(f => !present.has(f))
    .map(f => refuse(RULES.REQUIRED_FILE, f, `every release needs ${f} at the root`));
}

/**
 * True when a text is the SIL Open Font License itself, not a mention of it: its title with the
 * version, and the licence's own section headings.
 */
export function isOflText(text) {
  const t = text.replace(/\s+/g, ' ').toUpperCase();
  return /SIL OPEN FONT LICEN[CS]E,? VERSION 1\.1/.test(t)
    && t.includes('PERMISSION & CONDITIONS')
    && t.includes('TERMINATION')
    && t.includes('DISCLAIMER');
}

function fontLicenceRefusals(stageDir, shipped) {
  const fonts = shipped.filter(p => extname(p).toLowerCase() === '.woff2');
  if (!fonts.length) return [];
  const hasOfl = shipped.some(p => {
    const buffer = readFileSync(join(stageDir, p));
    return !isBinary(p, buffer) && isOflText(buffer.toString('utf8'));
  });
  if (hasOfl) return [];
  return fonts.map(f => refuse(RULES.FONT_LICENCE, f, 'a .woff2 font ships but no SIL Open Font License text is in the stage'));
}

const isGlob = s => /[*?[\]{}]/.test(s);

/** A package.json `files` glob as a regex over repo-relative paths (`**` any depth, `*` and `?` within a segment). */
export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?:/.*)?$`);
}

function packageFilesRefusals(stageDir, shipped) {
  const pkgPath = join(stageDir, 'package.json');
  if (!existsSync(pkgPath) || !statSync(pkgPath).isFile()) return []; // required-file refuses it
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return [refuse(RULES.PACKAGE_FILES, 'package.json', `package.json is not valid JSON: ${err.message}`)];
  }
  if (pkg.files === undefined) return [];
  if (!Array.isArray(pkg.files) || pkg.files.some(f => typeof f !== 'string')) {
    return [refuse(RULES.PACKAGE_FILES, 'package.json', '"files" must be a list of strings')];
  }
  const refusals = [];
  for (const raw of pkg.files) {
    if (raw.startsWith('!')) continue; // a negation removes files; it names nothing that must exist
    const entry = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (entry === '' || entry === '.') continue;
    const matches = isGlob(entry)
      ? (re => shipped.some(p => re.test(p)))(globToRegex(entry))
      : shipped.some(p => p === entry || p.startsWith(entry + '/'));
    if (!matches) refusals.push(refuse(RULES.PACKAGE_FILES, raw, `package.json "files" names ${raw}, and nothing in the stage matches it`));
  }
  return refusals;
}

/**
 * Every stage check over a built stage, in a fixed order. `tracked` (every path the source commit
 * tracks) lets import-missing tell a withheld file from a path nothing tracks; see importRefusals.
 */
export function stageCheckRefusals({ stageDir, shipped, tracked }) {
  return [
    ...requiredFileRefusals(shipped),
    ...importRefusals(stageDir, shipped, tracked),
    ...fontLicenceRefusals(stageDir, shipped),
    ...packageFilesRefusals(stageDir, shipped),
  ];
}
