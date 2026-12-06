// SPDX-License-Identifier: AGPL-3.0-or-later
// LIN-4753: the release (scripts/export/release.mjs, pipeline.mjs RELEASE_STEPS) on a fixture
// workshop, with a local bare repository standing in for the public repo. Version and tag, the
// manifest's identity (never the machine's), P3's rules over the release texts, the dry run by
// default, and one atomic commit + tag on the target's main only under push.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_SECRETS } from '../fixtures/secret-scan-fixtures.js';
import {
  FIXTURE_WORKFLOW, PLANTED, RELEASE_IDENTITY, fixtureLock, fixturePackage, gateEnv, makeBareTarget, makeWorkshop, passingTestsGate, refusalKeys,
} from './helpers/export-workshop.js';
import { parseManifest } from '../../scripts/export/manifest.mjs';
import { SEMVER, objectRefusals, publishRelease } from '../../scripts/export/release.mjs';
import { probePorts } from '../../scripts/export/tests-gate.mjs';

const CLI = fileURLToPath(new URL('../../scripts/export/export.mjs', import.meta.url));

let shop;
let target;
const cleanups = [];
afterEach(() => {
  shop?.cleanup();
  target?.cleanup();
  shop = target = undefined;
  for (const f of cleanups.splice(0)) f();
});

/** A workshop ready to release `version` with `identity` (null: no release key), and an empty target. */
function releasable(version = '1.2.3', { identity = RELEASE_IDENTITY, files = {}, exceptions, scripts } = {}) {
  shop = makeWorkshop();
  shop.commitManifest({
    in: [{ path: 'lib/', why: 'The product code.' }, { path: 'tests/', why: 'The tests.' }, { path: 'package-lock.json', why: 'npm ci reads it.' }],
    out: [{ path: 'scripts/export/', why: 'The export tool itself.' }, { path: '.github/', why: 'CI; the gate reads it at the source.' }],
    ...(identity ? { release: identity } : {}),
    ...(exceptions ? { exceptions } : {}),
  });
  shop.commit({
    'lib/a.js': 'export const a = 1;\n', 'package.json': fixturePackage(version, scripts), 'package-lock.json': fixtureLock(version),
    '.github/workflows/test.yml': FIXTURE_WORKFLOW, ...files,
  });
  shop.lockAll();
  target = makeBareTarget();
  return shop;
}

const bumpVersion = version => { shop.commit({ 'package.json': fixturePackage(version), 'package-lock.json': fixtureLock(version) }); };
// The tests gate is stubbed to pass here (its own tests are export-tests-gate.test.js); the CLI tests
// below run the real gate over the fixture workflow's tiny scripts.
const release = (options = {}) => shop.run({ target: target.dir, testsGate: passingTestsGate(), ...options });
const lines = res => res.refusals.map(String).join('\n');

describe('export release: dry run by default', () => {
  test('without push the target is only read: no ref is written, and the plan says what would be', () => {
    releasable('1.2.3');
    const res = release();
    assert.equal(res.ok, true, lines(res));
    assert.deepEqual(target.refs(), {}, 'a dry run must not write to the target');
    const r = res.release;
    assert.equal(r.pushed, false);
    assert.equal(r.commit, null);
    assert.equal(r.tag, 'v1.2.3');
    assert.equal(r.message, 'Harbour v1.2.3');
    assert.equal(r.author, `${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}>`);
    assert.equal(r.parent, null);
    assert.match(r.tree, /^[0-9a-f]{40}$/);
    // The dry run builds nothing locally either: the stage repo holds no commit and no tag.
    const stageRefs = spawnSync('git', ['-C', res.stageDir, 'for-each-ref'], { encoding: 'utf8' }).stdout;
    assert.equal(stageRefs, '');
  });

  test('no target: P3 staging as before, no release', () => {
    releasable('1.2.3');
    const res = shop.run();
    assert.equal(res.ok, true, lines(res));
    assert.equal(res.release, null);
  });
});

