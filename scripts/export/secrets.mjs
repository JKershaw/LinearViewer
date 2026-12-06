// SPDX-License-Identifier: AGPL-3.0-or-later
// The secret scan on the stage (LIN-4753, plan-4c992e32 item 8). The same scanner and the same rule
// CI's `secret-scan` job runs (`lib/secret-scan.js` scanDirectory, P1 narrowed its allowlist to the
// one exact fixture file), over the built stage rather than the workshop: what ships is what is read.
// The stage is a git work tree with every file added (stage.mjs), so scanDirectory lists it with
// `git ls-files` and a tracked `data/` or `.env` is read, not skipped by name.
//
// It fails closed as the scanner does: a path it could not read refuses as surely as a hit, so a
// clean result means every shipped file was looked at. A refusal names the file and line and the
// redacted match, never the secret itself.
import { scanDirectory } from '../../lib/secret-scan.js';
import { RULES, refuse } from './refusal.mjs';

/** Refusals for every secret, and every unreadable path, scanDirectory reports in the stage. */
export function secretRefusals(stageDir) {
  const result = scanDirectory(stageDir);
  return [
    ...result.findings.map(f => refuse(RULES.SECRET, f.filePath,
      `${f.ruleName} at line ${f.line}, column ${f.column} (${f.redacted}); remove the secret from the source and rotate it`)),
    ...result.errors.map(e => refuse(RULES.SECRET, e.path, `could not be scanned (${e.type}): ${e.message}`)),
  ];
}
