// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * CI wiring, enforced (LIN-4441).
 *
 * `ci-success` is the one check branch protection requires (ruleset 17491666),
 * so a job that is not wired into it can go red without blocking a merge. This
 * file reads .github/workflows/test.yml, and for the last check every workflow
 * file, as text (the files' own two-space job shape, so no YAML parser is
 * needed) and checks four things:
 *
 *   - every job except `ci-success` is listed in its `needs`, tested in its
 *     shell condition and named in its failure message;
 *   - the two unit arms are separate jobs with distinct environments, and both
 *     Mongo services use the same image and tunable (LIN-3693 pins production);
 *   - each job the rule set knows about is still present by name;
 *   - every job in every workflow under .github/workflows/ runs on the one
 *     machine expression, `${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}` (LIN-4744),
 *     so one repo variable moves all of CI between GitHub's machines and the
 *     self-hosted Actions runners, and no job is left behind billing GitHub.
 *
 * `unwiredJobs` is the single rule. The first test runs it on the real file;
 * the broken-input tests run it on copies with one wire cut, each of which must
 * name the job, so a loosened rule cannot pass vacuously.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/ci-workflow.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const WORKFLOW = '.github/workflows/test.yml';
const GATE = 'ci-success';
const UNIT_ARMS = { unit: 'Unit tests', 'unit-proxy': 'Unit tests (proxy, clock +400d)' };
// The one place a job's machine is chosen (LIN-4744). Unset, CI runs on GitHub's machines;
// set to the self-hosted runners' label (`harbour-ci`), every job runs on them.
const RUNS_ON = "${{ vars.CI_RUNS_ON || 'ubuntu-latest' }}";

// Job key -> its block of text, from the line after `jobs:` to the next job key.
export function jobBlocks(text) {
  const lines = text.split('\n');
  const blocks = new Map();
  let current = null;
  let inJobs = false;
  for (const line of lines) {
    if (line === 'jobs:') { inJobs = true; continue; }
    if (!inJobs) continue;
    const key = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (key) { current = key[1]; blocks.set(current, []); continue; }
    if (current) blocks.get(current).push(line);
  }
  return new Map([...blocks].map(([name, body]) => [name, body.join('\n')]));
}

// The jobs, other than the gate, that the gate does not wire in: missing from its `needs`,
// not tested in its shell condition, or not named in its failure message.
export function unwiredJobs(text) {
  const jobs = jobBlocks(text);
  const gate = jobs.get(GATE) ?? '';
  const needs = /^ {4}needs: \[([^\]]*)\]/m.exec(gate)?.[1].split(',').map((s) => s.trim()) ?? [];
  return [...jobs.keys()].filter((job) => job !== GATE).filter((job) => !(
    needs.includes(job)
    && new RegExp(`needs\\.${job}\\.result \\}\\}" != "success"`).test(gate)
    && new RegExp(`[ (,]${job}=`).test(gate)
  ));
}

// Every Mongo service in the file, as { job, image, tunable }.
export function mongoServices(text) {
  const out = [];
  for (const [job, body] of jobBlocks(text)) {
    if (!/^ {4}services:/m.test(body)) continue;
    const image = /image: (\S+)/.exec(body)?.[1] ?? null;
    const tunable = /GLIBC_TUNABLES: (\S+)/.exec(body)?.[1] ?? null;
    out.push({ job, image, tunable });
  }
  return out;
}

// Every job, in every workflow given, whose machine is not the one expression: `file: job (runs-on: …)`.
// A literal label, a matrix value or a missing runs-on (a `uses:` job) is each named.
export function jobsOffTheSwitch(workflows) {
  const out = [];
  for (const [file, text] of Object.entries(workflows)) {
    for (const [job, body] of jobBlocks(text)) {
      const runsOn = /^ {4}runs-on:(.*)$/m.exec(body)?.[1].trim() ?? null;
      if (runsOn !== RUNS_ON) out.push(`${file}: ${job} (runs-on: ${runsOn ?? 'none'})`);
    }
  }
  return out;
}

// Every workflow file, read at run time, so a workflow added later is covered without editing this test.
function allWorkflows() {
  const dir = new URL('.github/workflows/', root);
  return Object.fromEntries(readdirSync(dir).filter((n) => /\.ya?ml$/.test(n)).sort()
    .map((n) => [n, readFileSync(new URL(n, dir), 'utf8')]));
}

const workflow = readFileSync(new URL(WORKFLOW, root), 'utf8');

test('every job except the gate is wired into ci-success: needs, shell condition and failure message', () => {
  assert.deepEqual(unwiredJobs(workflow), []);
});

test('the gate is the only job that reads the others: a job missing from any of its three places is named', () => {
  const cut = {
    needs: workflow.replace('needs: [unit, unit-proxy, e2e, secret-scan]', 'needs: [unit, e2e, secret-scan]'),
    condition: workflow.replace(' || [ "${{ needs.unit-proxy.result }}" != "success" ]', ''),
    message: workflow.replace(', unit-proxy=${{ needs.unit-proxy.result }}', ''),
  };
  for (const [where, text] of Object.entries(cut)) {
    assert.notEqual(text, workflow, `${where}: the cut applied`);
    assert.deepEqual(unwiredJobs(text), ['unit-proxy'], `cut from ${where}`);
  }
});

