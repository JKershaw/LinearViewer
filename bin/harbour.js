#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * `npx @jkershaw/harbour` (LIN-4613): one command starts a signed-in Harbour on this machine, with no database to
 * install and no account to make. A project can also install `@jkershaw/harbour` as a dev dependency and start and
 * stop it from its tests (spawn this file, read the `Harbour running at` line, send SIGTERM).
 *
 * An in-process wrapper, not a child process: it sets the environment, then imports server.js. server.js already
 * handles SIGTERM and SIGINT (LIN-1691), so with no child there is nothing to forward, and a signal sent to this
 * process stops the server itself.
 *
 * What it sets, and why:
 *   - `NODE_ENV=development`, always, over an inherited `test` (a host project's test runner sets it, which would
 *     switch on mock AI and read files the package does not ship). It refuses to start under `NODE_ENV=production`.
 *   - `HARBOUR_SIGN_IN=local` (lib/local-sign-in.js): the visitor is signed in automatically as the one owner, the
 *     server listens on 127.0.0.1 only and answers only at localhost.
 *   - `MONGODB_URI` and `LINEAR_ACCESS_TOKEN` removed: Harbour keeps its data in files (MangoDB) under the data
 *     folder, and PAT mode would be a second automatic sign-in.
 *   - `HARBOUR_DATA_DIR`: `--data-dir`, else an inherited `HARBOUR_DATA_DIR`, else `<home>/data`. Never inside the
 *     package or the folder it was started from.
 *   - `DOTENV_CONFIG_PATH`: `<home>/.env`, the person's own settings file (an `OPENROUTER_API_KEY`, say), so a
 *     project's `.env` in the current folder is never read.
 *   - `SESSION_SECRET` and `CREDENTIAL_ENCRYPTION_KEY`: from `<home>/secrets.json` (mode 0600), made with random
 *     values on the first run and reused after, unless already set. Development mode would otherwise sign sessions
 *     and seal stored credentials under the published defaults, and the key canary (lib/credential-key-canary.js)
 *     means a key that changed between runs would lock the person out of what they stored.
 *
 * `<home>` is `HARBOUR_HOME`, else `~/.harbour`.
 *
 * Flags: `--port <n>` (default `PORT`, else 3000; `0` means any free port), `--data-dir <path>`, `--no-open`.
 * Anything else is a usage error (exit 2), so subcommands can be added later (LIN-4725).
 */
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProduction } from '../lib/deployment-mode.js';
import { LOCAL_LISTEN_HOST } from '../lib/sign-in-policy.js';

export const DEFAULT_PORT = 3000;
export const SECRETS_FILE = 'secrets.json';

const USAGE = `Usage: harbour [--port <n>] [--data-dir <path>] [--no-open]

  --port <n>         port to listen on (default 3000; 0 picks any free port)
  --data-dir <path>  where Harbour keeps its data (default ~/.harbour/data)
  --no-open          do not open the browser`;

/** A bad command line: printed with the usage, exit 2. */
export class UsageError extends Error {}

/**
 * @param {string[]} argv - the arguments after the script
 * @returns {{port: number|null, dataDir: string|null, open: boolean, help: boolean}}
 * @throws {UsageError}
 */
export function parseArgs(argv) {
  const out = { port: null, dataDir: null, open: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === '') throw new UsageError(`${flag} needs a value`);
      return v;
    };
    if (flag === '--port') {
      const v = value();
      if (!/^\d+$/.test(v) || Number(v) > 65535) throw new UsageError(`--port must be a number from 0 to 65535, got "${v}"`);
      out.port = Number(v);
    } else if (flag === '--data-dir') {
      out.dataDir = value();
    } else if (flag === '--no-open' && inline === undefined) {
      out.open = false;
    } else if ((flag === '--help' || flag === '-h') && inline === undefined) {
      out.help = true;
    } else {
      throw new UsageError(`unknown argument "${arg}"`);
    }
  }
  return out;
}

/** @param {Object} env @returns {string} */
export function harbourHome(env) {
  return env.HARBOUR_HOME ? resolve(env.HARBOUR_HOME) : join(homedir(), '.harbour');
}

/**
 * The session secret and credential key kept for this machine: read from `<home>/secrets.json`, or made and written
 * (mode 0600) on the first run. A file that cannot be read as both values is refused, never overwritten: replacing
 * the key would lock the person out of the credentials it sealed.
 * @param {string} home
 * @returns {{SESSION_SECRET: string, CREDENTIAL_ENCRYPTION_KEY: string}}
 */
