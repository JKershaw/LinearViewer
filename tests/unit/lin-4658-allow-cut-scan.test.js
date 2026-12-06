// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4658 (LIN-4647 decision 4): Jira's in-progress cap cuts only for a reader that tells its own reader about the cut.
 * `provider.fetchProjects(scope, teamId, { allowCut: true })` takes the cut read; without it the cap still throws
 * `JiraInProgressCapExceededError`, so a reader that drops the cut signal fails loudly instead of showing a short list.
 *
 * The guard: every `.fetchProjects(` call outside lib/providers/ is found in the source, and one that passes `allowCut`
 * fails this test unless it is on `READERS_THAT_SHOW_THE_CUT` below, each with what it draws. So a reader not yet
 * written cannot opt in without being named here. The readers left failing loudly (finding-a57e2297) are named too,
 * and one of them is run against a Jira fake past the cap to show it still throws.
 *
 * The second census (finding-8c0e6eb3): server.js's `fetchAndPrepareProjects` always passes `allowCut`, so a new caller of
 * it, of `fetchPageProjects` or `fetchRawProjects` (called directly or taken as an injected dependency) gets the cut read
 * with no `allowCut` in its own file for the first scan to see. Each file that names one of the three is pinned, with its
 * count, to `READ_WRAPPER_USERS` below, each saying what shows the cut.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4658-allow-cut-scan.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import vm from 'node:vm';
import { JiraProvider, JiraInProgressCapExceededError } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The readers that may pass `allowCut`, by file, each with how many such calls the file holds and what shows the cut.
 * A new caller in one of these files changes the count and fails too, so each opt-in is named.
 */
const READERS_THAT_SHOW_THE_CUT = {
  'server.js': {
    calls: 2,
    shows: 'fetchAndPrepareProjects (Home, Backlog, search, swipe, swim, ship, the post-401 re-render and the page copy) '
      + 'and the roadmap page: each draws lib/components/read-notice.js. Its other reader, createTaskFactsRefresh '
      + '(lib/task-facts-holder.js), draws nothing and may take a cut read only because gateRefusalOf refuses a truncated read',
  },
  'routes/workspace-api-roadmap.js': { calls: 1, shows: 'the roadmap narrative stream, filling the roadmap page that drew the notice' },
  'routes/proxy-compute.js': { calls: 1, shows: '/api/proxy/stack: truncated, cappedTiers and failedTiers in its response' },
};

/**
 * Readers left on the throwing path past the cap (LIN-4647 decision 4; finding-a57e2297 tracks them): each drops the
 * cut signal, so none may opt in until it can show it. Matched by a phrase on the call's own line.
 */
const READERS_LEFT_FAILING_LOUDLY = [
  { file: 'server.js', line: 'getProviderForWorkspace(workspace).fetchProjects(getWorkspaceCallScope(workspace))', what: 'the workspace-issues memo (fetchWorkspaceIssues)' },
  { file: 'lib/chat-tools.js', line: 'workspaceProvider.fetchProjects(workspaceScope)', what: 'the chat get_stack tool and its title reads' },
  { file: 'routes/workspace-api.js', line: 'found.provider.fetchProjects(found.callScope)', what: 'the context route' },
];

/**
 * Every file that names `fetchAndPrepareProjects`, `fetchPageProjects` or `fetchRawProjects` outside a comment (a call, the
 * declaration, or a dependency key that carries it), with how many times, and what shows the cut. `allowCut` is passed once,
 * inside server.js's `fetchAndPrepareProjects`, so every one of these gets Jira's cut read.
 */
