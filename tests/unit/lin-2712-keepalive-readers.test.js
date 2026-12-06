// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2712: the census of keepalive-armed routes and who in the browser reads them.
 *
 * `armKeepalive` (lib/http-keepalive.js) commits HTTP 200 once its first-byte flush fires; a later failure then rides
 * inside that 200 as `{ ...body, statusCode }`. The browser reads it through one predicate, `flushedFailureStatus`
 * (public/common.js): window.api uses it, and so does every raw-fetch reader of an armed route. That only holds while
 * every armed route's browser readers are known. "Which browser code reads which route" cannot be derived from source,
 * but "armed and not classified" can: this test fails when a file under routes/ or lib/ (or server.js) calls
 * `armKeepalive(` a different number of times than the table below lists, so whoever arms a new route has to say here
 * whether a browser reads it, and through what.
 *
 * It also pins that the predicate is the only code in public/ that reads `statusCode`, and that each raw-fetch reader
 * named in the table calls it. The behaviour of each reader is witnessed in its own suite (listed per entry).
 *
 * Run with: node --test tests/unit/lin-2712-keepalive-readers.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * Every armed site, by file. `browser` is how a browser reads the route:
 *   - 'window.api': through window.api, which reads a flushed failure itself;
 *   - 'raw': raw fetch, so each `readers` entry (file: function) calls flushedFailureStatus, or settledStatus (which
 *     calls it) when the reader keeps the response's `{ok, status}`;
 *   - 'none': no browser caller (an agent-side proxy route, or a JSON twin of a server-rendered page).
 * Agent-side readers are out of LIN-2712's scope (decision-519d8cff) and tracked as finding-9abfacde.
 */
const ARMED = {
  'lib/dispatch-entrance.js': [
    { route: 'POST /workspace/:urlKey/api/dispatch', browser: 'window.api',
      readers: ['public/common.js: dispatchPrompt', 'public/prompt-section.js: Stop'], witness: 'http-keepalive.test.js' },
    { route: 'POST /workspace/:urlKey/api/dispatch (follow-up)', browser: 'raw',
      readers: ['public/common.js: ReplyDelivery.postDispatch'], witness: 'reply-delivery-contract.test.js' },
  ],
  'routes/dashboard-drilldown.js': [
    { route: 'GET /workspace/:urlKey/api/dashboard/session-context/:runId', browser: 'raw',
      readers: ['public/observation.js: ensureRunContext', 'public/context.js: initSession (window.api)'],
      witness: 'observation-waiting-block.test.js' },
  ],
  'routes/dashboard-effort.js': [
    { route: 'GET /workspace/:urlKey/api/effort-readout', browser: 'none' },
  ],
  'routes/dashboard-feed.js': [
    { route: 'GET /workspace/:urlKey/api/dashboard/sessions', browser: 'raw',
      readers: ['public/observation.js: pollRuns', 'public/observation.js: loadMoreArchive', 'public/observation.js: pollWaitingSupplement'],
      witness: 'observation-waiting-block.test.js' },
    { route: 'GET /workspace/:urlKey/api/dashboard/loops', browser: 'none' },
  ],
  'routes/dashboard-kpis.js': [
    { route: 'GET /workspace/:urlKey/api/escalation-kpis', browser: 'none' },
  ],
  'routes/dashboard-rulings.js': [
    { route: 'GET /workspace/:urlKey/api/dashboard/rulings', browser: 'raw',
      readers: ['public/observation.js: pollRulings', 'public/common.js: updateRulingsBadge'],
      witness: 'observation-waiting-block.test.js, rulings-badge-client.test.js' },
  ],
  'routes/dispatch.js': [
    { route: 'GET /workspace/:urlKey/api/dispatch/transcripts', browser: 'window.api',
      readers: ['public/transcript-live.js: createTranscriptFollower (fetchJson = window.api)'], witness: 'lin-4560-live-transcripts.test.js' },
  ],
  'routes/proxy-compute.js': [{ route: 'GET /api/proxy/issues/:id/recommend', browser: 'none' }],
  'routes/proxy-dispatch.js': [{ route: 'GET /api/proxy/dispatch/:id?wait', browser: 'none' }],
  'routes/proxy-flight-companion.js': [{ route: 'POST /api/proxy/flight-companion/turn (non-stream)', browser: 'none' }],
  'routes/ship-biscuit.js': [
    { route: 'POST /workspace/:urlKey/api/ship-biscuit/generate', browser: 'raw',
      readers: ['public/ship-biscuit.js: generate'], witness: 'ship-biscuit-parity.test.js' },
  ],
  'routes/workspace-api.js': [
    { route: 'GET /workspace/:urlKey/api/recommend/:issueId', browser: 'none' },
  ],
};

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.js') ? [full] : [];
  });
}

