// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4753: the tests gate (scripts/export/tests-gate.mjs). The parse of the real test.yml and what
// it refuses, the env built from nothing for each step, the loopback-only Mongo URI, the port probe,
// and the order: every precondition before anything runs, the first failure stops it. Real ports
// 3001-3003 are not touched here (ephemeral ports stand in), so this file never races a release
// test that runs the real gate.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  E2E_PORTS, GATE_JOBS, GATE_SUPPLIED_ENV, gateBaseEnv, isLoopbackHost, mongoUriProblem, parseWorkflowSteps, probePorts, runTestsGate, scalar, stepEnv,
} from '../../scripts/export/tests-gate.mjs';
import {
  FIXTURE_WORKFLOW, RELEASE_IDENTITY, fixtureLock, fixturePackage, gateEnv, makeBareTarget, makeWorkshop, passingTestsGate, refusalKeys,
} from './helpers/export-workshop.js';

const REAL_WORKFLOW = readFileSync(fileURLToPath(new URL('../../.github/workflows/test.yml', import.meta.url)), 'utf8');
// CI builds the unit arms' Mongo URI from the service's published port (LIN-4744); the gate replaces it.
const CI_MONGO_URI = "mongodb://localhost:${{ job.services.mongodb.ports['27017'] }}";
const keys = refusals => refusals.map(r => `${r.rule} ${r.path}`);
const messages = refusals => refusals.map(r => r.message).join('\n');

/** Replaces exactly one occurrence, so a mutation that matches nothing fails loudly instead of testing nothing. */
function mutate(text, from, to) {
  const n = text.split(from).length - 1;
  assert.equal(n, 1, `mutation "${from}" must match the workflow exactly once (matched ${n})`);
  return text.replace(from, to);
}