const READ_WRAPPER_USERS = {
  'server.js': {
    count: 15,
    shows: 'the swipe, swim, ship and search routes draw the notice from the read (fetched.truncated, cappedTiers, failedTiers); '
      + 'the fetchPageProjects, fetchRawProjects and prepareProjects wrappers pass the read through; the deps wiring '
      + '(dashboard-refresh, home-pipeline, task-facts-holder, ship-journey) hands the readers to the files below',
  },
  'routes/ship-journey.js': {
    count: 2,
    shows: 'the Ship Journey page takes the raw read (fetchRawProjects) for its issues and passes readCutOf(read) to renderShipJourneyPage, which draws the notice',
  },
  'lib/home-pipeline.js': {
    count: 2,
    shows: 'Home and Backlog, through renderPage, which draws the notice; /api/home-rows reads the same data and needs no notice (plan-c2cefa3c)',
  },
  'lib/dashboard-refresh.js': { count: 3, shows: 'the post-401 re-render: renderDashboardAfterRefresh keeps readCutOf, so the notice is drawn' },
  'lib/task-facts-holder.js': {
    count: 5,
    shows: 'refresh and refresh.page draw nothing and never show the read: gateRefusalOf refuses a truncated read, so a cut read '
      + 'is not held; the page copy reader (createPageCopyReader) holds the cut read only with its cappedTiers, and the page it serves draws the notice',
  },
};

const READ_WRAPPER_NAME = /\b(fetchAndPrepareProjects|fetchPageProjects|fetchRawProjects)\b/g;

/** `src` without its comment lines (a line that starts with `*`, `//` or `/*`), so a mention in a comment is not a use. */
function withoutCommentLines(src) {
  return src.replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
}

/** The failures of the census over `files` ({rel: source}): an unlisted user, a count that moved, or a listed file that lost every use. */
function readWrapperFailures(files, listed = READ_WRAPPER_USERS) {
  const failures = [];
  for (const [rel, src] of Object.entries(files)) {
    const count = (withoutCommentLines(src).match(READ_WRAPPER_NAME) || []).length;
    if (!listed[rel]) {
      if (count > 0) failures.push(`${rel} uses fetchAndPrepareProjects, fetchPageProjects or fetchRawProjects ${count} time(s) and is not a named reader: say what shows its cut`);
    } else if (count !== listed[rel].count) {
      failures.push(`${rel} uses them ${count} time(s), the list names ${listed[rel].count}: name each one`);
    }
  }
  for (const rel of Object.keys(listed)) {
    if (!(rel in files)) failures.push(`${rel} is listed but was not read`);
  }
  return failures;
}

function sourceFiles() {
  const out = ['server.js'];
  const walk = (dir) => {
    for (const name of readdirSync(join(ROOT, dir))) {
      const rel = `${dir}/${name}`;
      if (rel.startsWith('lib/providers')) continue;
      const stat = statSync(join(ROOT, rel));
      if (stat.isDirectory()) walk(rel);
      else if (rel.endsWith('.js')) out.push(rel);
    }
  };
  walk('lib');
  walk('routes');
  return out;
}

/** Every `.fetchProjects(` call in `src`, with its argument text (parentheses balanced) and line. */
function fetchProjectsCalls(src) {
  const calls = [];
  const re = /\.fetchProjects\(/g;
  let m;
  while ((m = re.exec(src))) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
      i++;
    }
    const lineStart = src.lastIndexOf('\n', m.index) + 1;
    const lineEnd = src.indexOf('\n', m.index);
    const line = src.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    // A comment that mentions the call is not a call.
    if (/^\s*(\*|\/\/)/.test(line)) continue;
    calls.push({ args: src.slice(m.index + m[0].length, i - 1), line, lineNo: src.slice(0, m.index).split('\n').length });
  }
  return calls;
}

/** The failures of the scan over `files` ({rel: source}): an unlisted or over-count opt-in, or a listed file that lost one. */
function scanFailures(files, listed = READERS_THAT_SHOW_THE_CUT) {
  const failures = [];
  const counts = {};
  for (const [rel, src] of Object.entries(files)) {
    for (const call of fetchProjectsCalls(src)) {
      if (!/\ballowCut\b/.test(call.args)) continue;
      counts[rel] = (counts[rel] || 0) + 1;
      if (!listed[rel]) failures.push(`${rel}:${call.lineNo} passes allowCut but is not a reader that shows the cut: ${call.line.trim()}`);
    }
    // An opt-in through a variable (`opts` built elsewhere in the file) is caught here: any `allowCut` in a file that is
    // not listed is a failure, whatever shape the call takes.
    if (!listed[rel] && /\ballowCut\b/.test(src.replace(/^\s*(\*|\/\/).*$/gm, ''))) {
      if (!failures.some((f) => f.startsWith(`${rel}:`))) failures.push(`${rel} mentions allowCut outside a comment but is not a reader that shows the cut`);
    }
  }
  for (const [rel, { calls }] of Object.entries(listed)) {
    if (!(rel in files)) continue;
    if ((counts[rel] || 0) !== calls) failures.push(`${rel} has ${counts[rel] || 0} allowCut reader(s), the list names ${calls}: name each one`);
  }
  return failures;
}

