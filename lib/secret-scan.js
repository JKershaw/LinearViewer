/**
 * High-confidence secret scanning engine (LIN-2573).
 *
 * Scans source code and served JavaScript for secrets using gitleaks-class
 * high-confidence pattern matching, entropy filtering, and fixture path allowlisting.
 *
 * Rules:
 * - Allowlist by fixture path, never by pattern (preserves detectability of bootstrap tokens).
 * - High-confidence patterns only (reduces false positives).
 * - Shannon entropy verification where appropriate.
 * - Secret redaction in reporting.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Calculate Shannon entropy of a string (bits per symbol).
 *
 * @param {string} str
 * @returns {number}
 */
export function shannonEntropy(str) {
  if (!str || str.length === 0) return 0;
  const counts = new Map();
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Redact secret for safe display in logs and reports.
 *
 * @param {string} secret
 * @returns {string}
 */
export function redactSecret(secret) {
  if (!secret || typeof secret !== 'string') return '[REDACTED]';
  if (secret.length <= 8) return '***[REDACTED]***';
  const prefix = secret.slice(0, 4);
  const suffix = secret.slice(-4);
  return `${prefix}...[REDACTED]...${suffix}`;
}

/**
 * Paths containing documented benign test fixtures.
 *
 * IMPORTANT (LIN-2573): We allowlist by fixture path, never by pattern, so that
 * documented bootstrap token shapes in test fixtures do not trigger false positives,
 * while maintaining strict detection everywhere else in the codebase and public assets.
 *
 * LIN-4750: under `tests/fixtures/` only the scanner's own inputs are allowlisted, as one
 * exact file. Every other fixture (captured tracker text, goldens) ships and is scanned.
 * The leading `(?:^|[\\/])` is there because `scanDirectory` checks absolute paths.
 * `.gitleaks.toml` mirrors this list; `tests/unit/secret-scan.test.js` checks the two agree.
 */
export const ALLOWLISTED_FIXTURE_PATHS = [
  /(?:^|[\\/])tests[\\/]fixtures[\\/]secret-scan-fixtures\.js$/,
  /(?:^|[\\/])scripts[\\/]eval[\\/]fixtures[\\/]/,
  /(?:^|[\\/])scripts[\\/]eval[\\/]lin-263-spike[0-9]+-out[\\/]fixtures[\\/]/,
];

/**
 * Directories to ignore during recursive filesystem traversal. These, and `.env` files, are skipped
 * only when Git does not track the path: a tracked path is scanned wherever it lives (LIN-2851).
 */
export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.playwright',
  'data',
  'test-results',
  'state',
  '.local'
]);

/**
 * Binary and non-source extensions to skip.
 */
export const NON_SOURCE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.svg',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.lock',
  '.DS_Store'
]);

/**
 * Known placeholder / dummy patterns to suppress.
 */
const KNOWN_PLACEHOLDER_REGEXES = [
  /test-secret-for-ci/,
  /<[^>]+>/,
  /your[_-]?(?:token|secret|key|api)/i,
  /my[_-]?(?:token|secret|key|api)/i,
  /placeholder/i,
  /example[_-]?(?:token|secret|key)/i,
  /dummy[_-]?(?:token|secret|key)/i,
  /\b[xX]{6,}\b/,
  /^(?:fake|mock|test)[_-]/i,
];

/**
 * Checks if a string is an obvious placeholder.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isPlaceholder(text) {
  return KNOWN_PLACEHOLDER_REGEXES.some(re => re.test(text));
}

/**
 * High-confidence secret rules.
 */
// LIN-3818: the exact footer `private-key-block` ends on (same alternation), so a truncated key
// followed by any other `-----END ...` line (CERTIFICATE, OF LOG) is still reported as truncated.
const PRIVATE_KEY_FOOTER_AT_START = /^-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/;

// LIN-3818: first whitespace-delimited token of a truncated-PEM body once Proc-Type/DEK-Info
// header lines are removed: the only token that is key material whenever a key is present.
function truncatedPemFirstToken(body) {
  return body.replace(/(?:Proc-Type|DEK-Info):[^\n]*/g, ' ').trim().split(/\s+/, 1)[0];
}

