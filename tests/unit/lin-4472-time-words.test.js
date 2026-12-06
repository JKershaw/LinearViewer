// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4472: the duration and relative-time wording has one home, lib/time-words.js, served to the browser at
 * /lib/time-words.js and imported by the server and the task page alike. This suite pins the single home (no server
 * module defines or re-exports either name), the values the wording takes, and the one edge the merge changed: a non-finite
 * span. The page's old clock printed `Infinityh` for +Infinity, and fmtDuration reads null there; no page path passes a
 * non-finite span (tickClocks skips an unparsed start, and Date.now() minus a parsed start is finite), so only the
 * shared function's own value changed, and this pins it.
 *
 * Run with: node --test tests/unit/lin-4472-time-words.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtDuration, fmtAge, relativeAgo } from '../../lib/time-words.js';
import { shareTime, tickClocks } from '../../public/task-page.js';
import { createFakeDom } from './helpers/fake-dom.js';

const NOW = new Date('2026-10-26T12:00:00.000Z');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Every server-side .js file: lib/ (recursively), routes/ and server.js. */
function serverFiles() {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.name.endsWith('.js') ? [full] : [];
  });
  return [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'routes')), join(ROOT, 'server.js')];
}

/** The files, other than the leaf, that define or re-export one of the two names. */
function otherHomes(files) {
  const home = /\b(function|const|let|var)\s+(fmtDuration|relativeAgo)\b|export\s*\{[^}]*\b(fmtDuration|relativeAgo)\b[^}]*\}/;
  return files.filter((f) => !f.endsWith(join('lib', 'time-words.js')) && home.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f));
}

describe('LIN-4472 — one home for the duration and relative-time words', () => {
  test('no server module but the leaf defines or re-exports either name: callers import lib/time-words.js', () => {
    assert.deepEqual(otherHomes(serverFiles()), []);
  });

  test('fmtDuration: the words a span takes, and null when there is no span', () => {
    assert.equal(fmtDuration(0), '0s');
    assert.equal(fmtDuration(999), '1s');
    assert.equal(fmtDuration(59_000), '59s');
    assert.equal(fmtDuration(60_000), '1m');
    assert.equal(fmtDuration(125_000), '2m 5s');
    assert.equal(fmtDuration(3_600_000), '1h');
    assert.equal(fmtDuration(7_380_000), '2h 3m');
    assert.equal(fmtDuration(-1), null);
    assert.equal(fmtDuration(NaN), null);
    assert.equal(fmtDuration(undefined), null);
    assert.equal(fmtDuration(Infinity), null, 'a non-finite span has no words (the page\'s old clock printed "Infinityh")');
  });

  test('fmtAge (LIN-4558): an age rounded to the minute once past one', () => {
    assert.equal(fmtAge(30_000), '30s');
    assert.equal(fmtAge(48 * 60_000 + 12_000), '48m');
    assert.equal(fmtAge(90 * 60_000 + 29_000), '1h 30m');
    assert.equal(fmtAge(-1), null);
    assert.equal(fmtAge(NaN), null);
  });

  test('relativeAgo: the words a moment takes, and null when there is no moment', () => {
    assert.equal(relativeAgo('2026-10-26T11:59:30.000Z', NOW), 'just now');
    assert.equal(relativeAgo('2026-10-26T11:59:00.000Z', NOW), '1 minute ago');
    assert.equal(relativeAgo('2026-10-26T10:00:00.000Z', NOW), '2 hours ago');
    assert.equal(relativeAgo('2026-10-24T12:00:00.000Z', NOW), '2 days ago');
    assert.equal(relativeAgo(null, NOW), null);
    assert.equal(relativeAgo('not a date', NOW), null);
  });

  test('the share list\'s words are relativeAgo\'s, and a moment that does not parse reads as no words', () => {
    const { document } = createFakeDom();
    assert.equal(shareTime(document, '2026-10-26T10:00:00.000Z', NOW).textContent, '2 hours ago');
    assert.equal(shareTime(document, 'not a date', NOW).textContent, '');
  });

  test('the page\'s running clock paints fmtDuration\'s words for every span it can show', (t) => {
    const NOW_MS = Date.parse('2026-10-26T12:00:00.000Z');
    t.mock.method(Date, 'now', () => NOW_MS);
    const { document } = createFakeDom();
    for (const ms of [0, 999, 45_000, 59_000, 60_000, 6 * 60_000, 6 * 60_000 + 30_000, 59 * 60_000, 60 * 60_000, 4 * 3600_000 + 4 * 60_000, 26 * 3600_000]) {
      const root = document.createElement('div');
      root.innerHTML = `<span data-testid="session-run-elapsed" data-dispatched-at="${new Date(NOW_MS - ms).toISOString()}"></span>`;
      tickClocks(root);
      assert.equal(root.querySelector('[data-testid="session-run-elapsed"]').textContent, `in progress · ${fmtDuration(ms)}`, `${ms} ms`);
    }
  });
});
