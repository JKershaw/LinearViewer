#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The pack smoke (LIN-4613): `npm run test:pack`. The witness that the published package works the way a person and a
 * project will use it, not only from the repo.
 *
 * It packs the real tarball (`npm pack`), installs it into an empty temp project (so npm hoists its dependencies
 * beside it, as npx does), then from a different, empty working folder starts the installed `harbour` bin with
 * `--port 0 --no-open --data-dir <tmp>` and an inherited `NODE_ENV=test` (what a host project's test runner sets), and
 * checks:
 *   - the tarball holds the runtime files and none of tests/, docs/reviews, docs/papers;
 *   - `/health` answers;
 *   - `/` with no cookie, made like a typed URL, is signed in: a redirect into a workspace, with a session cookie,
 *     and that page answers 200 with the cookie;
 *   - the same request with no cookie again lands on the same workspace (one lasting owner account);
 *   - a cookieless cross-site form POST is not signed in;
 *   - `/purify.min.js`, `/marked.min.js`, `/chart.umd.min.js` (the hoisted browser libraries) answer 200;
 *   - the agent guide (`/getting-started.md`) and the operating manual, read from the installed package, are the
 *     real documents;
 *   - the server's output holds no `ENOENT` or "Failed to read";
 *   - nothing was written into the working folder;
 *   - SIGTERM stops it with exit 0.
 *
 * It needs the npm registry (the dependencies install), so it is not part of `npm test`. Exit 0 when every check
 * passes, 1 otherwise, naming the failed check. `PACK_SMOKE_KEEP=1` keeps the temp folder.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/**
 * Files the server reads at run time; each must be in the tarball. The one list: tests/unit/lin-4613-harbour-bin.test.js
 * imports it (and checks every `docs/*.md` a lib/ module reads is on it), so a new runtime read is added here once.
 *
 * The archive (`docs/archive/*.html`) is not on it (LIN-4762): the server runs without it (`/archive/:n` answers 404 and
 * no script hashes are added, LIN-4613), and a public tree holds it back. Where the tree has it, package.json `files`
 * ships it; tests/unit/workshop/lin-4613-harbour-bin-archive.test.js holds that.
 */
export const REQUIRED_FILES = [
  'package.json', 'server.js', 'bin/harbour.js', 'README.md',
  'content/landing.md', 'public/common.js', 'public/llms.txt',
  'lib/vendor-assets.js', 'lib/local-sign-in.js', 'routes/workspace.js',
  'docs/agent-onboarding.md', 'docs/autopilot-operating-manual.md', 'docs/north-star.md',
  'docs/passage-planner-prompt.md', 'docs/passage-runner-prompt.md', 'docs/runner-prompt.md', 'docs/worker-lane-prompt.md',
];
/** Prefixes that must never ship. */
export const FORBIDDEN_PREFIXES = ['tests/', 'experiments/', 'docs/reviews/', 'docs/papers/', 'plans/', 'data/', 'routes/test.js'];

const failures = [];
function check(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
}

/** One HTTP request to the loopback address the server binds, with `Host: localhost:<port>`. */
function send(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolvePromise({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const cookieOf = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

async function main() {
  const work = mkdtempSync(join(tmpdir(), 'harbour-pack-smoke-'));
  const project = join(work, 'project');
  const elsewhere = join(work, 'elsewhere');
  const home = join(work, 'home');
  for (const dir of [project, elsewhere, home]) mkdirSync(dir, { recursive: true });
  let child;
  try {
    // 1. The tarball, and what it holds.
    const packed = JSON.parse(execFileSync(NPM, ['pack', '--json', '--pack-destination', work], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
    const tarball = join(work, packed[0].filename);
    const files = packed[0].files.map((f) => f.path);
    for (const file of REQUIRED_FILES) check(files.includes(file), `the tarball holds ${file}`);
    const forbidden = files.filter((f) => FORBIDDEN_PREFIXES.some((p) => f === p || f.startsWith(p)));
    check(forbidden.length === 0, `the tarball holds nothing under ${FORBIDDEN_PREFIXES.join(', ')}${forbidden.length ? ` (found ${forbidden.slice(0, 5).join(', ')})` : ''}`);

    // 2. Installed into an empty project, as a dev dependency.
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'harbour-pack-smoke', version: '1.0.0', private: true }, null, 2));
    execFileSync(NPM, ['install', '--save-dev', '--no-audit', '--no-fund', '--loglevel=error', tarball], { cwd: project, stdio: 'inherit' });
    const pkgDir = join(project, 'node_modules', '@jkershaw', 'harbour');
    check(existsSync(join(project, 'node_modules', 'dompurify')) && !existsSync(join(pkgDir, 'node_modules', 'dompurify')), 'npm hoisted dompurify beside the package (the layout that crashed lib/vendor-assets.js)');
    const bin = join(project, 'node_modules', '.bin', process.platform === 'win32' ? 'harbour.cmd' : 'harbour');
    check(existsSync(bin), 'the install made the harbour bin');

    // 3. Started from another, empty folder, as a test runner would.
    let output = '';
    child = spawn(bin, ['--port', '0', '--no-open', '--data-dir', join(work, 'data')], {
      cwd: elsewhere,
      env: { PATH: process.env.PATH, HOME: home, HARBOUR_HOME: join(home, '.harbour'), NODE_ENV: 'test', OPENROUTER_API_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
    const deadline = Date.now() + 90000;
    let port = null;
    while (!port && Date.now() < deadline && child.exitCode === null) {
      port = Number(output.match(/Harbour running at http:\/\/localhost:(\d+)/)?.[1]) || null;
      if (!port) await new Promise((r) => setTimeout(r, 200));
    }
    check(Boolean(port), 'the bin started and printed its address');
    if (!port) throw new Error(`the bin did not start:\n${output}`);

    check((await send(port, 'GET', '/health')).status === 200, '/health answers 200');

    const first = await send(port, 'GET', '/');
    const cookie = cookieOf(first);
    const location = first.headers.location || '';
    check(first.status === 302 && /^\/workspace\/[^/]+\/$/.test(location) && cookie.includes('='), `/ with no cookie signs in and redirects into a workspace (got ${first.status} to ${location || '-'})`);
    const page = await send(port, 'GET', location || '/', { headers: { cookie } });
    check(page.status === 200, `the workspace page answers 200 with the cookie (got ${page.status})`);
    const again = await send(port, 'GET', '/');
    check(again.headers.location === location, `a second cookieless visit lands on the same workspace (got ${again.headers.location || '-'})`);

    const forged = await send(port, 'POST', `${location}settings`, {
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' },
      body: 'x=1',
    });
    check(forged.status === 403 && !cookieOf(forged), `a cookieless cross-site form POST is refused, with no cookie (got ${forged.status}${cookieOf(forged) ? ', with a cookie' : ''})`);

    for (const asset of ['/purify.min.js', '/marked.min.js', '/chart.umd.min.js']) {
      const res = await send(port, 'GET', asset, { headers: { cookie } });
      check(res.status === 200 && res.body.length > 1000, `${asset} answers 200`);
    }
    const guide = await send(port, 'GET', '/getting-started.md');
    check(guide.status === 200 && guide.body.length > 500, '/getting-started.md serves the agent guide');
    const manual = execFileSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(join(pkgDir, 'lib', 'prompts', 'autopilot-manual.js'))}).then(m => process.stdout.write(String(m.buildAutopilotManual().length)))`], { cwd: elsewhere, encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'development' } });
    check(Number(manual) > 1000, `the installed package reads the operating manual (${manual} characters)`);

    child.kill('SIGTERM');
    const { code } = await Promise.race([exited, new Promise((r) => setTimeout(() => r({ code: 'timeout' }), 20000))]);
    check(code === 0, `SIGTERM stops it with exit 0 (got ${code})`);
    check(!/ENOENT|Failed to read/.test(output), 'the output holds no ENOENT or "Failed to read"');
    const left = readdirSync(elsewhere);
    check(left.length === 0, `nothing was written into the working folder${left.length ? ` (found ${left.join(', ')})` : ''}`);
    if (failures.length) console.log(`\n--- server output ---\n${output}`);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    if (process.env.PACK_SMOKE_KEEP === '1') console.log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(`\npack smoke: ${failures.length} check(s) failed`);
    process.exit(1);
  }
  console.log('\npack smoke: every check passed');
}

/** Run only as a script, so a test can import the lists above without packing anything. */
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((err) => {
    console.error(`pack smoke: ${err?.stack || err}`);
    process.exit(1);
  });
}
