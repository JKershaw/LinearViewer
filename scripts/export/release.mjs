// SPDX-License-Identifier: AGPL-3.0-or-later
// The release (LIN-4753, plan-4c992e32 items 9-11): after the stage passes every check, one new
// commit on the target repository's `main` holding exactly the stage, tagged `v<version>`.
//
//   version   from the stage's package.json (what ships); a version that is not semver refuses,
//             and so does a target that already holds the tag `v<version>`.
//   identity  the commit and the tag carry the manifest's `release` name and GitHub noreply
//             address and the message `Harbour v<version>`, never the machine's git identity:
//             git runs them with the global and system config shut out and every inherited GIT_*
//             variable dropped, so neither user.name nor GIT_AUTHOR_NAME can reach them. P3's rules
//             (rules.mjs checkText) run over the author, committer, message and tag text before
//             anything is built, and again over the built commit and tag objects before the push.
//   dry run   the default. Without `push` nothing is committed, tagged or pushed (the target is
//             only read, with ls-remote) and the plan says what would be. With `push` the commit and
//             tag are built in the stage repo and pushed atomically: both refs land or neither does.
//
// The steps run after the stage checks and the secret scan (pipeline.mjs RELEASE_STEPS); a refusal
// anywhere before `publish` leaves no commit, no tag and no push.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { join, resolve } from 'node:path';
import { RULES, refuse } from './refusal.mjs';
import { checkText } from './rules.mjs';

// semver.org's own pattern (2.0.0), anchored: no leading `v`, no leading zeros.
export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
export const RELEASE_BRANCH = 'main';
export const tagFor = version => `v${version}`;
export const messageFor = version => `Harbour v${version}`;
const MAX_BUFFER = 64 * 1024 * 1024;

// Variables that point git at another repository or index; dropped for every git call here so the
// stage repo and the target are the only repositories touched, whatever the caller's shell holds.
const REPO_LOCATING = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES'];

/**
 * The env for git calls that read or write the target (ls-remote, fetch, push): the caller's own,
 * so credentials for a real remote still work, less the repo-locating variables, and never a prompt.
 * These calls create no objects, so no identity passes through them.
 */
export function networkEnv(base = process.env) {
  const env = { ...base };
  for (const k of REPO_LOCATING) delete env[k];
  return { ...env, GIT_TERMINAL_PROMPT: '0' };
}

/**
 * The env for git calls that write a commit or a tag: no global or system config (so no
 * user.name, user.email, signing or template from this machine), no inherited GIT_* variable at
 * all, and the manifest's identity as author, committer and tagger.
 */
export function identityEnv(identity, base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('GIT_')) env[k] = v;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

function git(cwd, args, env) {
  const res = spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=' + devNull, ...args], { encoding: 'utf8', env, maxBuffer: MAX_BUFFER });
  if (res.error) throw res.error;
  return res;
}

const gitError = res => String(res.stderr || res.stdout || '').trim().split('\n').slice(-3).join(' / ');

/** A target written as a local path that exists is used absolute (git runs with -C in the stage). */
export const normalizeTarget = target => (existsSync(target) ? resolve(target) : target);

/** The version in the stage's package.json: `{ version, refusals }`. */
export function readVersion(stageDir) {
  const at = message => ({ version: null, refusals: [refuse(RULES.VERSION, 'package.json', message)] });
  const path = join(stageDir, 'package.json');
  if (!existsSync(path)) return at('the stage has no package.json to read the version from');
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    return at(`package.json is not valid JSON: ${err.message}`);
  }
  const version = pkg?.version;
  if (typeof version !== 'string' || !SEMVER.test(version)) {
    return at(`version ${JSON.stringify(version ?? null)} is not semver (MAJOR.MINOR.PATCH, as semver.org 2.0.0); the tag is v<version>`);
  }
  return { version, refusals: [] };
}

/** The texts a release writes, each as git will record it. */
export function releaseTexts(identity, version) {
  const person = `${identity.name} <${identity.email}>`;
  return { author: person, committer: person, message: messageFor(version), tag: tagFor(version), tagMessage: messageFor(version) };
}

const TEXT_LABELS = {
  author: 'commit author', committer: 'commit committer', message: 'commit message', tag: 'tag name', tagMessage: 'tag message',
};

/** P3's rules over each release text: refusals naming which text carried the hit. */
export function releaseTextRefusals(texts, rulesData) {
  return Object.entries(TEXT_LABELS).flatMap(([key, label]) => checkText(texts[key], rulesData, label));
}

/**
 * What the target holds now, read with ls-remote (nothing is written): `{ main, tagExists, refusals }`.
 * `main` is the sha of its main branch, or null when it has none yet (the first release).
 */