describe('the scan: only a named reader that shows the cut passes allowCut', () => {
  const files = Object.fromEntries(sourceFiles().map((rel) => [rel, readFileSync(join(ROOT, rel), 'utf8')]));

  test('the source today passes the scan', () => {
    assert.deepEqual(scanFailures(files), []);
  });

  test('the scan finds calls in every file it reads, so a reader it cannot see is not a pass', () => {
    const found = Object.entries(files).filter(([, src]) => fetchProjectsCalls(src).length > 0).map(([rel]) => rel).sort();
    for (const rel of [...Object.keys(READERS_THAT_SHOW_THE_CUT), ...READERS_LEFT_FAILING_LOUDLY.map((r) => r.file)]) {
      assert.ok(found.includes(rel), `${rel} should hold a fetchProjects call`);
    }
  });

  test('[guard] an unlisted caller passing allowCut fails the scan', () => {
    const planted = { ...files, 'lib/new-reader.js': "export const read = (p, s) => p.fetchProjects(s, null, { allowCut: true });\n" };
    const failures = scanFailures(planted);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^lib\/new-reader\.js:1 passes allowCut but is not a reader that shows the cut/);
  });

  test('[guard] an unlisted opt-in through a variable fails the scan too', () => {
    const planted = { ...files, 'lib/new-reader.js': "const opts = { allowCut: true };\nexport const read = (p, s) => p.fetchProjects(s, null, opts);\n" };
    assert.match(scanFailures(planted).join('\n'), /lib\/new-reader\.js mentions allowCut/);
  });

  test('[guard] a second opt-in in a listed file fails until it is named', () => {
    const planted = { ...files, 'routes/proxy-compute.js': `${files['routes/proxy-compute.js']}\nconst again = (p) => p.fetchProjects(null, null, { allowCut: true });\n` };
    assert.match(scanFailures(planted).join('\n'), /routes\/proxy-compute\.js has 2 allowCut reader\(s\), the list names 1/);
  });

  test('the read wrappers are used only by the named readers (second census)', () => {
    assert.deepEqual(readWrapperFailures(files), []);
  });

  test('[guard] an unlisted lib/new-reader.js calling fetchAndPrepareProjects fails the second census', () => {
    const planted = { ...files, 'lib/new-reader.js': "export const read = (ws) => fetchAndPrepareProjects(ws);\n" };
    const failures = readWrapperFailures(planted);
    assert.equal(failures.length, 1);
    assert.match(failures[0], /^lib\/new-reader\.js uses fetchAndPrepareProjects, fetchPageProjects or fetchRawProjects 1 time\(s\) and is not a named reader/);
  });

  test('[guard] a reader taking the read as an injected dependency fails too, and a mention in a comment does not', () => {
    const asDep = { ...files, 'routes/new-route.js': "export const make = ({ fetchPageProjects }) => () => 1;\n" };
    assert.match(readWrapperFailures(asDep).join('\n'), /routes\/new-route\.js uses/);
    const inComment = { ...files, 'lib/new-doc.js': "// reads like fetchRawProjects does\n/**\n * fetchPageProjects\n */\nexport const x = 1;\n" };
    assert.deepEqual(readWrapperFailures(inComment), []);
  });

  test('[guard] a listed file gaining or losing a use, or a listing deleted, turns the census red', () => {
    const more = { ...files, 'lib/dashboard-refresh.js': `${files['lib/dashboard-refresh.js']}\nconst again = fetchAndPrepareProjects;\n` };
    assert.match(readWrapperFailures(more).join('\n'), /lib\/dashboard-refresh\.js uses them 4 time\(s\), the list names 3/);
    for (const rel of Object.keys(READ_WRAPPER_USERS)) {
      const without = Object.fromEntries(Object.entries(READ_WRAPPER_USERS).filter(([k]) => k !== rel));
      assert.match(readWrapperFailures(files, without).join('\n'), new RegExp(`${rel.replace(/[.]/g, '\\.')} uses .* is not a named reader`), `deleting the ${rel} entry must fail`);
    }
  });

  test('every census entry says what shows the cut', () => {
    for (const [rel, { shows }] of Object.entries(READ_WRAPPER_USERS)) assert.ok(shows && shows.length > 20, `${rel} needs a shows`);
  });

  for (const { file, line, what } of READERS_LEFT_FAILING_LOUDLY) {
    test(`${what} does not pass allowCut, so it still throws past the cap`, () => {
      const call = fetchProjectsCalls(files[file]).find((c) => c.line.includes(line));
      assert.ok(call, `${file}: expected the call \`${line}\``);
      assert.doesNotMatch(call.args, /allowCut/);
    });
  }
});