describe('export release: --push', () => {
  test('one commit on the target main, tagged v<version>, carrying the manifest identity and exactly the stage', () => {
    releasable('1.2.3');
    const res = release({ push: true });
    assert.equal(res.ok, true, lines(res));
    const refs = target.refs();
    assert.deepEqual(Object.keys(refs).sort(), ['refs/heads/main', 'refs/tags/v1.2.3']);
    assert.equal(refs['refs/heads/main'], res.release.commit);
    assert.equal(res.release.pushed, true);

    const commit = target.show('main', 'commit');
    const person = `${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}>`;
    assert.match(commit, new RegExp(`^author ${person.replace(/[.+]/g, '\\$&')} \\d+ [+-]\\d{4}$`, 'm'));
    assert.match(commit, new RegExp(`^committer ${person.replace(/[.+]/g, '\\$&')} \\d+ [+-]\\d{4}$`, 'm'));
    assert.doesNotMatch(commit, /^parent /m, 'the first release is the first commit');
    assert.equal(commit.split('\n\n').slice(1).join('\n\n'), 'Harbour v1.2.3\n');

    const tag = target.show('v1.2.3', 'tag');
    assert.match(tag, new RegExp(`^object ${res.release.commit}$`, 'm'));
    assert.match(tag, new RegExp(`^tagger ${person.replace(/[.+]/g, '\\$&')} `, 'm'));
    assert.match(tag, /\n\nHarbour v1\.2\.3\n$/);

    const files = target.git('ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean).sort();
    assert.deepEqual(files, [...res.shipped].sort());
  });

  test('the next version is one new commit on top of the target main', () => {
    releasable('1.2.3');
    const first = release({ push: true });
    assert.equal(first.ok, true, lines(first));
    bumpVersion('1.3.0');
    shop.lockAll();
    const second = release({ push: true });
    assert.equal(second.ok, true, lines(second));
    assert.equal(second.release.parent, first.release.commit);
    assert.equal(target.git('rev-list', '--count', 'main').trim(), '2');
    assert.equal(target.git('rev-parse', 'main~1').trim(), first.release.commit);
    assert.deepEqual(Object.keys(target.refs()).sort(), ['refs/heads/main', 'refs/tags/v1.2.3', 'refs/tags/v1.3.0']);
  });

  test('running twice for one version refuses the second, and the target is unchanged', () => {
    releasable('1.2.3');
    assert.equal(release({ push: true }).ok, true);
    const before = target.refs();
    const again = release({ push: true });
    assert.equal(again.ok, false);
    assert.deepEqual(refusalKeys(again), ['tag-exists v1.2.3']);
    assert.equal(again.release, null);
    assert.deepEqual(target.refs(), before);
    // A dry run refuses it too: the check reads the target, it does not wait for the push.
    assert.deepEqual(refusalKeys(release()), ['tag-exists v1.2.3']);
  });

  test('a secret planted in a fixture JSON refuses the release: no tag and no push', () => {
    releasable('1.2.3', { files: { 'tests/fixtures/x.json': `{ "token": "${FIXTURE_SECRETS.linearApiKey}" }\n` } });
    const res = release({ push: true });
    assert.equal(res.ok, false);
    assert.deepEqual(refusalKeys(res), ['secret tests/fixtures/x.json']);
    assert.deepEqual(target.refs(), {});
  });

  test('the target main moving between the read and the push refuses, and nothing is pushed', () => {
    releasable('1.2.3');
    const planned = release();
    assert.equal(planned.ok, true, lines(planned));
    // Someone else's commit lands on the target after the plan read it.
    const other = release({ push: true });
    assert.equal(other.ok, true, lines(other));
    const before = target.refs();
    const plan = { ...planned.release, tag: 'v9.9.9', parent: '0'.repeat(40) };
    const res = publishRelease(planned.stageDir, plan, { nicknames: ['zzzz'], denylist: [] });
    assert.equal(res.commit, null);
    assert.deepEqual(res.refusals.map(r => r.rule), ['push']);
    assert.match(String(res.refusals[0]), /moved from 0{40} to [0-9a-f]{40}/);
    assert.deepEqual(target.refs(), before);
  });
});

describe('export release: version', () => {
  for (const bad of ['1.2', 'v1.2.3', '01.2.3', '1.2.3.4', 'latest']) {
    test(`version "${bad}" is not semver and refuses before anything is written`, () => {
      releasable(bad);
      const res = release({ push: true });
      assert.deepEqual(refusalKeys(res), ['version package.json']);
      assert.match(lines(res), /is not semver/);
      assert.deepEqual(target.refs(), {});
    });
  }

  test('SEMVER takes pre-release and build metadata', () => {
    for (const ok of ['0.2.0', '1.0.0-rc.1', '1.0.0+build.5', '10.20.30-alpha.beta+exp.sha.5114f85']) assert.ok(SEMVER.test(ok), ok);
  });
});

describe('export release: identity', () => {
  test('a manifest with no release identity refuses the release, and still stages without a target', () => {
    releasable('1.2.3', { identity: null });
    assert.deepEqual(refusalKeys(release({ push: true })), ['identity scripts/export/manifest.json']);
    assert.deepEqual(target.refs(), {});
    assert.equal(shop.run().ok, true);
  });

  test('the nickname, a personal path or a denylisted id in the release texts refuses, naming the text, before any push', () => {
    const cases = [
      { identity: { ...RELEASE_IDENTITY, name: `${PLANTED.nickname} Release` }, want: ['nickname commit author', 'nickname commit committer'] },
      { identity: { ...RELEASE_IDENTITY, name: `Release ${PLANTED.personalPath}x` }, want: ['personal-path commit author', 'personal-path commit committer'] },
      // The version is the only text in the message and tag. In package.json and its lock the stage rules see it
      // first, so a manifest exception excuses it there; exceptions excuse a literal in a file and
      // never reach the release texts, which still refuse.
      {
        version: `1.0.0-${PLANTED.id}`,
        exceptions: ['package.json', 'package-lock.json'].map(path => ({ path, rule: 'denylist', literal: PLANTED.id, why: 'Witness: excused in the file only.' })),
        want: ['denylist commit message', 'denylist tag message', 'denylist tag name'],
      },
      {
        version: `1.0.0-${PLANTED.nickname.toLowerCase()}`,
        exceptions: ['package.json', 'package-lock.json'].map(path => ({ path, rule: 'nickname', literal: `1.0.0-${PLANTED.nickname.toLowerCase()}`, why: 'Witness: excused in the file only.' })),
        want: ['nickname commit message', 'nickname tag message', 'nickname tag name'],
      },
    ];
    for (const c of cases) {
      releasable(c.version ?? '1.2.3', { identity: c.identity ?? RELEASE_IDENTITY, exceptions: c.exceptions });
      const res = release({ push: true });
      assert.deepEqual(refusalKeys(res), c.want, lines(res));
      assert.deepEqual(target.refs(), {});
      shop.cleanup();
      target.cleanup();
    }
    shop = target = undefined;
  });

  test("with the machine's git identity set to the nickname, the pushed commit and tag still carry the noreply identity", () => {
    releasable('1.2.3');
    const home = mkdtempSync(join(tmpdir(), 'export-home-'));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const nick = PLANTED.nickname;
    const gitconfig = join(home, '.gitconfig');
    writeFileSync(gitconfig, `[user]\n\tname = ${nick}AI\n\temail = ai@${nick.toLowerCase()}.com\n`);
    const identityEnv = {
      HOME: home,
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_AUTHOR_NAME: `${nick}AI`, GIT_AUTHOR_EMAIL: `ai@${nick.toLowerCase()}.com`,
      GIT_COMMITTER_NAME: `${nick}AI`, GIT_COMMITTER_EMAIL: `ai@${nick.toLowerCase()}.com`,
    };
    // The caller's identity really is the nickname: a plain commit made with this env carries it.
    const probe = spawnSync('git', ['-C', shop.dir, 'var', 'GIT_AUTHOR_IDENT'], { encoding: 'utf8', env: { ...process.env, ...identityEnv } });
    assert.match(probe.stdout, new RegExp(`^${nick}AI <ai@`));

    // In process (the tests gate is stubbed: this witness is about identity, not the gate), with the
    // caller's env held by process.env for the release and restored after.
    const saved = Object.fromEntries(Object.keys(identityEnv).map(k => [k, process.env[k]]));
    Object.assign(process.env, identityEnv);
    let res;
    try {
      res = release({ push: true });
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    assert.equal(res.ok, true, lines(res));
    assert.equal(res.release.pushed, true);
    assert.equal(res.release.author, `${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}>`);
    const objects = target.show('main', 'commit') + target.show('v1.2.3', 'tag');
    assert.ok(!objects.toLowerCase().includes(nick.toLowerCase()), objects);
    assert.equal((objects.match(new RegExp(`${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email.replace(/[.+]/g, '\\$&')}>`, 'g')) ?? []).length, 3);
  });

  test('objectRefusals: a built object whose author or tagger is not the manifest identity refuses', () => {
    const data = { nicknames: ['zzzz'], denylist: [] };
    const raw = ['tree ' + 'a'.repeat(40), 'author Someone Else <se@example.com> 1700000000 +0000',
      `committer ${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}> 1700000000 +0000`, '', 'Harbour v1.2.3', ''].join('\n');
    assert.deepEqual(objectRefusals(raw, RELEASE_IDENTITY, data, 'release commit').map(r => `${r.rule} ${r.path}`), ['identity release commit']);
    const clean = raw.replace('Someone Else <se@example.com>', `${RELEASE_IDENTITY.name} <${RELEASE_IDENTITY.email}>`);
    assert.deepEqual(objectRefusals(clean, RELEASE_IDENTITY, data, 'release commit'), []);
  });
});

describe('export release: the target', () => {
  test('a target that cannot be read refuses, with nothing written', () => {
    releasable('1.2.3');
    const res = shop.run({ target: join(target.dir, 'missing.git'), push: true, testsGate: passingTestsGate() });
    assert.deepEqual(refusalKeys(res).map(k => k.split(' ')[0]), ['target']);
  });
});

describe('manifest: the release identity', () => {
  const base = { in: [{ path: 'lib/', why: 'w' }], out: [{ path: 'x/', why: 'w' }] };
  const problems = release => parseManifest(JSON.stringify({ ...base, release })).refusals.map(r => r.message);

  test('a name and a GitHub noreply address (either form) are accepted; no release key is fine too', () => {
    assert.deepEqual(problems(RELEASE_IDENTITY), []);
    assert.deepEqual(problems({ name: 'Harbour', email: 'harbour-release@users.noreply.github.com' }), []);
    assert.deepEqual(parseManifest(JSON.stringify(base)).refusals, []);
  });

  test('anything else refuses: a real address, an unknown key, a name with < or a newline, a non-object', () => {
    assert.match(problems({ name: 'H', email: 'h@example.com' }).join(), /GitHub noreply address/);
    assert.match(problems({ ...RELEASE_IDENTITY, date: 'x' }).join(), /unknown key "date"/);
    assert.match(problems({ ...RELEASE_IDENTITY, name: 'H <x>' }).join(), /no < or >/);
    assert.match(problems({ ...RELEASE_IDENTITY, name: 'H\nI' }).join(), /one line/);
    assert.match(problems({ ...RELEASE_IDENTITY, name: '' }).join(), /needs a name/);
    assert.match(problems('Harbour').join(), /must be an object/);
  });
});

describe('export CLI: release arguments', () => {
  test('--push without --target and --refresh-lock with --target are bad arguments (exit 2), before anything runs', () => {
    releasable('1.2.3');
    for (const args of [['--push'], ['--refresh-lock', '--target', target.dir], ['--target']]) {
      const res = spawnSync(process.execPath, [CLI, ...args], { cwd: shop.dir, encoding: 'utf8' });
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
      assert.equal(res.stdout, '');
    }
    assert.deepEqual(target.refs(), {});
  });
});

// ---------------------------------------------------------------------------------------------
// The real tests gate on a fixture workshop (LIN-4753 witnesses). The fixture's suites are tiny
// node:test files that record, into the stage's .gate-ran/, which arm ran and with what env; npm ci
// records itself through the root postinstall. So a test reads what the gate really ran, and with
// what. Every real-gate test lives in this file: witness (b) binds an OS-chosen port, and only the CI
// job 'unit' (or a local run) runs the CLI test that probes 3001-3003, so no two real gates race.
const GATE_ARM_SCRIPTS = {
  postinstall: "node -e \"require('fs').mkdirSync('.gate-ran',{recursive:true});require('fs').writeFileSync('.gate-ran/npm-ci','')\"",
  'test:hermetic:keyed': 'GATE_ARM=unit node --test tests/unit/*.test.mjs',
  'test:hermetic:proxy': 'GATE_ARM=unit-proxy node --test tests/unit/*.test.mjs',
  'test:e2e': 'GATE_ARM=e2e node --test tests/e2e/*.test.mjs',
};
const RECORD_ENV = `import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
const KEYS = ['CI', 'CLOCK_SHIFT_DAYS', 'MONGODB_TEST_URI', 'MONGODB_URI', 'HOME', 'SESSION_SECRET', 'GITHUB_TOKEN', 'TZ', 'PLAYWRIGHT_BROWSERS_PATH'];
test('records the env this arm runs with', () => {
  mkdirSync('.gate-ran', { recursive: true });
  writeFileSync('.gate-ran/' + process.env.GATE_ARM + '.json', JSON.stringify(Object.fromEntries(KEYS.map(k => [k, process.env[k] ?? null]))));
});
`;
// Shaped like tests/unit/mongo-smoke.test.js: hard-fails without a URI when CI is set, skips otherwise.
const MONGO_TEST = `import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
const uri = process.env.MONGODB_TEST_URI;
if (!uri && process.env.CI) throw new Error('MONGODB_TEST_URI must be set in CI: the Mongo test must never silently skip');
test('a real-Mongo test', { skip: uri ? false : 'MONGODB_TEST_URI not set; skipping (local dev)' }, () => {
  mkdirSync('.gate-ran', { recursive: true });
  writeFileSync('.gate-ran/mongo-' + process.env.GATE_ARM + '.json', JSON.stringify({ uri, ci: process.env.CI ?? null }));
});
`;
// A test that pins a fixture date 200 days ahead and reads the clock: green on today's clock, red
// once the clock is shifted +400 days, as CI's proxy arm shifts it (tests/fixtures/clock-shift.js
// does the shifting in the real suite; here the fixture applies CLOCK_SHIFT_DAYS itself, since what
// is witnessed is that the gate hands the proxy arm CI's value).
// The date is taken from the real clock (performance.* is never shifted, tests/fixtures/clock-shift.js):
// this file itself runs under CI's +400 day shift on the proxy arm, while the gate's children start
// from an env with no NODE_OPTIONS, on the real clock.
const realNow = () => performance.timeOrigin + performance.now();
const clockTest = () => `import { test } from 'node:test';
import assert from 'node:assert/strict';
const EXPIRES = '${new Date(realNow() + 200 * 86400000).toISOString()}';
test('a fixture date is still ahead of the clock', () => {
  const now = Date.now() + Number(process.env.CLOCK_SHIFT_DAYS || 0) * 86400000;
  assert.ok(now < Date.parse(EXPIRES), 'the fixture date has passed: clock rot');
});
`;
const GATE_SUITE = {
  'tests/unit/env.test.mjs': RECORD_ENV,
  'tests/unit/mongo.test.mjs': MONGO_TEST,
  'tests/e2e/env.test.mjs': RECORD_ENV,
};
const ALL_RAN = ['e2e.json', 'mongo-unit-proxy.json', 'mongo-unit.json', 'npm-ci', 'unit-proxy.json', 'unit.json'];

/** What the gate ran in a stage: the .gate-ran/ records, sorted (empty when nothing ran). */
const gateRan = stageDir => (stageDir && existsSync(join(stageDir, '.gate-ran')) ? readdirSync(join(stageDir, '.gate-ran')).sort() : []);
const gateRecord = (stageDir, name) => JSON.parse(readFileSync(join(stageDir, '.gate-ran', name), 'utf8'));
/** The caller's env with the CI variable gone, as in a developer's shell. */
const withoutCi = env => { const e = { ...env }; delete e.CI; return e; };
// The real gate runner and env, with the port probe stubbed to find nothing: whether 3001-3003 are free
// on the machine running the suite (another workspace's e2e servers, say) is not what these witnesses
// are about. Witness (b) and the end-to-end CLI test, which are, use the real probe.
const realGate = (env = gateEnv(), overrides = {}) => ({ env, portsInUse: () => [], ...overrides });

describe('export release: the real tests gate on a fixture workshop', () => {
  // Only the unit arm runs this: the CLI's real probe bind()s the fixed e2e ports 3001-3003, and unit, unit-proxy and the
  // scheduled newest-lts job may share one runner VM (LIN-4744). The gate it drives runs both fixture arms itself, so the
  // other jobs lose no coverage. Locally GITHUB_JOB is unset, so a local run always runs it.
  const cliSkip = (process.env.CLOCK_SHIFT_DAYS || (process.env.GITHUB_JOB && process.env.GITHUB_JOB !== 'unit'))
    ? 'probes the fixed e2e ports 3001-3003; unit and unit-proxy may share one runner VM (LIN-4744), so only the unit arm runs it'
    : false;
  test('end to end (CLI): a dry run leaves the bare repo untouched and says what it would do; --push commits and tags v<version>', { skip: cliSkip }, () => {
    // The CLI runs the real port probe, so this test needs the e2e ports free; say so plainly if not.
    const held = probePorts();
    assert.deepEqual(held, [], `port(s) ${held.join(', ')} are held on this machine (another workspace's e2e servers?): the CLI's real gate refuses while they are, so this end-to-end test cannot run until they are stopped`);
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: GATE_SUITE });
    const env = withoutCi({
      ...process.env, ...gateEnv(),
      GITHUB_TOKEN: 'caller-token-value', MONGODB_URI: 'mongodb://prod.example.com/harbour', SESSION_SECRET: 'caller-secret',
    });
    const cli = (...args) => {
      const res = spawnSync(process.execPath, [CLI, '--source', 'HEAD', '--target', target.dir, ...args], { cwd: shop.dir, encoding: 'utf8', env });
      const stage = /^staged \d+ files from \S+ at (\S+)$/m.exec(res.stdout)?.[1];
      if (stage) cleanups.push(() => rmSync(stage, { recursive: true, force: true }));
      return { ...res, stage };
    };

    const dry = cli();
    assert.equal(dry.status, 0, dry.stderr);
    assert.deepEqual(target.refs(), {}, 'a dry run writes nothing to the target');
    assert.match(dry.stdout, /^dry run, nothing committed, tagged or pushed\. With --push it would:$/m);
    assert.match(dry.stdout, /^ {2}commit tree [0-9a-f]{40} \(\d+ files\) on .+ main as its first commit$/m);
    assert.match(dry.stdout, /^ {2}as Harbour Release <1234567\+harbour-release@users\.noreply\.github\.com>, message "Harbour v1\.2\.3"$/m);
    assert.match(dry.stdout, /^ {2}tag v1\.2\.3 \(annotated, "Harbour v1\.2\.3"\)$/m);
    assert.match(dry.stdout, /^ {2}push main and v1\.2\.3 atomically$/m);
    // The gate ran everything, each arm with CI's env and nothing of the caller's.
    assert.deepEqual(gateRan(dry.stage), ALL_RAN);
    const [unit, proxy, e2e] = ['unit.json', 'unit-proxy.json', 'e2e.json'].map(n => gateRecord(dry.stage, n));
    for (const r of [unit, proxy, e2e]) {
      assert.equal(r.CI, 'true');
      assert.equal(r.MONGODB_URI, null);
      assert.equal(r.GITHUB_TOKEN, null);
      assert.notEqual(r.HOME, env.HOME);
      assert.equal(r.TZ, 'UTC');
    }
    assert.equal(unit.MONGODB_TEST_URI, 'mongodb://127.0.0.1:27017');
    assert.equal(proxy.MONGODB_TEST_URI, 'mongodb://127.0.0.1:27017');
    assert.equal(unit.CLOCK_SHIFT_DAYS, null);
    assert.equal(proxy.CLOCK_SHIFT_DAYS, '400');
    assert.equal(e2e.SESSION_SECRET, 'test-secret-for-ci', "CI's value, not the caller's");
    assert.equal(e2e.MONGODB_TEST_URI, null);

    const push = cli('--push');
    assert.equal(push.status, 0, push.stderr);
    assert.deepEqual(gateRan(push.stage), ALL_RAN);
    const refs = target.refs();
    assert.deepEqual(Object.keys(refs).sort(), ['refs/heads/main', 'refs/tags/v1.2.3']);
    assert.match(push.stdout, new RegExp(`^released v1\\.2\\.3: commit ${refs['refs/heads/main']} on .+ main \\(as its first commit\\), tag v1\\.2\\.3, as Harbour Release <`, 'm'));
    const files = target.git('ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean);
    assert.ok(!files.some(f => f.startsWith('.gate-ran/')), 'what the tests wrote in the stage never ships');
  });

  test('a failing test refuses: no tag and no push', () => {
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: { ...GATE_SUITE, 'tests/e2e/broken.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => assert.fail('a failing fixture test'));\n" } });
    const res = release({ push: true, testsGate: realGate() });
    assert.deepEqual(refusalKeys(res), ['tests e2e']);
    assert.match(lines(res), /"npm run test:e2e --" failed \(exit 1\) in the stage; no tag and no push/);
    assert.deepEqual(target.refs(), {});
  });

  test('(a) no EXPORT_MONGODB_TEST_URI refuses before running anything (not even npm ci): no tag and no push', () => {
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: GATE_SUITE });
    const env = gateEnv();
    delete env.EXPORT_MONGODB_TEST_URI;
    const res = release({ push: true, testsGate: realGate(env) });
    assert.deepEqual(refusalKeys(res), ['tests-setup EXPORT_MONGODB_TEST_URI']);
    assert.match(lines(res), /Supply a throwaway loopback MongoDB, e\.g\. EXPORT_MONGODB_TEST_URI=mongodb:\/\/127\.0\.0\.1:27017/);
    assert.deepEqual(gateRan(res.stageDir), []);
    assert.deepEqual(target.refs(), {});
  });

  test('(b) a dummy server on a held port refuses "port <n> in use"; the gate never runs against it: no tag and no push', async () => {
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: GATE_SUITE });
    const dummy = createServer(socket => socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok'));
    // An OS-chosen port, never a fixed one: unit and unit-proxy may share one runner VM (LIN-4744).
    await new Promise((resolve, reject) => { dummy.once('error', reject); dummy.listen(0, '127.0.0.1', resolve); });
    const port = dummy.address().port;
    try {
      // The real probe, asked about that port alone: it refuses exactly that whatever else the host holds.
      const res = release({ push: true, testsGate: realGate(gateEnv(), { portsInUse: undefined, ports: [port] }) });
      assert.deepEqual(refusalKeys(res), [`tests-setup port ${port}`], lines(res));
      assert.match(lines(res), new RegExp(`port ${port} in use; e2e must start its own server on it, never test whatever is listening there`));
      assert.deepEqual(gateRan(res.stageDir), [], 'nothing ran against the dummy server');
      assert.deepEqual(target.refs(), {});
    } finally {
      await new Promise(r => (dummy.listening ? dummy.close(r) : r()));
    }
  });

  test('(c) a fixture test failing only under CLOCK_SHIFT_DAYS=400 refuses on the proxy arm: no tag and no push', () => {
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: { ...GATE_SUITE, 'tests/unit/clock.test.mjs': clockTest() } });
    const res = release({ push: true, testsGate: realGate() });
    assert.deepEqual(refusalKeys(res), ['tests unit-proxy']);
    // The same test passed on the unit arm, on today's clock: only the shift makes it fail.
    assert.deepEqual(gateRan(res.stageDir), ['mongo-unit-proxy.json', 'mongo-unit.json', 'npm-ci', 'unit-proxy.json', 'unit.json']);
    assert.equal(gateRecord(res.stageDir, 'unit-proxy.json').CLOCK_SHIFT_DAYS, '400');
    assert.deepEqual(target.refs(), {});
  });

  test('(d) a fixture Mongo test runs, not skipped, with CI unset in the caller shell', () => {
    releasable('1.2.3', { scripts: GATE_ARM_SCRIPTS, files: GATE_SUITE });
    const callerEnv = withoutCi(gateEnv());
    assert.equal('CI' in callerEnv, false);
    // Control: outside the gate, in that shell with no URI, the same test skips silently.
    const plain = mkdtempSync(join(tmpdir(), 'export-mongo-control-'));
    cleanups.push(() => rmSync(plain, { recursive: true, force: true }));
    writeFileSync(join(plain, 'mongo.test.mjs'), MONGO_TEST);
    const control = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'mongo.test.mjs'], { cwd: plain, encoding: 'utf8', env: { PATH: process.env.PATH, GATE_ARM: 'plain' } });
    assert.equal(control.status, 0, control.stdout + control.stderr);
    assert.match(control.stdout, /^# skipped 1$/m);
    assert.equal(existsSync(join(plain, '.gate-ran')), false);

    const res = release({ testsGate: realGate(callerEnv) });
    assert.equal(res.ok, true, lines(res));
    for (const arm of ['unit', 'unit-proxy']) {
      assert.deepEqual(gateRecord(res.stageDir, `mongo-${arm}.json`), { uri: callerEnv.EXPORT_MONGODB_TEST_URI, ci: 'true' }, `${arm}: the Mongo test ran`);
    }
    assert.deepEqual(target.refs(), {});
  });
});
