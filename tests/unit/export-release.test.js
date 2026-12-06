// LIN-4753: the release (scripts/export/release.mjs, pipeline.mjs RELEASE_STEPS) on a fixture
// workshop, with a local bare repository standing in for the public repo. Version and tag, the
// manifest's identity (never the machine's), P3's rules over the release texts, the dry run by
// default, and one atomic commit + tag on the target's main only under push.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_SECRETS } from '../fixtures/secret-scan-fixtures.js';
import {
  FIXTURE_WORKFLOW, PLANTED, RELEASE_IDENTITY, fixtureLock, fixturePackage, gateEnv, makeBareTarget, makeWorkshop, passingTestsGate, refusalKeys,
} from './helpers/export-workshop.js';
import { parseManifest } from '../../scripts/export/manifest.mjs';
import { SEMVER, objectRefusals, publishRelease } from '../../scripts/export/release.mjs';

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
function releasable(version = '1.2.3', { identity = RELEASE_IDENTITY, files = {}, exceptions } = {}) {
  shop = makeWorkshop();
  shop.commitManifest({
    in: [{ path: 'lib/', why: 'The product code.' }, { path: 'package-lock.json', why: 'npm ci reads it.' }],
    out: [{ path: 'scripts/export/', why: 'The export tool itself.' }, { path: '.github/', why: 'CI; the gate reads it at the source.' }],
    ...(identity ? { release: identity } : {}),
    ...(exceptions ? { exceptions } : {}),
  });
  shop.commit({
    'lib/a.js': 'export const a = 1;\n', 'package.json': fixturePackage(version), 'package-lock.json': fixtureLock(version),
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

  test('a refusal on the stage (a planted secret) leaves no tag and no push', () => {
    releasable('1.2.3', { files: { 'lib/k.json': `{ "token": "${FIXTURE_SECRETS.linearApiKey}" }\n` } });
    const res = release({ push: true });
    assert.equal(res.ok, false);
    assert.deepEqual(refusalKeys(res), ['secret lib/k.json']);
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
    const env = {
      ...process.env,
      ...gateEnv(),
      HOME: home,
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_AUTHOR_NAME: `${nick}AI`, GIT_AUTHOR_EMAIL: `ai@${nick.toLowerCase()}.com`,
      GIT_COMMITTER_NAME: `${nick}AI`, GIT_COMMITTER_EMAIL: `ai@${nick.toLowerCase()}.com`,
    };
    // The caller's identity really is the nickname: a plain commit made with this env carries it.
    const probe = spawnSync('git', ['-C', shop.dir, 'var', 'GIT_AUTHOR_IDENT'], { encoding: 'utf8', env });
    assert.match(probe.stdout, new RegExp(`^${nick}AI <ai@`));

    const res = spawnSync(process.execPath, [CLI, '--source', 'HEAD', '--target', target.dir, '--push'], { cwd: shop.dir, encoding: 'utf8', env });
    const stage = /at (\S+)\s*$/m.exec(res.stdout)?.[1];
    if (stage) cleanups.push(() => rmSync(stage, { recursive: true, force: true }));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^released v1\.2\.3: commit [0-9a-f]{40} on .+ main \(as its first commit\), tag v1\.2\.3, as Harbour Release </m);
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

  test('a dry run prints what --push would do and exits 0', () => {
    releasable('1.2.3');
    const res = spawnSync(process.execPath, [CLI, '--source', 'HEAD', '--target', target.dir], { cwd: shop.dir, encoding: 'utf8', env: { ...process.env, ...gateEnv() } });
    const stage = /at (\S+)\s*$/m.exec(res.stdout)?.[1];
    if (stage) cleanups.push(() => rmSync(stage, { recursive: true, force: true }));
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^dry run, nothing committed, tagged or pushed\. With --push it would:$/m);
    assert.match(res.stdout, /^ {2}tag v1\.2\.3 \(annotated, "Harbour v1\.2\.3"\)$/m);
    assert.match(res.stdout, / as its first commit$/m);
    assert.deepEqual(target.refs(), {});
  });
});