describe('tests gate: parsing test.yml', () => {
  test('the real test.yml yields exactly unit, unit-proxy and e2e, command and env together, shard dropped', () => {
    const { steps, refusals } = parseWorkflowSteps(REAL_WORKFLOW);
    assert.deepEqual(refusals, []);
    assert.deepEqual(steps.map(s => ({ job: s.job, run: s.run, env: s.env })), [
      { job: 'unit', run: 'npm run test:hermetic:keyed', env: { CI: 'true', MONGODB_TEST_URI: CI_MONGO_URI } },
      { job: 'unit-proxy', run: 'npm run test:hermetic:proxy', env: { CI: 'true', MONGODB_TEST_URI: CI_MONGO_URI, CLOCK_SHIFT_DAYS: '400' } },
      { job: 'e2e', run: 'npx playwright test', env: { SESSION_SECRET: 'test-secret-for-ci' } },
    ]);
  });

  // Each mutation is a CI change the gate would not understand; each must refuse, never parse to fewer steps.
  const MUTATIONS = [
    ['the e2e test step is lost', ['        run: npx playwright test --shard', '        run: echo none --shard'], /job e2e: has 0 test steps/],
    ['the unit-proxy job is lost', ['  unit-proxy:\n', '  unit-proxy-renamed:\n'], /job unit-proxy: not found/],
    ['CLOCK_SHIFT_DAYS is lost from unit-proxy', ['          CLOCK_SHIFT_DAYS: 400\n', ''], /job unit-proxy: its test step lost env CLOCK_SHIFT_DAYS/],
    ['MONGODB_TEST_URI is lost from unit', [
      `        run: npm run test:hermetic:keyed\n        env:\n          CI: true\n          MONGODB_TEST_URI: ${CI_MONGO_URI}\n`,
      '        run: npm run test:hermetic:keyed\n        env:\n          CI: true\n'], /job unit: its test step lost env MONGODB_TEST_URI/],
    ['the e2e env is lost', ['        env:\n          SESSION_SECRET: test-secret-for-ci\n', ''], /job e2e: its test step has no env/],
    ['an env the gate does not know is added', ['          SESSION_SECRET: test-secret-for-ci\n', '          SESSION_SECRET: test-secret-for-ci\n          NEW_FLAG: 1\n'], /job e2e: its test step has env NEW_FLAG, which the gate does not understand/],
    ['a test step is added in another job', ['      - name: Run secret scan over source\n        run: npm run secret-scan\n',
      '      - name: Run secret scan over source\n        run: npm run secret-scan\n      - name: Pack smoke\n        run: npm run test:pack\n'], /job secret-scan: step "Pack smoke" runs tests the gate does not run/],
    ['a second test step in unit', ['        run: npm run test:hermetic:keyed\n', '        run: npm run test:hermetic:keyed\n      - name: More\n        run: npm run test:unit\n'], /job unit: has 2 test steps/],
    ['a test step becomes a multi-line script', ['        run: npm run test:hermetic:proxy\n', '        run: |\n          npm run test:hermetic:proxy\n'], /job unit-proxy: its test step runs a multi-line script/],
    ['an env value becomes an expression', ['          CLOCK_SHIFT_DAYS: 400', '          CLOCK_SHIFT_DAYS: ${{ vars.SHIFT }}'], /env CLOCK_SHIFT_DAYS holds an expression/],
  ];
  for (const [what, [from, to], want] of MUTATIONS) {
    test(`refuses when ${what}`, () => {
      const { steps, refusals } = parseWorkflowSteps(mutate(REAL_WORKFLOW, from, to));
      assert.match(messages(refusals), want);
      assert.ok(refusals.every(r => r.rule === 'tests-workflow' && r.path === '.github/workflows/test.yml'));
      assert.deepEqual(steps, [], 'a refused parse yields no steps to run');
    });
  }

  test('an expression in MONGODB_TEST_URI is not refused: the gate replaces that value with its own loopback URI', () => {
    const { steps, refusals } = parseWorkflowSteps(REAL_WORKFLOW);
    assert.deepEqual(refusals, []);
    assert.deepEqual(GATE_SUPPLIED_ENV, ['MONGODB_TEST_URI']);
    const unit = steps.find(s => s.job === 'unit');
    assert.ok(unit.env.MONGODB_TEST_URI.includes('${{'), 'the real workflow carries the expression');
    assert.equal(stepEnv({}, unit, 'mongodb://127.0.0.1:27017').MONGODB_TEST_URI, 'mongodb://127.0.0.1:27017', 'and the step runs on the export URI');
    const otherKey = mutate(REAL_WORKFLOW, '          SESSION_SECRET: test-secret-for-ci', "          SESSION_SECRET: ${{ job.services.mongodb.ports['27017'] }}");
    assert.match(messages(parseWorkflowSteps(otherKey).refusals), /job e2e: env SESSION_SECRET holds an expression/, 'the exemption is that one key only');
  });

  test('the fixture workflow parses the same way (its shard expression dropped)', () => {
    const { steps, refusals } = parseWorkflowSteps(FIXTURE_WORKFLOW);
    assert.deepEqual(refusals, []);
    assert.deepEqual(steps.map(s => s.run), ['npm run test:hermetic:keyed', 'npm run test:hermetic:proxy', 'npm run test:e2e --']);
  });

  test('scalars: quotes and inline comments', () => {
    assert.equal(scalar(' true '), 'true');
    assert.equal(scalar("'it''s'"), "it's");
    assert.equal(scalar('"a \\"b\\""'), 'a "b"');
    assert.equal(scalar('400 # days'), '400');
    assert.equal(scalar("'400 # kept'"), '400 # kept');
  });

  test('GATE_JOBS names the three jobs and the ports are playwright.config.js webServer ports', () => {
    assert.deepEqual(Object.keys(GATE_JOBS), ['unit', 'unit-proxy', 'e2e']);
    const config = readFileSync(fileURLToPath(new URL('../../playwright.config.js', import.meta.url)), 'utf8');
    const servers = [...config.matchAll(/^\s+url: 'http:\/\/localhost:(\d+)'/gm)].map(m => Number(m[1]));
    assert.deepEqual(servers, [...E2E_PORTS]);
  });
});