/** Calls of armKeepalive( in source, ignoring comment lines (a JSDoc that names it is not a call). */
function armedCalls(src) {
  return src.split('\n').filter((line) => /\barmKeepalive\(/.test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line)).length;
}

/** The body of a named function: from its declaration to the closing brace at the declaring line's indent. */
function functionBody(src, name) {
  const m = new RegExp(`^([ \\t]*).*\\bfunction\\s+${name}\\s*\\(`, 'm').exec(src);
  assert.ok(m, `${name} not found`);
  const end = src.indexOf(`\n${m[1]}}`, m.index);
  assert.ok(end !== -1, `${name} has no closing brace at its indent`);
  return src.slice(m.index, end);
}

test('every file that arms the JSON keepalive is in the census, with as many entries as it has armed sites', () => {
  const files = [...walk(join(ROOT, 'routes')), ...walk(join(ROOT, 'lib')), join(ROOT, 'server.js')]
    .filter((f) => !f.endsWith('lib/http-keepalive.js'));
  const found = {};
  for (const f of files) {
    const n = armedCalls(readFileSync(f, 'utf8'));
    if (n) found[relative(ROOT, f)] = n;
  }
  const listed = Object.fromEntries(Object.entries(ARMED).map(([f, entries]) => [f, entries.length]));
  assert.deepEqual(found, listed,
    'an armed route was added, moved or removed: classify it in ARMED (who in the browser reads it, and through what), '
    + 'and if a raw-fetch reader reads it, apply flushedFailureStatus there (LIN-2712)');
});

test('every raw-fetch reader in the census applies flushedFailureStatus (directly or through settledStatus)', () => {
  for (const entries of Object.values(ARMED)) {
    for (const entry of entries.filter((e) => e.browser === 'raw')) {
      for (const reader of entry.readers) {
        const [file, rest] = reader.split(': ');
        // A reader tagged '(window.api)' goes through window.api, which applies settledStatus itself (next test), so
        // it only has to still call window.api; every other reader has to apply the predicate on its own.
        const viaApi = rest.endsWith(' (window.api)');
        const fn = viaApi ? rest.slice(0, -' (window.api)'.length) : rest;
        const src = readFileSync(join(ROOT, file), 'utf8');
        const name = fn.includes('.') ? fn.split('.').pop() : fn;
        if (viaApi) {
          assert.match(functionBody(src, name), /\bwindow\.api\(/, `${reader} is tagged window.api but does not call it`);
          continue;
        }
        assert.match(functionBody(src, name), /\b(flushedFailureStatus|settledStatus)\(/, `${reader} reads ${entry.route} without flushedFailureStatus`);
      }
    }
  }
});

test('window.api applies flushedFailureStatus (through settledStatus), so its readers need nothing of their own', () => {
  const common = readFileSync(join(ROOT, 'public/common.js'), 'utf8');
  const start = common.indexOf('window.api = async function api(');
  const body = common.slice(start, common.indexOf('\n};', start));
  assert.match(body, /settledStatus\(response, body\)/);
  assert.match(functionBody(common, 'settledStatus'), /flushedFailureStatus\(body\)/);
});

test('the predicate is the only code in public/ that reads statusCode', () => {
  const readers = [];
  for (const f of walk(join(ROOT, 'public'))) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/\.statusCode\b/.test(line) && !/^\s*(\*|\/\/)/.test(line)) readers.push(`${relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(readers.map((r) => r.replace(/:\d+:/, ':')), ['public/common.js: const code = body.statusCode;']);
});
