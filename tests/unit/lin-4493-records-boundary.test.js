/**
 * LIN-4493 (piece 2): Records imports only Platform. Every import in lib/records/** and lib/records-store.js is a
 * Node built-in or a sibling inside lib/records/ (for the store, the records modules it reads). The router, the tracker
 * read, askedText, STAGE_KINDS and the workspace-person reader are injected by their callers (routes/proxy.js,
 * server.js), so no edge runs from Records into Agent API, Runs & dispatch, LLM & prompts or the tracker.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILES = [
  ...readdirSync(join(ROOT, 'lib/records')).filter((f) => f.endsWith('.js')).map((f) => `lib/records/${f}`),
  'lib/records-store.js'
];

function importsOf(rel) {
  const src = readFileSync(join(ROOT, rel), 'utf8');
  const specs = [];
  for (const m of src.matchAll(/^\s*import\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  for (const m of src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  return specs;
}

describe('LIN-4493: the Records leaf imports only Platform (built-ins and its own modules)', () => {
  test('lib/records/** and lib/records-store.js are the files under test', () => {
    assert.ok(FILES.includes('lib/records/check.js') && FILES.includes('lib/records-store.js'));
  });

  for (const rel of FILES) {
    test(`${rel} imports only node built-ins and Records' own modules`, () => {
      for (const spec of importsOf(rel)) {
        const ok = spec.startsWith('node:')
          || (rel.startsWith('lib/records/') && /^\.\/[\w.-]+\.js$/.test(spec))
          || (rel === 'lib/records-store.js' && /^\.\/records\/[\w.-]+\.js$/.test(spec))
          // LIN-4624: lib/wire-names.js is a Platform leaf (docs/areas/areas.json) that imports nothing: the stored names
          // and alias helpers every layer reads during the rename window. It is the one Platform module allowed here.
          || spec === (rel === 'lib/records-store.js' ? './wire-names.js' : '../wire-names.js');
        assert.ok(ok, `${rel} imports '${spec}': Records imports only Platform; inject it instead`);
      }
    });
  }

  test('the router, the run seam and the callers stay outside the leaf (they import Records, never the reverse)', () => {
    for (const rel of FILES) {
      for (const spec of importsOf(rel)) assert.ok(!/routes\/|run-records|dispatch-|proxy-|as-asked|stage-writes|prompts\//.test(spec), `${rel} -> ${spec}`);
    }
  });
});

describe('LIN-4494: the records store is written only through lib/records/writes.js', () => {
  const SOURCE_DIRS = ['lib', 'routes', 'scripts'];
  const sourceFiles = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(rel);
    return /\.(m?js)$/.test(e.name) && !/\.test\.m?js$/.test(e.name) ? [rel] : [];
  });

  test('no source file but writes.js calls recordsStore.add/revise/end/link (they check nothing)', () => {
    const files = [...SOURCE_DIRS.flatMap(sourceFiles), 'server.js'].filter((rel) => rel !== 'lib/records/writes.js');
    assert.ok(files.length > 100, 'the scan sees the source tree');
    const offenders = files.filter((rel) => /\brecordsStore\??\.(add|revise|end|link)\(/.test(readFileSync(join(ROOT, rel), 'utf8')));
    assert.deepEqual(offenders, [], 'write through lib/records/writes.js, which checks first');
    assert.match(readFileSync(join(ROOT, 'lib/records/writes.js'), 'utf8'), /\brecordsStore\.add\(/, 'the guard looks for the spelling writes.js really uses');
  });
});