describe('tests gate: the env, built from nothing', () => {
  const CALLER = {
    PATH: '/usr/bin:/bin', HOME: '/home/someone', TMPDIR: '/tmp/x', MONGODB_URI: 'mongodb://prod.example.com/harbour',
    GITHUB_TOKEN: 'gh-token-value', OPENROUTER_API_KEY: 'or-key-value', LINEAR_ACCESS_TOKEN: 'lin-token-value',
    NODE_OPTIONS: '--require /x.js', SESSION_SECRET: 'caller-secret', EXPORT_MONGODB_TEST_URI: 'mongodb://127.0.0.1:27017',
  };

  test('the base holds PATH, the temp dir, a fresh HOME, CI=true, TZ, the browsers and npm quiet flags, nothing else', () => {
    const base = gateBaseEnv({ home: '/tmp/fresh-home', callerEnv: CALLER, browsersPath: '/b' });
    assert.deepEqual(base, {
      PATH: '/usr/bin:/bin', HOME: '/tmp/fresh-home', TMPDIR: '/tmp/x', CI: 'true', TZ: 'UTC', PLAYWRIGHT_BROWSERS_PATH: '/b',
      npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false',
    });
  });

  test("each step: the workflow's env over the base, CI=true, the export's URI for MONGODB_TEST_URI", () => {
    const { steps } = parseWorkflowSteps(REAL_WORKFLOW);
    const base = gateBaseEnv({ home: '/h', callerEnv: CALLER, browsersPath: '/b' });
    const [unit, proxy, e2e] = steps.map(s => stepEnv(base, s, 'mongodb://127.0.0.1:27999'));
    assert.equal(unit.MONGODB_TEST_URI, 'mongodb://127.0.0.1:27999');
    assert.equal(proxy.MONGODB_TEST_URI, 'mongodb://127.0.0.1:27999');
    assert.equal(proxy.CLOCK_SHIFT_DAYS, '400');
    assert.equal(unit.CLOCK_SHIFT_DAYS, undefined, 'only the proxy arm shifts the clock');
    assert.equal(e2e.MONGODB_TEST_URI, undefined);
    assert.equal(e2e.SESSION_SECRET, 'test-secret-for-ci');
    for (const env of [unit, proxy, e2e]) {
      assert.equal(env.CI, 'true');
      assert.equal(env.HOME, '/h');
      for (const k of ['MONGODB_URI', 'GITHUB_TOKEN', 'OPENROUTER_API_KEY', 'LINEAR_ACCESS_TOKEN', 'NODE_OPTIONS', 'EXPORT_MONGODB_TEST_URI']) {
        assert.equal(env[k], undefined, `${k} must not reach a step`);
      }
    }
  });

  test('runTestsGate runs npm ci then the three steps in the stage, each with its env, CI=true even when the caller has none', () => {
    const calls = [];
    const env = { ...CALLER, CI: undefined, PLAYWRIGHT_BROWSERS_PATH: undefined };
    delete env.CI;
    const { refusals, ran } = runTestsGate({
      workflowText: REAL_WORKFLOW, stageDir: '/stage', env, browsersPath: '/tmp',
      portsInUse: () => [], run: c => { calls.push({ ...c, homeExists: existsSync(c.env.HOME) }); return { status: 0 }; },
    });
    assert.deepEqual(refusals, []);
    assert.deepEqual(ran, ['npm ci', 'unit', 'unit-proxy', 'e2e']);
    assert.deepEqual(calls.map(c => c.command), ['npm ci', 'npm run test:hermetic:keyed', 'npm run test:hermetic:proxy', 'npx playwright test']);
    assert.ok(calls.every(c => c.cwd === '/stage' && c.env.CI === 'true' && c.homeExists && c.env.HOME !== CALLER.HOME));
    assert.equal(new Set(calls.map(c => c.env.HOME)).size, 1, 'one temp HOME for the run');
    assert.equal(existsSync(calls[0].env.HOME), false, 'the temp HOME is removed after');
    assert.equal(calls[1].env.MONGODB_TEST_URI, CALLER.EXPORT_MONGODB_TEST_URI);
    assert.equal(calls[2].env.MONGODB_TEST_URI, CALLER.EXPORT_MONGODB_TEST_URI);
    assert.ok(calls.every(c => !('MONGODB_URI' in c.env) && !('GITHUB_TOKEN' in c.env)));
  });

  test('the first failing step refuses and nothing after it runs', () => {
    const { refusals, ran } = runTestsGate({
      workflowText: REAL_WORKFLOW, stageDir: '/stage', env: gateEnv(), portsInUse: () => [],
      run: c => ({ status: c.label === 'unit' ? 1 : 0 }),
    });
    assert.deepEqual(keys(refusals), ['tests unit']);
    assert.match(messages(refusals), /"npm run test:hermetic:keyed" failed \(exit 1\) in the stage; no tag and no push/);
    assert.deepEqual(ran, ['npm ci', 'unit']);
  });
});