test('a new job added with no wiring is named, whatever its name', () => {
  const added = workflow.replace('  e2e:\n', `  lint:\n    name: Lint\n    runs-on: ${RUNS_ON}\n    steps:\n      - run: npm run lint\n\n  e2e:\n`);
  assert.deepEqual(unwiredJobs(added), ['lint']);
});

test('both unit arms exist as separate jobs under their names, and each keeps its own environment', () => {
  const jobs = jobBlocks(workflow);
  for (const [job, name] of Object.entries(UNIT_ARMS)) {
    assert.ok(jobs.has(job), `job ${job} exists`);
    assert.match(jobs.get(job), new RegExp(`^ {4}name: ${name.replace(/[()+]/g, '\\$&')}$`, 'm'), `${job} is named "${name}"`);
  }
  assert.match(jobs.get('unit'), /npm run test:hermetic:keyed/);
  assert.doesNotMatch(jobs.get('unit'), /CLOCK_SHIFT_DAYS|test:hermetic:proxy/, 'the keyed arm stays on the real clock with no proxy arm');
  assert.match(jobs.get('unit-proxy'), /npm run test:hermetic:proxy/);
  assert.match(jobs.get('unit-proxy'), /CLOCK_SHIFT_DAYS: 400/);
  assert.doesNotMatch(jobs.get('unit-proxy'), /test:hermetic:keyed/);
});

test('both unit jobs run a Mongo service on the same image and tunable (LIN-3693)', () => {
  const services = mongoServices(workflow);
  assert.deepEqual(services.map((s) => s.job).sort(), ['unit', 'unit-proxy']);
  for (const s of services) {
    assert.equal(s.image, 'mongo:8.0.32', `${s.job} image`);
    assert.equal(s.tunable, 'glibc.pthread.rseq=1', `${s.job} tunable`);
  }
});

test('the drift check catches a unit job whose Mongo image moves alone', () => {
  const drifted = workflow.replace(/(  unit-proxy:[\s\S]*?image: )mongo:8\.0\.32/, '$1mongo:8.0.33');
  assert.notEqual(drifted, workflow, 'the drift applied');
  const images = mongoServices(drifted).map((s) => s.image);
  assert.ok(new Set(images).size > 1, 'the two services now differ');
});

test('every job in every workflow runs on the one machine expression (LIN-4744)', () => {
  const workflows = allWorkflows();
  assert.deepEqual(Object.keys(workflows), ['node-lts-scheduled.yml', 'secret-scan-scheduled.yml', 'test.yml'], 'the scan sees the three workflows');
  const jobs = Object.entries(workflows).flatMap(([file, text]) => [...jobBlocks(text).keys()].map((job) => `${file}: ${job}`));
  assert.equal(jobs.length, 7, `seven jobs today: ${jobs.join(', ')}`);
  assert.deepEqual(jobsOffTheSwitch(workflows), []);
});

test('a job that names its own machine is named: a literal in test.yml, a literal in a scheduled file, the runner label, a matrix value', () => {
  const workflows = allWorkflows();
  const off = (file, from, to) => {
    const copy = { ...workflows };
    const n = copy[file].split(from).length - 1;
    assert.ok(n >= 1, `${file}: "${from}" is in the file`);
    copy[file] = copy[file].replace(from, to);
    return jobsOffTheSwitch(copy);
  };
  const first = `    runs-on: ${RUNS_ON}`;
  assert.deepEqual(off('test.yml', first, '    runs-on: ubuntu-latest'), ['test.yml: unit (runs-on: ubuntu-latest)']);
  assert.deepEqual(off('secret-scan-scheduled.yml', first, '    runs-on: ubuntu-latest'), ['secret-scan-scheduled.yml: scan-public-pages (runs-on: ubuntu-latest)']);
  assert.deepEqual(off('node-lts-scheduled.yml', first, '    runs-on: harbour-ci'), ['node-lts-scheduled.yml: newest-lts (runs-on: harbour-ci)']);
  const e2eHead = '  e2e:\n    name: E2E shard ${{ matrix.shard }}/${{ strategy.job-total }}\n';
  assert.deepEqual(off('test.yml', `${e2eHead}${first}`, `${e2eHead}    runs-on: \${{ matrix.os }}`),
    ['test.yml: e2e (runs-on: ${{ matrix.os }})']);
});

test('a new workflow file is scanned without editing this test, and its job is named', () => {
  const workflows = { ...allWorkflows(), 'lint.yml': 'name: Lint\n\non: [pull_request]\n\njobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run lint\n' };
  assert.deepEqual(jobsOffTheSwitch(workflows), ['lint.yml: lint (runs-on: ubuntu-latest)']);
  const reusable = { ...allWorkflows(), 'call.yml': 'on: [pull_request]\n\njobs:\n  call:\n    uses: ./.github/workflows/test.yml\n' };
  assert.deepEqual(jobsOffTheSwitch(reusable), ['call.yml: call (runs-on: none)']);
});
