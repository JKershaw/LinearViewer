// SPDX-License-Identifier: AGPL-3.0-or-later
// The tests gate (LIN-4753, plan-4c992e32 item 13, finding-bec11ec4): the release runs what CI runs,
// with CI's per-step environment, in the stage, and refuses rather than skips.
//
// What CI runs is read, command and env together, from `.github/workflows/test.yml` at the source
// commit: the `unit`, `unit-proxy` and `e2e` test steps. There is no second copy to drift. The parse
// is strict: exactly those three test steps, each a one-line `run` with exactly the env keys the gate
// knows (GATE_JOBS); a test step in another job, a lost or added env key, or an expression the gate
// cannot evaluate refuses, so a CI change the gate does not understand stops the release instead of
// passing it. The e2e `--shard` expression is dropped: the gate runs the whole suite (CI's four
// shards together are the whole suite).
//
// Each step runs in the stage over an env built from nothing (gateBaseEnv): a temp HOME, PATH, no
// tokens, no MONGODB_URI, CI=true for every step including e2e, then the step's own env from the
// workflow. Three things CI's env guarantees, and each was a silent pass before:
//   - Mongo is never skipped. CI=true makes the real-Mongo suites hard-fail without a URI, and the
//     gate requires EXPORT_MONGODB_TEST_URI, passed on as MONGODB_TEST_URI to both unit arms (the
//     workflow's own value, built from CI's service port, is replaced, never read). It must
//     name only loopback hosts: a throwaway local server, never production. The two arms run one
//     after the other against it (CI gives each its own service); every real-Mongo suite opens its
//     own randomly named database and drops it after, so the second arm sees nothing of the first.
//   - The clock arm really shifts: CLOCK_SHIFT_DAYS comes from the workflow (400 on unit-proxy).
//   - E2E tests the staged tree. Ports 3001-3003 (playwright.config.js webServer) must be free
//     before anything runs; with CI=true Playwright also refuses to reuse a server it finds there.
//
// Every precondition (workflow, Mongo URI, browsers, ports) is checked before anything runs; any
// refusal means nothing ran. Then `npm ci` and the three steps run in order and the first failure
// refuses. The runner and the port probe are injectable (runTestsGate options) so the witnesses can
// drive the gate without the real suite.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { RULES, refuse } from './refusal.mjs';

export const WORKFLOW_PATH = '.github/workflows/test.yml';
// The jobs the gate runs, in order, with exactly the env keys each test step must carry.
export const GATE_JOBS = Object.freeze({
  unit: Object.freeze(['CI', 'MONGODB_TEST_URI']),
  'unit-proxy': Object.freeze(['CI', 'CLOCK_SHIFT_DAYS', 'MONGODB_TEST_URI']),
  e2e: Object.freeze(['SESSION_SECRET']),
});
// playwright.config.js webServer ports.
export const E2E_PORTS = Object.freeze([3001, 3002, 3003]);
export const MONGO_URI_VAR = 'EXPORT_MONGODB_TEST_URI';
// Env keys whose workflow value the gate never uses, each with the gate's own value: stepEnv puts
// that in its place. So an expression in one is not a value the gate fails to evaluate, and it does
// not refuse. MONGODB_TEST_URI is built from the service's published port in CI (LIN-4744: two unit
// jobs may share one machine, so neither claims a fixed host port); here it is EXPORT_MONGODB_TEST_URI.
const gateSuppliedEnv = mongoUri => ({ MONGODB_TEST_URI: mongoUri });
export const GATE_SUPPLIED_ENV = Object.freeze(Object.keys(gateSuppliedEnv('')));
// A step runs tests when its run line holds one of these.
const TEST_COMMAND = /(?:^|[\s;&|(])(?:npm run test(?::|\b)|npm test\b|npx playwright test\b|node --test\b)/;
// `--shard=<value>` or `--shard <value>`, where the value may hold `${{ … }}` expressions (with spaces).
const SHARD = /\s+--shard(?:=|\s+)(?:\$\{\{[^}]*\}\}|[^\s$])+/g;

const indentOf = line => line.length - line.trimStart().length;