describe('tests gate: preconditions refuse before anything runs', () => {
  const never = () => { throw new Error('nothing may run when a precondition refuses'); };

  test('no EXPORT_MONGODB_TEST_URI: refuses, says what to supply, runs nothing', () => {
    const env = gateEnv();
    delete env.EXPORT_MONGODB_TEST_URI;
    const { refusals, ran } = runTestsGate({ workflowText: REAL_WORKFLOW, stageDir: '/stage', env, portsInUse: () => [], run: never });
    assert.deepEqual(keys(refusals), ['tests-setup EXPORT_MONGODB_TEST_URI']);
    assert.match(messages(refusals), /EXPORT_MONGODB_TEST_URI is not set\. Supply a throwaway loopback MongoDB, e\.g\. EXPORT_MONGODB_TEST_URI=mongodb:\/\/127\.0\.0\.1:27017/);
    assert.deepEqual(ran, []);
  });

  test('a non-loopback EXPORT_MONGODB_TEST_URI refuses and runs nothing', () => {
    const { refusals, ran } = runTestsGate({
      workflowText: REAL_WORKFLOW, stageDir: '/stage', env: gateEnv({ EXPORT_MONGODB_TEST_URI: 'mongodb://db.example.com:27017' }), portsInUse: () => [], run: never,
    });
    assert.deepEqual(keys(refusals), ['tests-setup EXPORT_MONGODB_TEST_URI']);
    assert.match(messages(refusals), /not loopback \(db\.example\.com\); it must be a throwaway local server, never production/);
    assert.deepEqual(ran, []);
  });

  test('a port in use refuses "port N in use" and runs nothing', () => {
    const { refusals, ran } = runTestsGate({ workflowText: REAL_WORKFLOW, stageDir: '/stage', env: gateEnv(), portsInUse: () => [3001, 3003], run: never });
    assert.deepEqual(keys(refusals), ['tests-setup port 3001', 'tests-setup port 3003']);
    assert.match(messages(refusals), /^port 3001 in use; /m);
    assert.deepEqual(ran, []);
  });

  test('no Playwright browsers where the gate looks refuses and runs nothing', () => {
    const { refusals } = runTestsGate({
      workflowText: REAL_WORKFLOW, stageDir: '/stage', env: gateEnv({ PLAYWRIGHT_BROWSERS_PATH: '/nonexistent/ms-playwright' }), portsInUse: () => [], run: never,
    });
    assert.deepEqual(keys(refusals), ['tests-setup PLAYWRIGHT_BROWSERS_PATH']);
  });

  test('no test.yml at the source, or one the gate does not understand, refuses and runs nothing', () => {
    assert.deepEqual(keys(runTestsGate({ workflowText: null, stageDir: '/s', env: gateEnv(), portsInUse: () => [], run: never }).refusals),
      ['tests-workflow .github/workflows/test.yml']);
    const lost = mutate(REAL_WORKFLOW, '          CLOCK_SHIFT_DAYS: 400\n', '');
    assert.deepEqual(keys(runTestsGate({ workflowText: lost, stageDir: '/s', env: gateEnv(), portsInUse: () => [], run: never }).refusals),
      ['tests-workflow .github/workflows/test.yml']);
  });
});

describe('tests gate: the Mongo URI is loopback only', () => {
  for (const ok of ['mongodb://localhost:27017', 'mongodb://127.0.0.1', 'mongodb://u:p@127.0.0.2:27017/db?retryWrites=false',
    'mongodb://[::1]:27017', 'mongodb://localhost:27017,127.0.0.1:27018/?replicaSet=rs0', 'mongodb://LOCALHOST:27017']) {
    test(`accepts ${ok}`, () => assert.equal(mongoUriProblem(ok), null));
  }
  for (const [bad, why] of [
    ['', /not set/], [undefined, /not set/], ['mongodb+srv://cluster.example.net/db', /mongodb\+srv/],
    ['mongodb://db.example.com:27017', /not loopback/], ['mongodb://10.0.0.5:27017', /not loopback/],
    ['mongodb://localhost:27017,prod.example.com:27017', /not loopback \(prod\.example\.com\)/],
    ['mongodb://127.0.0.1.evil.example:27017', /not loopback/], ['mongodb://u:p@prod.example.com/db', /not loopback/],
    ['http://localhost:27017', /not a mongodb:\/\/ URI/], ['mongodb://256.0.0.1', /not loopback/],
  ]) {
    test(`refuses ${JSON.stringify(bad)}`, () => assert.match(mongoUriProblem(bad) ?? '', why));
  }
  test('isLoopbackHost', () => {
    assert.ok(['localhost', '::1', '127.0.0.1', '127.255.255.254'].every(isLoopbackHost));
    assert.ok(!['0.0.0.0', '::', '128.0.0.1', 'localhost.example.com'].some(isLoopbackHost));
  });
});