export const SECRET_RULES = [
  {
    id: 'aws-access-key-id',
    name: 'AWS Access Key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    confidence: 'high'
  },
  {
    id: 'aws-secret-access-key',
    name: 'AWS Secret Access Key',
    regex: /(?:aws_secret_access_key|aws_secret_key)\s*[:=]\s*["']([a-zA-Z0-9/+=]{40})["']/gi,
    confidence: 'high'
  },
  {
    id: 'github-pat',
    name: 'GitHub Personal Access Token (classic)',
    regex: /\bghp_[a-zA-Z0-9]{36}\b/g,
    confidence: 'high'
  },
  {
    id: 'github-fine-grained-pat',
    name: 'GitHub Fine-Grained Personal Access Token',
    regex: /\bgithub_pat_[a-zA-Z0-9_]{82}\b/g,
    confidence: 'high'
  },
  {
    id: 'github-oauth',
    name: 'GitHub OAuth Access Token',
    regex: /\bgho_[a-zA-Z0-9]{36}\b/g,
    confidence: 'high'
  },
  {
    id: 'github-app-token',
    name: 'GitHub App User/Server Token',
    regex: /\b(?:ghu|ghs)_[a-zA-Z0-9]{36}\b/g,
    confidence: 'high'
  },
  {
    id: 'linear-api-key',
    name: 'Linear API Key',
    regex: /\blin_api_[a-zA-Z0-9]{40}\b/g,
    confidence: 'high'
  },
  {
    id: 'linear-oauth',
    name: 'Linear OAuth Token',
    regex: /\blin_oauth_[a-zA-Z0-9]{40}\b/g,
    confidence: 'high'
  },
  {
    id: 'openai-api-key',
    name: 'OpenAI API Key',
    regex: /\bsk-(?:proj-|live-)?[a-zA-Z0-9]{32,}\b/g,
    confidence: 'high'
  },
  {
    id: 'anthropic-api-key',
    name: 'Anthropic API Key',
    regex: /\bsk-ant-[a-zA-Z0-9_\-]{32,}\b/g,
    confidence: 'high'
  },
  {
    id: 'openrouter-api-key',
    name: 'OpenRouter API Key',
    regex: /\bsk-or-v1-[a-f0-9]{64}\b/g,
    confidence: 'high'
  },
  {
    id: 'slack-token',
    name: 'Slack Token',
    regex: /\bxox[baprs]-[0-9a-zA-Z]{10,48}\b/g,
    confidence: 'high'
  },
  {
    id: 'stripe-secret-key',
    name: 'Stripe Secret Key',
    regex: /\b[sr]k_live_[0-9a-zA-Z]{24,}\b/g,
    confidence: 'high'
  },
  {
    id: 'private-key-block',
    name: 'Private Key Block',
    // LIN-3780: ENCRYPTED added to the prefix list (PKCS#8 "BEGIN ENCRYPTED PRIVATE KEY").
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----([\s\S]*?)-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
    confidence: 'high',
    validate: (match, body) => {
      // Body must be non-empty and not just dummy repeated characters like 'AAAA'
      const cleanBody = body.replace(/\s+/g, '');
      if (cleanBody.length < 32) return false;
      if (shannonEntropy(cleanBody) < 2.5) return false;
      return true;
    }
  },
  {
    id: 'bearer-auth-token',
    name: 'Bearer Authentication Token',
    regex: /(?:Authorization:\s*Bearer|curl[^\n]*\/api\/proxy\/token[^\n]*Bearer)\s+([A-Za-z0-9_\-]{32,})/gi,
    confidence: 'high',
    validate: (match, token) => {
      if (isPlaceholder(token)) return false;
      // High-entropy token (exclude test words or repetitions)
      return shannonEntropy(token) >= 3.2;
    }
  },
  {
    id: 'harbour-bootstrap-token',
    name: 'Harbour Token',
    // LIN-3795: tokens minted since carry hbp_/hbd_/hbf_ + 43 base64url chars and are
    // masked bare (kept in step with lib/harbour-token-format.js by a unit test; this
    // file must not import it). Legacy unprefixed 43-char tokens are masked only after
    // Bearer, in a *_token assignment, or in the exchange reply `"token": "..."`.
    // The end boundary lives inside the bare lookahead only: a 43-char share token
    // can never enter the bare branch (it needs 47 chars), and the context branches
    // keep masking the first 43 chars of a longer value. Exactly ONE capture group:
    // consumers use match[1] and the redactor replaces it.
    regex: /(?:(?:(?:bootstrap|proxy|working)[_-]?token\s*[:=]\s*["']|Bearer\s+|"token"\s*:\s*")|(?<![A-Za-z0-9_-])(?=hb[pdf]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])))(hb[pdf]_[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{43})["']?/gi,
    confidence: 'high',
    validate: (match, token) => {
      if (!token || token.length < 40) return false;
      if (isPlaceholder(token)) return false;
      return shannonEntropy(token) >= 3.3;
    }
  },
  {
    id: 'generic-secret-assignment',
    name: 'Generic Secret Assignment',
    regex: /(?:api_?key|secret_?key|auth_?token|access_?token)\s*[:=]\s*["']([a-zA-Z0-9_\-.~+/=]{28,})["']/gi,
    confidence: 'high',
    validate: (match, val) => {
      if (isPlaceholder(val)) return false;
      // Exclude descriptive hyphen-separated English words/slugs like "rotated-lin1544-access-token"
      if (/^[a-z]+(?:-[a-z0-9]+){2,}$/i.test(val)) return false;
      return shannonEntropy(val) >= 3.2;
    }
  },
  // ---- LIN-3780: Railway-incident secret types missing from the table, so public
  // /t/ pages (maskSecretsInHtml -> findSecretMatches) served them unmasked. ----
  {
    id: 'private-key-block-truncated',
    name: 'Private Key Block (truncated, no END footer)',
    // LIN-3780: a PEM cut off before its footer (pasted log tail, clipped comment). Body is
    // base64 + whitespace + Proc-Type/DEK-Info lines only, capped at 8 KiB, so a source line like
    // `'-----BEGIN RSA PRIVATE KEY-----' + 'A'.repeat(n)` is not matched. '-' is excluded from the
    // plain class so an END line stops the body; validate then rejects a match whose next text is
    // the footer, leaving complete blocks to the rule above. Each Proc-Type/DEK-Info header is one
    // bounded unit ending at a newline or end of input (no `m` flag, so `$` is end of input):
    // letting `[^\n]*` stop anywhere and the base64 class take the rest made the split ambiguous,
    // ~20x backtracking per line (ReDoS).
    // LIN-3818: no end-of-input anchor. The anchor made `PEM + "\nend of log."` (trailing text in
    // the same text node) match nothing, so public /t/ pages served the key unmasked. With no
    // lookahead after the body the match is a single greedy pass (linear, never backtracks); the header unit is tried first
    // because the plain class would otherwise eat `Proc` and stop at the '-'. Exactly ONE capture
    // group: consumers use match[1].
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----((?:(?:Proc-Type|DEK-Info):[^\n]{0,256}(?:\n|$)|[A-Za-z0-9+\/=\s]){0,8192})/g,
    confidence: 'high',
    // LIN-3818: trailing text now lands in the body, so the placeholder check (which would see
    // `placeholder`, `xxxxxx`, ... anywhere in it) looks at the first token only. A key-shaped
    // first token (32+ base64 chars) is the subject; otherwise '' when more text follows (the
    // validate below still applies) and null (today's behavior: whole match) at end of input.
    // Residual: a 32+ first token that is not placeholder-shaped is treated as key material.
    placeholderSubject: (match, body, atEnd) => {
      const first = truncatedPemFirstToken(body);
      if (/^[A-Za-z0-9+\/=]{32,}$/.test(first)) return first;
      return atEnd ? null : '';
    },
    validate: (match, body, atEnd, footerFollows) => {
      if (footerFollows) return false;
      // findSecretMatches passes `match[1] || fullMatch`, so an empty body arrives as the full match.
      if (body === match) return false;
      // LIN-3818: with text after the body, a bare header followed by prose (or header + IV + prose)
      // must not match: require the header-stripped body to start with an unbroken 32-char base64 run.
      if (!atEnd && !/^[A-Za-z0-9+\/=]{32}/.test(truncatedPemFirstToken(body))) return false;
      const cleanBody = body.replace(/(?:Proc-Type|DEK-Info):[^\n]*/g, '').replace(/\s+/g, '');
      if (cleanBody.length < 32) return false;
      return shannonEntropy(cleanBody) >= 2.5;
    }
  },
  {
    id: 'resend-api-key',
    name: 'Resend API Key',
    // LIN-3780: `re_<8>_<24+>` (current) or bare `re_<32+>`; underscore-bearing identifiers like
    // `re_split_lines_helper_fn` do not fit either shape.
    regex: /\bre_(?:[A-Za-z0-9]{8}_[A-Za-z0-9]{24,}|[A-Za-z0-9]{32,})\b/g,
    confidence: 'high'
  },
  {
    id: 'atlassian-api-token',
    name: 'Atlassian API Token',
    // LIN-3780: ATATT3 user API tokens; LIN-3794: ATCTT3 access tokens (Bitbucket workspace/project/repo,
    // org-admin keys) share the body shape. Trailing '=' is legal, so no closing \b.
    regex: /\bAT(?:ATT|CTT)3[A-Za-z0-9_\-=]{40,}/g,
    confidence: 'high'
  },
  {
    id: 'atlassian-oauth-secret',
    name: 'Atlassian OAuth Client Secret',
    // LIN-3780: ATOA OAuth 2.0 (3LO) client secrets.
    regex: /\bATOA[A-Za-z0-9_\-=]{30,}/g,
    confidence: 'high'
  },
  {
    id: 'mongodb-uri-credentials',
    name: 'MongoDB URI Credentials',
    // LIN-3780: capture is the password. '$' is excluded from user and password so shell-expanded
    // forms (`$MONGOUSER:$MONGOPASSWORD`, docs/operator-execution.md) never match; validate also
    // rejects placeholders and obvious throwaway words so test fixtures do not trip the tree scan.
    regex: /\bmongodb(?:\+srv)?:\/\/[^\s:@\/"'<>$]{1,128}:([^\s@\/"'<>$]{8,256})@/g,
    confidence: 'high',
    validate: (match, pass) => {
      if (isPlaceholder(pass)) return false;
      // Whole word (optionally digit-suffixed) only: `adminZx9Qm4Tk7Wp2Rv8` is a real-looking password and must mask.
      if (/^(?:pass(?:word)?|secret|changeme|admin|root|test|example|mongo)\d*$/i.test(pass)) return false;
      return shannonEntropy(pass) >= 2.5;
    }
  },
  {
    id: 'github-client-secret',
    name: 'GitHub OAuth App Client Secret',
    // LIN-3780: 40 hex with no distinctive prefix, so the `github…client_secret` key is the handle.
    regex: /github[\w.\- ]{0,30}client[_-]?secret["']?\s*[:=]\s*["']?([a-f0-9]{40})\b/gi,
    confidence: 'high',
    validate: (match, val) => !isPlaceholder(val) && shannonEntropy(val) >= 3
  },
  {
    id: 'linear-client-secret',
    name: 'Linear OAuth Client Secret',
    // LIN-3780: prefixless 32+ alphanumerics; needs the `linear…client_secret` key.
    regex: /linear[\w.\- ]{0,30}client[_-]?secret["']?\s*[:=]\s*["']?([A-Za-z0-9]{32,})\b/gi,
    confidence: 'high',
    validate: (match, val) => !isPlaceholder(val) && shannonEntropy(val) >= 3
  },
  {
    id: 'github-refresh-token',
    name: 'GitHub Refresh Token',
    // LIN-3780
    regex: /\bghr_[a-zA-Z0-9]{36,}\b/g,
    confidence: 'high'
  },
  {
    id: 'env-style-secret',
    name: 'Env-style Secret Assignment',
    // LIN-3780: dotenv/shell form only, NO spaces around '='. The spaced/quoted JS form is
    // generic-secret-assignment's job; allowing `\s*=\s*` hit ~23 tree lines (JS constants,
    // blank `.env.example` values running into the next line). Value must not be followed by
    // [\w.(/-] (a call, path or longer identifier) and must look generated (mixed case + digit).
    regex: /\b[A-Z][A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|ACCESS_KEY)=([A-Za-z0-9_\-+=~]{16,})(?![\w.(\/-])/g,
    confidence: 'high',
    validate: (match, val) => {
      if (isPlaceholder(val)) return false;
      if (!/[a-z]/.test(val) || !/[A-Z0-9]/.test(val) || !/[0-9]/.test(val)) return false;
      return shannonEntropy(val) >= 3.2;
    }
  }
];

/**
 * Determines whether a file path is an allowlisted fixture path.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isAllowlistedFixturePath(filePath) {
  if (!filePath) return false;
  return ALLOWLISTED_FIXTURE_PATHS.some(pattern => pattern.test(filePath));
}

/**
 * Enumerate every rule match that survives the placeholder and validate checks,
 * in rule order, with no line/column mapping and NO same-line dedupe. `scanText`
 * is built on this; callers that must act on every hit (render-time masking,
 * LIN-3389) use it directly because the dedupe would drop an adjacent secret.
 *
 * @param {string} text
 * @returns {Array<{ruleId: string, ruleName: string, confidence: string, index: number, length: number, match: string, captured: string}>}
 */
export function findSecretMatches(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = [];
  for (const rule of SECRET_RULES) {
    // Reset global regex state
    rule.regex.lastIndex = 0;
    let match;
    while ((match = rule.regex.exec(text)) !== null) {
      const fullMatch = match[0];
      const captured = match[1] || fullMatch;

      const atEnd = match.index + fullMatch.length === text.length;
      // A rule may narrow what the placeholder check sees (LIN-3818); null keeps the default.
      const subject = rule.placeholderSubject ? rule.placeholderSubject(fullMatch, captured, atEnd) : null;
      if (subject === null
        ? (isPlaceholder(fullMatch) || isPlaceholder(captured))
        : isPlaceholder(subject)) {
        continue;
      }

      if (rule.validate && !rule.validate(fullMatch, captured, atEnd, PRIVATE_KEY_FOOTER_AT_START.test(text.slice(match.index + fullMatch.length, match.index + fullMatch.length + 48)))) {
        continue;
      }

      matches.push({
        ruleId: rule.id,
        ruleName: rule.name,
        confidence: rule.confidence,
        index: match.index,
        length: fullMatch.length,
        match: fullMatch,
        captured,
      });
    }
  }
  return matches;
}

/**
 * Scan text content for secrets.
 *
 * @param {string} text
 * @param {Object} [options]
 * @param {string} [options.filePath]
 * @param {boolean} [options.isAllowlisted] - If true, fixture-allowlisted rules are suppressed
 * @returns {Array<Object>} List of findings
 */
export function scanText(text, options = {}) {
  const { filePath = 'input', isAllowlisted = false } = options;
  if (!text || typeof text !== 'string') return [];

  // If path is allowlisted, skip scanning for fixtures
  if (isAllowlisted || isAllowlistedFixturePath(filePath)) {
    return [];
  }

  const findings = [];
  const lines = text.split('\n');

  // Compute character offset to line/column map
  const lineOffsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lineOffsets.push(i + 1);
    }
  }

  function getLineAndCol(offset) {
    let low = 0;
    let high = lineOffsets.length - 1;
    let lineIdx = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (lineOffsets[mid] <= offset) {
        lineIdx = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const line = lineIdx + 1;
    const col = offset - lineOffsets[lineIdx] + 1;
    return { line, col };
  }

  for (const m of findSecretMatches(text)) {
    const { line, col } = getLineAndCol(m.index);
    findings.push({
      ruleId: m.ruleId,
      ruleName: m.ruleName,
      confidence: m.confidence,
      filePath,
      line,
      column: col,
      match: m.match,
      redacted: redactSecret(m.captured),
    });
  }

  // Sort findings by line, column
  findings.sort((a, b) => a.line - b.line || a.column - b.column);

  // Deduplicate overlapping findings on the same line
  const deduped = [];
  for (const f of findings) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.line === f.line && Math.abs(prev.column - f.column) < 30) {
      if (prev.ruleId === 'bearer-auth-token' || prev.ruleId === 'generic-secret-assignment') {
        deduped[deduped.length - 1] = f;
      }
      continue;
    }
    deduped.push(f);
  }

  return deduped;
}

/**
 * Scan a single file from the filesystem.
 *
 * @param {string} filePath
 * @param {Object} [options]
 * @returns {Array<Object>}
 */
export function scanFile(filePath, options = {}) {
  if (isSkippedFile(filePath)) {
    return [];
  }

  // LIN-2852: a read failure throws. Returning no findings here would let an unreadable
  // file look clean; scanDirectory records the throw against the path.
  const content = fs.readFileSync(filePath, 'utf8');
  const reportPath = options.filePath || filePath;
  return scanText(content, { ...options, filePath: reportPath });
}

/**
 * Files that are out of scope by policy (fixture paths, binary/non-source extensions).
 * They are never read, so they are not counted as scanned.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isSkippedFile(filePath) {
  if (isAllowlistedFixturePath(filePath)) return true;
  return NON_SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * Git-tracked file paths under rootDir, relative to it, or null when rootDir is not inside a Git
 * work tree (a temp tree, say). Throws when it is a work tree whose index cannot be listed: an
 * unreadable index must not look like "nothing tracked", or committed `.env` and `data/` files
 * would be skipped without a trace.
 *
 * @param {string} rootDir
 * @returns {Set<string> | null}
 */
function listTrackedFiles(rootDir) {
  const probe = spawnSync('git', ['-C', rootDir, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    if (/not a git repository/i.test(probe.stderr || '')) return null;
    throw new Error(`Failed to check for a Git work tree at ${rootDir}: ${(probe.stderr || probe.error?.message || 'unknown error').trim()}`);
  }

  const listed = spawnSync('git', ['-C', rootDir, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (listed.status !== 0) {
    throw new Error(`Failed to list Git-tracked files at ${rootDir}: ${(listed.stderr || listed.error?.message || 'unknown error').trim()}`);
  }
  return new Set(listed.stdout.split('\0').filter(Boolean).map(p => path.normalize(p)));
}

/**
 * Whether a relative path is one of the local-only names the traversal skips when Git does not
 * track it: a `.env` file, or anything under an ignored directory such as `data/`.
 *
 * @param {string} relPath
 * @param {Set<string>} ignoreDirs
 * @returns {boolean}
 */
function isLocalOnlyPath(relPath, ignoreDirs) {
  const segments = relPath.split(path.sep);
  const name = segments.pop();
  return name === '.env' || segments.some(seg => ignoreDirs.has(seg));
}

/**
 * Scan directory recursively. Fails closed (LIN-2852): a clean result means every in-scope
 * file was read. Unreadable directories and files are recorded in `errors` by path and make
 * the result not clean; `scannedFiles` counts only files that were read and scanned.
 *
 * LIN-2851: the `.env` and ignored-directory skips (`data/`, `state/`, ...) apply only to paths
 * Git does not track. In a Git work tree, a tracked file is scanned wherever it lives, and an
 * ignored directory is walked when it holds tracked files. Outside a work tree there is no
 * tracking to consult, so the name-based skips apply as before.
 *
 * @param {string} rootDir
 * @param {Object} [options]
 * @returns {{ findings: Array<Object>, scannedFiles: number, totalHits: number, errors: Array<{ type: string, path: string, message: string }>, clean: boolean }}
 */
export function scanDirectory(rootDir, options = {}) {
  const ignoreDirs = options.ignoreDirs || DEFAULT_IGNORE_DIRS;
  const findings = [];
  const errors = [];
  let scannedFiles = 0;

  let tracked = null;
  try {
    tracked = listTrackedFiles(rootDir);
  } catch (err) {
    errors.push({ type: 'git-tracking', path: '.', message: err.message });
    tracked = new Set();
  }
  // Every directory that holds a tracked file, at any depth, so an ignored directory is walked
  // only when it can contribute tracked content.
  const trackedDirs = new Set();
  for (const file of tracked || []) {
    for (let dir = path.dirname(file); dir !== '.' && !trackedDirs.has(dir); dir = path.dirname(dir)) {
      trackedDirs.add(dir);
    }
  }
  const isTracked = relPath => tracked !== null && tracked.has(relPath);

  function walk(currentDir) {
    const dirPath = path.relative(rootDir, currentDir) || '.';
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      errors.push({ type: 'directory-list', path: dirPath, message: `Failed to list directory ${dirPath}: ${err.message}` });
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);

      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name) && !trackedDirs.has(relPath)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        if (isLocalOnlyPath(relPath, ignoreDirs) && !isTracked(relPath)) continue;
        if (isSkippedFile(fullPath)) continue;
        let fileFindings;
        try {
          fileFindings = scanFile(fullPath, { filePath: relPath, ...options });
        } catch (err) {
          errors.push({ type: 'file-scan', path: relPath, message: `Failed to scan ${relPath}: ${err.message}` });
          continue;
        }
        scannedFiles++;
        findings.push(...fileFindings);
      }
    }
  }

  walk(rootDir);
  return {
    findings,
    scannedFiles,
    totalHits: findings.length,
    errors,
    clean: findings.length === 0 && errors.length === 0
  };
}