/** A YAML plain or quoted scalar as a string; an inline ` #` comment ends a plain one. */
export function scalar(raw) {
  const v = raw.trim();
  if (v.startsWith("'")) return v.endsWith("'") && v.length > 1 ? v.slice(1, -1).replace(/''/g, "'") : v;
  if (v.startsWith('"')) return v.endsWith('"') && v.length > 1 ? JSON.parse(v) : v;
  return v.replace(/\s+#.*$/, '');
}

/**
 * The steps of every job in a GitHub Actions workflow: `{ [job]: [{ name, run, runIsBlock, env }] }`.
 * A narrow reader for the shape workflows are written in (jobs at two spaces, `steps:` at four, a
 * step's keys at eight, its env entries at ten), not a YAML parser: the strict checks in
 * parseWorkflowSteps refuse whatever it does not read as expected.
 */
export function readJobSteps(text) {
  const jobs = {};
  let inJobs = false;
  let job = null;
  let inSteps = false;
  let step = null;
  let inEnv = false;
  let blockIndent = null; // inside a block scalar (`run: |`) owned by a key at this indent
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const indent = indentOf(line);
    if (blockIndent !== null) {
      if (indent > blockIndent) {
        if (step && step.runIsBlock && blockIndent === 8) step.run += line.trim() + '\n';
        continue;
      }
      blockIndent = null;
    }
    if (line.trimStart().startsWith('#')) continue;
    if (indent === 0) {
      inJobs = /^jobs:\s*(#.*)?$/.test(line);
      job = null;
      continue;
    }
    if (!inJobs) continue;
    const m = /^(\s*)(- )?([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(line);
    if (indent === 2) {
      job = m ? m[3] : null;
      if (job) jobs[job] = [];
      inSteps = false;
      step = null;
      continue;
    }
    if (!job) continue;
    if (indent === 4) {
      inSteps = !!m && m[3] === 'steps' && !m[4];
      step = null;
      continue;
    }
    if (!inSteps) continue;
    if (indent === 6 && m?.[2]) {
      step = { name: null, run: null, runIsBlock: false, env: null };
      jobs[job].push(step);
      inEnv = false;
    }
    const keyIndent = m?.[2] ? indent + 2 : indent;
    if (step && m && keyIndent === 8) {
      const [, , , key, value = ''] = m;
      inEnv = key === 'env' && value === '';
      if (inEnv) step.env = {};
      if (/^[|>][-+]?\s*$/.test(value)) {
        blockIndent = 8;
        if (key === 'run') { step.run = ''; step.runIsBlock = true; }
      } else if (key === 'name') step.name = scalar(value);
      else if (key === 'run') step.run = scalar(value);
      continue;
    }
    if (step && inEnv && m && !m[2] && indent === 10) {
      step.env[m[3]] = scalar(m[4] ?? '');
    }
  }
  return jobs;
}

/**
 * The gate's three steps from workflow text: `{ steps: [{ job, name, run, env }], refusals }`, steps
 * in GATE_JOBS order. Refuses unless exactly those three test steps are found, each with exactly its
 * env keys, and nothing the gate cannot run as written (a block `run`, a `${{ }}` left after the
 * shard is dropped).
 */
export function parseWorkflowSteps(text) {
  const refusals = [];
  const at = (where, message) => refusals.push(refuse(RULES.TESTS_WORKFLOW, WORKFLOW_PATH, `${where}: ${message}`));
  const jobs = readJobSteps(text);
  const steps = [];
  for (const [job, jobSteps] of Object.entries(jobs)) {
    const testSteps = jobSteps.filter(s => s.run !== null && TEST_COMMAND.test(s.run));
    if (!(job in GATE_JOBS)) {
      for (const s of testSteps) at(`job ${job}`, `step "${s.name ?? s.run}" runs tests the gate does not run; teach the gate (scripts/export/tests-gate.mjs GATE_JOBS) or move it`);
    }
  }
  for (const [job, wantEnv] of Object.entries(GATE_JOBS)) {
    if (!jobs[job]) { at(`job ${job}`, 'not found; the gate runs unit, unit-proxy and e2e'); continue; }
    const testSteps = jobs[job].filter(s => s.run !== null && TEST_COMMAND.test(s.run));
    if (testSteps.length !== 1) { at(`job ${job}`, `has ${testSteps.length} test steps; the gate needs exactly one`); continue; }
    const [s] = testSteps;
    if (s.runIsBlock) { at(`job ${job}`, 'its test step runs a multi-line script; the gate runs one command line'); continue; }
    const run = job === 'e2e' ? s.run.replace(SHARD, '') : s.run;
    if (run.includes('${{')) at(`job ${job}`, `"${run}" holds an expression the gate cannot evaluate`);
    if (!s.env) { at(`job ${job}`, `its test step has no env; it must carry ${wantEnv.join(', ')}`); continue; }
    const have = Object.keys(s.env).sort();
    for (const k of wantEnv) if (!have.includes(k)) at(`job ${job}`, `its test step lost env ${k}`);
    for (const k of have) if (!wantEnv.includes(k)) at(`job ${job}`, `its test step has env ${k}, which the gate does not understand; teach the gate`);
    for (const [k, v] of Object.entries(s.env)) {
      if (v.includes('${{') && !GATE_SUPPLIED_ENV.includes(k)) at(`job ${job}`, `env ${k} holds an expression the gate cannot evaluate`);
    }
    steps.push({ job, name: s.name, run, env: { ...s.env } });
  }
  return { steps: refusals.length ? [] : steps, refusals };
}

const LOOPBACK_V4 = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
export const isLoopbackHost = host => host === 'localhost' || host === '::1' || LOOPBACK_V4.test(host);

/** Why a Mongo URI is not a loopback-only `mongodb://` URI, or null when it is. */
export function mongoUriProblem(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') return 'is not set';
  if (uri.startsWith('mongodb+srv://')) return 'is a mongodb+srv URI, which resolves through DNS; give a mongodb:// URI to a loopback host';
  const m = /^mongodb:\/\/(?:[^@/?]*@)?([^/?]+)(?:[/?].*)?$/.exec(uri);
  if (!m) return 'is not a mongodb:// URI';
  const remote = m[1].split(',').map(h => (h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0]))
    .filter(host => !isLoopbackHost(host.toLowerCase()));
  if (remote.length) return `names a host that is not loopback (${remote.join(', ')}); it must be a throwaway local server, never production`;
  return null;
}

/** Where Playwright keeps its browsers for this caller: the caller's own setting, or its default cache. */
export function defaultBrowsersPath(env = process.env, platform = process.platform) {
  if (env.PLAYWRIGHT_BROWSERS_PATH) return env.PLAYWRIGHT_BROWSERS_PATH;
  const home = env.HOME || homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'ms-playwright');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'ms-playwright');
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'ms-playwright');
}