describe('tests gate: the port probe', () => {
  const servers = [];
  afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r)))); });
  const held = (s, resolve) => () => { servers.push(s); resolve(s.address().port); };
  const listen4 = () => new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', held(s, resolve));
  });
  // Pinned to IPv6 loopback on purpose: the probe must see a listener an IPv4-only check misses.
  // Not hostless, so not the dual-stack overlap LIN-2023 forbids.
  const listen6 = () => new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen({ port: 0, host: '::1' }, held(s, resolve));
  });

  test('a port held on 127.0.0.1 is reported; a free one is not', async () => {
    const busy = await listen4();
    const free = await listen4();
    await new Promise(r => servers.pop().close(r));
    assert.deepEqual(probePorts([busy, free]), [busy]);
  });

  test('a port held on ::1 only is reported too (an IPv4-only probe would miss it)', async t => {
    let port;
    try { port = await listen6(); } catch { t.skip('no IPv6 loopback on this machine'); return; }
    assert.deepEqual(probePorts([port]), [port]);
  });

  test('runTestsGate uses the real probe by default, over the ports it is given', async () => {
    const busy = await listen4();
    const { refusals, ran } = runTestsGate({ workflowText: REAL_WORKFLOW, stageDir: '/s', env: gateEnv(), ports: [busy], run: () => { throw new Error('ran'); } });
    assert.deepEqual(keys(refusals), [`tests-setup port ${busy}`]);
    assert.deepEqual(ran, []);
  });
});

describe('tests gate in the release', () => {
  let shop;
  let target;
  afterEach(() => { shop?.cleanup(); target?.cleanup(); });

  function releasable() {
    shop = makeWorkshop();
    shop.commitManifest({
      in: [{ path: 'lib/', why: 'The product code.' }, { path: 'package-lock.json', why: 'npm ci reads it.' }],
      out: [{ path: 'scripts/export/', why: 'The export tool itself.' }, { path: '.github/', why: 'CI; the gate reads it at the source.' }],
      release: RELEASE_IDENTITY,
    });
    shop.commit({
      'lib/a.js': 'export const a = 1;\n', 'package.json': fixturePackage('1.2.3'), 'package-lock.json': fixtureLock('1.2.3'),
      '.github/workflows/test.yml': FIXTURE_WORKFLOW,
    });
    shop.lockAll();
    target = makeBareTarget();
  }

  test('a failing step refuses the release with --push: no commit, no tag, no push', () => {
    releasable();
    const res = shop.run({ target: target.dir, push: true, testsGate: passingTestsGate({ run: c => ({ status: c.label === 'e2e' ? 1 : 0 }) }) });
    assert.deepEqual(refusalKeys(res), ['tests e2e']);
    assert.equal(res.release, null);
    assert.deepEqual(target.refs(), {});
  });

  test('the gate runs in the stage, after the release plan, and its tree is fixed before the tests write there', () => {
    releasable();
    let stageDir;
    const res = shop.run({
      target: target.dir, push: true,
      // Each step writes into the stage, as a real suite does (test-results/, node_modules/).
      testsGate: passingTestsGate({ run: c => { stageDir = c.cwd; writeIntoStage(c.cwd); return { status: 0 }; } }),
    });
    assert.equal(res.ok, true, res.refusals.map(String).join('\n'));
    assert.equal(stageDir, res.stageDir);
    assert.deepEqual(res.release.testsRan, ['npm ci', 'unit', 'unit-proxy', 'e2e']);
    const files = target.git('ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean);
    assert.ok(!files.includes('test-results/out.txt'), 'what the tests write in the stage never ships');
  });

  test('without the gate env (no EXPORT_MONGODB_TEST_URI) a dry run refuses too: the dry run proves the release would pass', () => {
    releasable();
    const env = gateEnv();
    delete env.EXPORT_MONGODB_TEST_URI;
    const res = shop.run({ target: target.dir, testsGate: passingTestsGate({ env }) });
    assert.deepEqual(refusalKeys(res), ['tests-setup EXPORT_MONGODB_TEST_URI']);
  });
});

function writeIntoStage(dir) {
  mkdirSync(join(dir, 'test-results'), { recursive: true });
  writeFileSync(join(dir, 'test-results', 'out.txt'), 'x\n');
}