describe('a non-page reader past the cap still throws (witness: guard)', () => {
  /** A Jira fake with `n` in-progress tasks in one project. */
  function pastCapProvider(n = 2001) {
    const project = { id: '10001', key: 'ENG', name: 'Engineering' };
    const issues = [];
    for (let i = 1; i <= n; i++) {
      issues.push({
        id: String(900000 + i), key: `ENG-${i}`,
        fields: {
          summary: `Running ${i}`, description: null,
          status: { id: '102', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
          issuetype: { id: '10', name: 'Task', hierarchyLevel: 0 },
          project, created: '2026-05-01T00:00:00.000Z', updated: new Date(Date.parse('2026-06-01T00:00:00.000Z') + i * 60_000).toISOString(),
          duedate: null, resolutiondate: null, labels: [], assignee: null, parent: null,
        },
      });
    }
    const fake = createFakeJiraClient({ projects: [project], issues });
    return new JiraProvider({ client: fake, clientFactory: () => fake, site: 'https://acme.atlassian.net' });
  }

  test('the workspace-issues memo (server.js fetchWorkspaceIssues) rejects with JiraInProgressCapExceededError', async () => {
    const SERVER_SRC = readFileSync(join(ROOT, 'server.js'), 'utf8');
    const start = SERVER_SRC.indexOf('async function fetchWorkspaceIssues(');
    assert.notEqual(start, -1);
    const src = SERVER_SRC.slice(start, SERVER_SRC.indexOf('\n}\n', start) + 2);
    const provider = pastCapProvider();
    const memo = new Map();
    const context = vm.createContext({
      isHermeticTestToken: () => false,
      testMockData: { issues: [] },
      workspaceIssuesMemo: { get: (ws) => memo.get(ws.id), set: (ws, v) => memo.set(ws.id, v) },
      getProviderForWorkspace: () => provider,
      getWorkspaceCallScope: () => ({ email: 'a@b.com', apiToken: 't', site: 'https://acme.atlassian.net' }),
    });
    const fetchWorkspaceIssues = vm.runInContext(`(${src})`, context);
    await assert.rejects(fetchWorkspaceIssues({ id: 'w1', accessToken: 'jira-token' }), (err) => err.name === JiraInProgressCapExceededError.name);
    assert.equal(memo.size, 0, 'nothing is memoised from a failed read');
  });

  test('the same fake read with allowCut, as a page takes it, returns the newest 2,000 with in-progress named', async () => {
    const read = await pastCapProvider().fetchProjects({ email: 'a@b.com', apiToken: 't', site: 'https://acme.atlassian.net' }, null, { allowCut: true });
    assert.equal(read.issues.filter((i) => i.state?.type === 'started').length, 2000);
    assert.deepEqual(read.cappedTiers, ['in-progress']);
    assert.equal(read.truncated, true);
  });
});
