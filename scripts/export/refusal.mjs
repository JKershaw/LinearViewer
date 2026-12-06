// SPDX-License-Identifier: AGPL-3.0-or-later
// The export's one refusal type (LIN-4752). Every step of the pipeline that says no says it with an
// ExportRefusal naming the rule it applied and the path it applied it to, so the CLI prints one line
// shape and a test asserts `rule path` pairs. A new step adds its rule name to RULES and refuses the
// same way. A refusal may carry extra fields for its rule (import-missing sets `target`).

export const RULES = Object.freeze({
  SOURCE: 'source', // the named source is not a commit
  MANIFEST: 'manifest', // the manifest is missing, unreadable or malformed
  ENTRY_KIND: 'entry-kind', // a tracked path git cannot export as a plain file (symlink, submodule)
  UNCLASSIFIED: 'unclassified', // a tracked path no manifest entry covers
  LOCK: 'lock', // the lock itself is malformed
  LOCK_MISSING: 'lock-missing', // a path the manifest includes that the lock lacks
  LOCK_STALE: 'lock-stale', // a lock line for a path that does not go
  STAGE: 'stage', // the stage could not be built exactly as selected
  RULES_DATA: 'rules-data', // the rules data file is missing or malformed, or appears in the stage
  NICKNAME: 'nickname', // the owner's nickname (rules.mjs)
  PERSONAL_PATH: 'personal-path', // a home directory with a real name (rules.mjs)
  DENYLIST: 'denylist', // a denylisted account id or handle (rules.mjs)
  UNUSED_EXCEPTION: 'unused-exception', // a manifest exception no hit needs
  PAPER: 'paper', // a papers entry is malformed, uncleared or names a missing file
  PINNED: 'pinned', // an in entry or paper overlaps a pinned-out path
  IMPORT_MISSING: 'import-missing', // a shipped file imports a stage path the stage lacks (stage-checks.mjs)
  REQUIRED_FILE: 'required-file', // README.md, package.json, LICENSE or CONTRIBUTING.md missing
  FONT_LICENCE: 'font-licence', // a .woff2 ships without SIL OFL text in the stage
  PACKAGE_FILES: 'package-files', // package.json files names a path the stage lacks
  SECRET: 'secret', // lib/secret-scan.js found a secret in the stage, or could not read a path (secrets.mjs)
  VERSION: 'version', // package.json in the stage has no semver version (release.mjs)
  IDENTITY: 'identity', // the manifest's release identity is missing, or a commit or tag does not carry it (release.mjs)
  TARGET: 'target', // the target repository cannot be read (release.mjs)
  TAG_EXISTS: 'tag-exists', // the target already holds the tag v<version> (release.mjs)
  PUSH: 'push', // building or pushing the release commit and tag failed (release.mjs)
  TESTS_WORKFLOW: 'tests-workflow', // test.yml is missing, or its test steps are not the three the gate runs (tests-gate.mjs)
  TESTS_SETUP: 'tests-setup', // a precondition of the tests gate fails: Mongo URI, browsers, a port in use (tests-gate.mjs)
  TESTS: 'tests', // npm ci or a test step failed in the stage (tests-gate.mjs)
});

export class ExportRefusal extends Error {
  /**
   * @param {string} rule one of RULES (or a later step's own rule name)
   * @param {string} path the repo-relative path, ref or directory the rule refused
   * @param {string} message one sentence: what is wrong and what would fix it
   */
  constructor(rule, path, message) {
    super(message);
    this.name = 'ExportRefusal';
    this.rule = rule;
    this.path = path;
  }

  toString() {
    return `refused [${this.rule}] ${this.path}: ${this.message}`;
  }
}

export const refuse = (rule, path, message) => new ExportRefusal(rule, path, message);