export function readTarget(target, tag, env = networkEnv()) {
  const res = spawnSync('git', ['ls-remote', '--', target, `refs/heads/${RELEASE_BRANCH}`, `refs/tags/${tag}`], {
    encoding: 'utf8', env, maxBuffer: MAX_BUFFER,
  });
  if (res.error || res.status !== 0) {
    return { main: null, tagExists: false, refusals: [refuse(RULES.TARGET, target, `cannot read the target repository: ${res.error?.message ?? gitError(res)}`)] };
  }
  let main = null;
  let tagExists = false;
  for (const line of res.stdout.split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t');
    if (ref === `refs/heads/${RELEASE_BRANCH}`) main = sha;
    if (ref === `refs/tags/${tag}` || ref === `refs/tags/${tag}^{}`) tagExists = true;
  }
  const refusals = tagExists
    ? [refuse(RULES.TAG_EXISTS, tag, `the target already holds ${tag}; a version is released once: raise the version in package.json`)]
    : [];
  return { main, tagExists, refusals };
}

/** The tree the stage's index holds: exactly what was staged and checked. */
export function stageTree(stageDir) {
  const res = git(stageDir, ['write-tree'], networkEnv());
  if (res.status !== 0) throw new Error(`git write-tree failed: ${gitError(res)}`);
  return res.stdout.trim();
}

const PERSON_LINE = /^(author|committer|tagger) (.*) <([^>]*)> \d+ [+-]\d{4}$/;

/**
 * Checks a built commit or tag object: every author, committer and tagger line names the manifest
 * identity exactly, and P3's rules find nothing in the object's text. Refusals name the object.
 */
export function objectRefusals(rawText, identity, rulesData, label) {
  const refusals = [];
  const header = rawText.split('\n\n')[0];
  const people = header.split('\n').map(l => PERSON_LINE.exec(l)).filter(Boolean);
  if (!people.length) refusals.push(refuse(RULES.IDENTITY, label, `${label} has no author, committer or tagger line to check`));
  for (const [, role, name, email] of people) {
    if (name !== identity.name || email !== identity.email) {
      refusals.push(refuse(RULES.IDENTITY, label, `${label} ${role} is "${name} <${email}>", not the manifest's release identity`));
    }
  }
  refusals.push(...checkText(rawText, rulesData, label));
  return refusals;
}

/**
 * Builds the release commit and tag in the stage repo and pushes both atomically to the target's
 * main and tags. `plan` is what the release-plan step read: `{ target, tree, parent, version, tag,
 * message, identity }`. Returns `{ commit, refusals }`; on any refusal nothing has been pushed
 * (a failure before the push leaves the target as it was; an atomic push lands both refs or none).
 */
export function publishRelease(stageDir, plan, rulesData) {
  const fail = (path, message) => ({ commit: null, refusals: [refuse(RULES.PUSH, path, message)] });
  const net = networkEnv();
  const id = identityEnv(plan.identity);
  let parent = null;
  if (plan.parent) {
    const fetched = git(stageDir, ['fetch', '--no-tags', '--quiet', '--', plan.target, `refs/heads/${RELEASE_BRANCH}`], net);
    if (fetched.status !== 0) return fail(plan.target, `could not fetch the target's ${RELEASE_BRANCH}: ${gitError(fetched)}`);
    parent = git(stageDir, ['rev-parse', 'FETCH_HEAD'], net).stdout.trim();
    if (parent !== plan.parent) return fail(plan.target, `the target's ${RELEASE_BRANCH} moved from ${plan.parent} to ${parent} while the release ran; run it again`);
  }
  const commitRes = git(stageDir, ['commit-tree', plan.tree, ...(parent ? ['-p', parent] : []), '-m', plan.message], id);
  if (commitRes.status !== 0) return fail(plan.tag, `git commit-tree failed: ${gitError(commitRes)}`);
  const commit = commitRes.stdout.trim();
  const tagRes = git(stageDir, ['tag', '-a', plan.tag, '-m', plan.message, commit], id);
  if (tagRes.status !== 0) return fail(plan.tag, `git tag failed: ${gitError(tagRes)}`);

  const refusals = [
    ...objectRefusals(git(stageDir, ['cat-file', 'commit', commit], net).stdout, plan.identity, rulesData, 'release commit'),
    ...objectRefusals(git(stageDir, ['cat-file', 'tag', plan.tag], net).stdout, plan.identity, rulesData, 'release tag'),
  ];
  if (refusals.length) return { commit: null, refusals };

  const pushed = git(stageDir, ['push', '--atomic', '--porcelain', '--', plan.target,
    `${commit}:refs/heads/${RELEASE_BRANCH}`, `refs/tags/${plan.tag}:refs/tags/${plan.tag}`], net);
  if (pushed.status !== 0) return fail(plan.target, `git push refused; nothing was pushed: ${gitError(pushed)}`);
  return { commit, refusals: [] };
}
