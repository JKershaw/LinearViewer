// SPDX-License-Identifier: AGPL-3.0-or-later
// The area registry's shape guard (LIN-4693): docs/areas/areas.json keeps one module per pattern line, so two PRs that
// each add a module touch different lines and merge cleanly. Before LIN-4693 most areas held one long `a|b|c|...` line
// that every module PR edited, and any two in flight conflicted (LIN-4686 / #2607 went back to review four times).
// docs/areas/README.md ("The registry") states the rule; this test holds it:
//   a. every area's `match` is an array of strings, each a valid regex;
//   b. within an area the lines are in sorted (code-unit) order with no repeats. In JSON, appending to the end of a list
//      edits the previous last line to add its comma, so without an order rule two appending PRs would still collide
//      there; sorted, a new line has its own slot. Within one area order cannot change what matches (any pattern
//      matching is enough), so sorting is semantics-neutral. Area order (first match wins) is not touched by this rule;
//   c. no single pattern joins more than a handful of names with `|` (at most MAX_PIPES, counting `|` inside groups);
//   d. docs/areas/README.md states that limit, so the README's number cannot drift from MAX_PIPES.
// The checks are one pure function, run on the real file and once per mutation, so each is shown to fail on the defect
// it exists to catch (the pattern tests/unit/area-notes.test.js uses).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, loadAreas } from './helpers/area-registry.js';
import { NOTES_DIR } from '../../lib/prompts/area-note-format.js';

// The ticket's "a handful": at most 4 alternatives in one pattern. The real file sits at zero.
export const MAX_PIPES = 3;

// Plain code-unit order (JS `<`), not localeCompare, so the order does not depend on the machine's locale.
const inOrder = (a, b) => a < b;

/** Unescaped `|` characters in a regex source, outside character classes. */
export function pipeCount(src) {
  let n = 0;
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '|') n++;
  }
  return n;
}

/** One problem per defect, `{ check, area, detail }`; an empty list is a pass. */
export function checkRegistryShape(areas, { maxPipes = MAX_PIPES } = {}) {
  const problems = [];
  for (const area of areas) {
    const name = area.name;
    if (!Array.isArray(area.match) || area.match.some((m) => typeof m !== 'string')) {
      problems.push({ check: 'a', area: name, detail: '`match` is not an array of strings' });
      continue;
    }
    area.match.forEach((m, i) => {
      try { new RegExp(m); } catch (e) {
        problems.push({ check: 'a', area: name, detail: `pattern ${JSON.stringify(m)} is not a valid regex: ${e.message}` });
      }
      const prev = area.match[i - 1];
      if (i > 0 && prev === m) {
        problems.push({ check: 'b', area: name, detail: `pattern ${JSON.stringify(m)} is repeated` });
      } else if (i > 0 && !inOrder(prev, m)) {
        problems.push({ check: 'b', area: name, detail: `pattern ${JSON.stringify(m)} sorts before ${JSON.stringify(prev)}: keep each area's lines in sorted order` });
      }
      const pipes = pipeCount(m);
      if (pipes > maxPipes) {
        problems.push({ check: 'c', area: name, detail: `pattern ${JSON.stringify(m)} joins ${pipes + 1} names with \`|\` (at most ${maxPipes + 1}): add a module as its own line` });
      }
    });
  }
  return problems;
}

/** Check d: the README's sentence about the guard names the limit this file enforces. */
export const statesLimit = (readme, maxPipes = MAX_PIPES) => readme.includes(`more than ${maxPipes + 1} names with \`|\``);

const AREAS = loadAreas();
const README = readFileSync(join(ROOT, NOTES_DIR, 'README.md'), 'utf8');
const clone = () => structuredClone(AREAS);
const checksOf = (problems) => [...new Set(problems.map((p) => p.check))];
// An area with at least two lines, to mutate.
const multi = (areas) => areas.find((a) => a.match.length >= 2);

describe('area registry shape (LIN-4693)', () => {
  test('the real registry passes every check', () => {
    assert.deepEqual(checkRegistryShape(AREAS), []);
  });

  test('two lines swapped in an area fail check b', () => {
    const areas = clone();
    const a = multi(areas);
    [a.match[0], a.match[1]] = [a.match[1], a.match[0]];
    assert.deepEqual(checksOf(checkRegistryShape(areas)), ['b']);
  });

  test('a repeated line fails check b', () => {
    const areas = clone();
    const a = multi(areas);
    a.match.splice(1, 0, a.match[0]);
    assert.deepEqual(checksOf(checkRegistryShape(areas)), ['b']);
    assert.ok(checkRegistryShape(areas).some((p) => /is repeated/.test(p.detail)));
  });

  test('a module appended to the end of an area, out of order, fails check b', () => {
    const areas = clone();
    multi(areas).match.push('^lib/aaa-new-module\\.js$');
    assert.deepEqual(checksOf(checkRegistryShape(areas)), ['b']);
  });

  test('five names joined by `|` in one pattern fail check c, top level or inside a group', () => {
    for (const long of ['^lib/(a|b|c|d|e)\\.js$', '^lib/a\\.js$|^lib/b\\.js$|^lib/c\\.js$|^lib/d\\.js$|^lib/e\\.js$']) {
      const areas = clone();
      areas.at(-1).match = [long];
      assert.deepEqual(checksOf(checkRegistryShape(areas)), ['c'], long);
    }
  });

  test('a handful (four names) is allowed, and `|` inside a character class is not counted', () => {
    const areas = clone();
    areas.at(-1).match = ['^lib/(a|b|c|d)\\.js$', '^lib/x[|]y\\.js$'];
    assert.deepEqual(checkRegistryShape(areas), []);
  });

  test('the README states the limit this guard enforces (check d)', () => {
    assert.ok(statesLimit(README), `docs/areas/README.md must say "more than ${MAX_PIPES + 1} names with \`|\`"`);
    assert.equal(statesLimit(README, MAX_PIPES + 1), false, 'a different limit is not stated');
  });

  test('a non-array `match` and an invalid regex fail check a', () => {
    let areas = clone();
    areas.at(-1).match = '^lib/';
    assert.deepEqual(checksOf(checkRegistryShape(areas)), ['a']);
    areas = clone();
    areas.at(-1).match = ['^lib/(unclosed\\.js$'];
    assert.deepEqual(checksOf(checkRegistryShape(areas)), ['a']);
  });
});