export function ensureSecrets(home) {
  const file = join(home, SECRETS_FILE);
  if (existsSync(file)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      parsed = null;
    }
    if (typeof parsed?.SESSION_SECRET !== 'string' || !parsed.SESSION_SECRET || typeof parsed?.CREDENTIAL_ENCRYPTION_KEY !== 'string' || !parsed.CREDENTIAL_ENCRYPTION_KEY) {
      throw new Error(`${file} is not readable as Harbour's secrets (SESSION_SECRET and CREDENTIAL_ENCRYPTION_KEY). Fix it, or move it away to start afresh (stored credentials sealed under the old key will not open).`);
    }
    return { SESSION_SECRET: parsed.SESSION_SECRET, CREDENTIAL_ENCRYPTION_KEY: parsed.CREDENTIAL_ENCRYPTION_KEY };
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const secrets = {
    SESSION_SECRET: randomBytes(32).toString('hex'),
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  };
  writeFileSync(file, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return secrets;
}

/**
 * The environment server.js starts under (see the file header). Writes `<home>/secrets.json` on the first run.
 * @param {Object} env - the inherited environment (not changed)
 * @param {{port: number|null, dataDir: string|null}} options
 * @param {{cwd?: string}} [where]
 * @returns {Object} a new environment
 * @throws {Error} under `NODE_ENV=production`
 */
export function launchEnvironment(env, { port = null, dataDir = null } = {}, { cwd = process.cwd() } = {}) {
  // The one NODE_ENV read: an inherited mode is judged by lib/deployment-mode.js (production, an ambiguous value, or
  // a hosted deployment's marker is refused); unset or development or test is replaced by development below.
  let production;
  try {
    production = Boolean(env.NODE_ENV) && isProduction(env);
  } catch (err) {
    throw new Error(`${err.message} harbour replaces development or test with development, and refuses anything else.`);
  }
  if (production) {
    throw new Error('harbour runs Harbour on your own machine and will not start in production mode. To host Harbour for others, run server.js with the production settings (docs/architecture/configuration.md).');
  }
  const home = harbourHome(env);
  const out = { ...env };
  delete out.MONGODB_URI;
  delete out.LINEAR_ACCESS_TOKEN;
  out.NODE_ENV = 'development';
  out.HARBOUR_SIGN_IN = 'local';
  out.PORT = String(port ?? (/^\d+$/.test(env.PORT ?? '') ? Number(env.PORT) : DEFAULT_PORT));
  out.HARBOUR_DATA_DIR = dataDir ? resolve(cwd, dataDir) : env.HARBOUR_DATA_DIR ? resolve(cwd, env.HARBOUR_DATA_DIR) : join(home, 'data');
  out.DOTENV_CONFIG_PATH = join(home, '.env');
  out.DOTENV_CONFIG_QUIET = 'true';
  if (!env.SESSION_SECRET || !env.CREDENTIAL_ENCRYPTION_KEY) {
    const secrets = ensureSecrets(home);
    if (!env.SESSION_SECRET) out.SESSION_SECRET = secrets.SESSION_SECRET;
    if (!env.CREDENTIAL_ENCRYPTION_KEY) out.CREDENTIAL_ENCRYPTION_KEY = secrets.CREDENTIAL_ENCRYPTION_KEY;
  }
  return out;
}

/**
 * Whether `port` can be bound on one address: true when it binds, false for EADDRINUSE / EACCES, and (for `::1` only)
 * true for EADDRNOTAVAIL / EAFNOSUPPORT, a machine with no IPv6. Any other error propagates.
 */
function bindable(port, host) {
  return new Promise((resolvePromise, reject) => {
    const probe = createServer();
    probe.once('error', (err) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') return resolvePromise(false);
      if (host === '::1' && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) return resolvePromise(true);
      reject(err);
    });
    probe.listen(port, host, () => probe.close(() => resolvePromise(true)));
  });
}

/**
 * Resolves true when the loopback port is free to bind, false when it is taken. Port 0 is always free. Checks the
 * address the server binds and `::1` as well: the bin prints and opens `http://localhost:<port>`, and `localhost`
 * resolves to `::1` first on some machines, so a server already on `[::1]:<port>` would be the one the browser reaches.
 */
export async function portIsFree(port) {
  if (port === 0) return true;
  return (await bindable(port, LOCAL_LISTEN_HOST)) && (await bindable(port, '::1'));
}

/** Whether to open the browser: not with --no-open, not under CI, not when stdout is not a terminal. */
export function shouldOpenBrowser({ open }, env, isTTY) {
  return Boolean(open && !env.CI && isTTY);
}

function openBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => console.log(`Open ${url} in your browser.`));
    child.unref();
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
}

async function waitForHealth(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      // The address the server binds (LOCAL_LISTEN_HOST), never `localhost`, which may resolve to ::1 first.
      const res = await fetch(`http://${LOCAL_LISTEN_HOST}:${port}/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`harbour: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }

  let env;
  try {
    env = launchEnvironment(process.env, options);
  } catch (err) {
    console.error(`harbour: ${err.message}`);
    process.exit(1);
  }
  const port = Number(env.PORT);
  if (!(await portIsFree(port))) {
    console.error(`harbour: port ${port} is already in use. Start Harbour on another port, for example: npx @jkershaw/harbour --port ${port + 1}`);
    process.exit(1);
  }
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);

  process.once('harbour:listening', async ({ port: bound }) => {
    if (!process.env.OPENROUTER_API_KEY?.trim()) {
      console.log(`AI features need an OpenRouter key: set OPENROUTER_API_KEY (or put it in ${process.env.DOTENV_CONFIG_PATH}), or connect OpenRouter in Settings.`);
    }
    if (shouldOpenBrowser(options, process.env, Boolean(process.stdout.isTTY)) && await waitForHealth(bound)) {
      openBrowser(`http://localhost:${bound}`);
    }
  });

  await import('../server.js');
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`harbour: ${err?.message || err}`);
    process.exit(1);
  });
}