/**
 * The env every gate command starts from, built from nothing: the caller's PATH (to find node, npm
 * and git) and temp dir, a fresh HOME, CI=true, the clock zone CI's runners use, and Playwright's
 * browsers. No token, no MONGODB_URI, nothing else of the caller's.
 */
export function gateBaseEnv({ home, callerEnv = process.env, browsersPath }) {
  const env = {
    PATH: callerEnv.PATH ?? '',
    HOME: home,
    CI: 'true',
    TZ: 'UTC',
    PLAYWRIGHT_BROWSERS_PATH: browsersPath,
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  if (callerEnv.TMPDIR) env.TMPDIR = callerEnv.TMPDIR;
  return env;
}

/** One step's env: the base, the workflow step's env, CI=true, and the export's Mongo URI for MONGODB_TEST_URI. */
export function stepEnv(base, step, mongoUri) {
  const env = { ...base, ...step.env, CI: 'true' };
  for (const [key, value] of Object.entries(gateSuppliedEnv(mongoUri))) if (key in step.env) env[key] = value;
  return env;
}

// Run as `node -e`: prints the ports among argv[1] (JSON) that something holds. A port is held when a
// connect to 127.0.0.1 or ::1 succeeds, or a bind on 127.0.0.1 or :: fails with EADDRINUSE. Both
// families, one probe at a time: an IPv4-only listener can coexist with a dual-stack bind (LIN-2023).
const PORT_PROBE = `
const net = require('node:net');
const connects = (port, host) => new Promise(done => {
  const s = net.connect({ port, host });
  s.setTimeout(1000);
  s.once('connect', () => { s.destroy(); done(true); });
  s.once('timeout', () => { s.destroy(); done(false); });
  s.once('error', () => done(false));
});
const bindFails = (port, host) => new Promise(done => {
  const srv = net.createServer();
  srv.once('error', e => done(e.code === 'EADDRINUSE'));
  srv.listen({ port, host, exclusive: true }, () => srv.close(() => done(false)));
});
(async () => {
  const held = [];
  for (const port of JSON.parse(process.argv[1])) {
    if (await connects(port, '127.0.0.1') || await connects(port, '::1') || await bindFails(port, '127.0.0.1') || await bindFails(port, '::')) held.push(port);
  }
  process.stdout.write(JSON.stringify(held));
})();
`;

/** The ports among `ports` that something holds (synchronous: the pipeline is). */
export function probePorts(ports = E2E_PORTS) {
  const res = spawnSync(process.execPath, ['-e', PORT_PROBE, JSON.stringify(ports)], { encoding: 'utf8', timeout: 30000 });
  if (res.status !== 0) throw new Error(`port probe failed: ${res.stderr || res.error?.message}`);
  return JSON.parse(res.stdout);
}

/** Runs one command as GitHub's `run:` does (bash -e), output to this process's stderr. */
export function runCommand({ command, cwd, env }) {
  const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', command], { cwd, env, stdio: ['ignore', 2, 2] });
  return { status: res.error ? null : res.status, signal: res.signal, error: res.error?.message };
}

/**
 * The gate. `workflowText` is test.yml at the source commit (null when it lacks one). Returns
 * `{ refusals, ran }`: `ran` lists the labels run, in order (empty when a precondition refused).
 * @param {{ workflowText: string|null, stageDir: string, env?: object, run?: Function, portsInUse?: Function, browsersPath?: string, ports?: number[] }} options
 */
export function runTestsGate({
  workflowText, stageDir, env = process.env, run = runCommand, portsInUse = probePorts, browsersPath, ports = E2E_PORTS,
}) {
  const refusals = [];
  const ran = [];
  let steps = [];
  if (workflowText === null || workflowText === undefined) {
    refusals.push(refuse(RULES.TESTS_WORKFLOW, WORKFLOW_PATH, `the source commit has no ${WORKFLOW_PATH}; the gate runs what CI runs and reads it there`));
  } else {
    const parsed = parseWorkflowSteps(workflowText);
    refusals.push(...parsed.refusals);
    steps = parsed.steps;
  }
  const mongoUri = env[MONGO_URI_VAR];
  const problem = mongoUriProblem(mongoUri);
  if (problem) {
    refusals.push(refuse(RULES.TESTS_SETUP, MONGO_URI_VAR, `${MONGO_URI_VAR} ${problem}. Supply a throwaway loopback MongoDB, e.g. ${MONGO_URI_VAR}=mongodb://127.0.0.1:27017 (docker run --rm -p 27017:27017 mongo:8.0.32); both unit arms run against it as MONGODB_TEST_URI`));
  }
  const browsers = browsersPath ?? defaultBrowsersPath(env);
  if (browsers !== '0' && !existsSync(browsers)) {
    refusals.push(refuse(RULES.TESTS_SETUP, 'PLAYWRIGHT_BROWSERS_PATH', `no Playwright browsers at ${browsers}; run npx playwright install, or set PLAYWRIGHT_BROWSERS_PATH`));
  }
  for (const port of portsInUse(ports)) {
    refusals.push(refuse(RULES.TESTS_SETUP, `port ${port}`, `port ${port} in use; e2e must start its own server on it, never test whatever is listening there. Stop it and run again`));
  }
  if (refusals.length) return { refusals, ran };

  const home = mkdtempSync(join(tmpdir(), 'harbour-export-home-'));
  try {
    const base = gateBaseEnv({ home, callerEnv: env, browsersPath: browsers });
    const commands = [
      { label: 'npm ci', command: 'npm ci', env: base },
      ...steps.map(s => ({ label: s.job, command: s.run, env: stepEnv(base, s, mongoUri) })),
    ];
    for (const c of commands) {
      ran.push(c.label);
      const res = run({ label: c.label, command: c.command, cwd: stageDir, env: c.env });
      if (res.status !== 0) {
        const how = res.error ?? (res.signal ? `signal ${res.signal}` : `exit ${res.status}`);
        refusals.push(refuse(RULES.TESTS, c.label, `"${c.command}" failed (${how}) in the stage; no tag and no push`));
        break;
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { refusals, ran };
}
