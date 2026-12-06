// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4708 (LIN-4706 piece 1 of 2): notes get a page of their own, showing the check each asks for.
 *
 * Witnesses, each failing before the change and passing after:
 *  - the one notes reader (lib/open-questions.js openFindingsFor) carries `how`, `by` (a stage as written, a person by name) and
 *    the filing time, and the task's tracker state from the held set, from the bounded lookup, or nothing when unknown; it stays a
 *    fixed number of store reads whatever the count (moved here from tests/unit/lin-4552-quiet-home.test.js with the reader's
 *    new fields);
 *  - the bounded lookup (lib/question-task-titles.js) caches the state from the same call that reads the title, and its title-only
 *    read is unchanged;
 *  - the page (routes/notes-page.js) over 140 notes on 91 tasks renders every note newest first with its check and who filed it,
 *    in the same store reads as one note; a lookup that never answers leaves the states out and still renders within its wait;
 *  - two accounts each see only their own notes; a member gets no page and no make-a-task; make-a-task on someone else's note
 *    is refused and writes nothing; make-a-task on one's own note hands it on into one task, and a retry finds the same task;
 *  - the page module (public/notes-page.js) clears, declines (reason required) and makes a task, each taking the line out.
 *
 * In process, on the real records store (a MangoDB engine), the real renderer, route and browser module (over the shared fake DOM).
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-4708-notes-page.test.js
 */
import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createMangoTmpdir } from '../fixtures/mango-tmpdir.js';
import { RecordsStore, RECORDS_COLLECTION, REFS_COLLECTION, QUERY_LOG_COLLECTION } from '../../lib/records-store.js';
import { INDEX_SPECS } from '../../lib/db-indexes.js';
import { createRecordWrites } from '../../lib/records/writes.js';
import { isTerminalState } from '../../lib/providers/state-map.js';
import { openFindingsFor, statesFromIssues, titlesFromIssues } from '../../lib/open-questions.js';
import { createQuestionTaskTitles } from '../../lib/question-task-titles.js';
import { createNotesPageRoutes, NOTES_LOOKUP_ALLOWANCE } from '../../routes/notes-page.js';
import { createProjectPageRoutes } from '../../routes/project-page.js';
import { renderNote, renderNotesPage, checkOf, contextOf, noteNameOf } from '../../lib/render-notes-page.js';
import { fixedIdOf } from '../../lib/records/refs.js';
import { importWorld } from './helpers/import-world.js';

const URL_KEY = 'lin-4708-ws';
const OWNER = 'acc-owner';
const OTHER = 'acc-other';
const PEOPLE = [{ accountId: OWNER, name: 'Olive Owner' }, { accountId: OTHER, name: 'Otto Other' }];
const harness = createMangoTmpdir('lin-4708-');
let db;
let store;
let server = null;
let clock;

before(() => harness.connect());
after(() => harness.close());
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  server = null;
});

/** A store over `db` whose clock moves a second per write, so "newest first" has an order to keep. */
function storeOver(wrap = (c) => c) {
  return new RecordsStore({
    records: wrap(db.collection(RECORDS_COLLECTION)), refs: wrap(db.collection(REFS_COLLECTION)), queryLog: db.collection(QUERY_LOG_COLLECTION),
    now: () => new Date(Date.UTC(2026, 11, 1) + (clock += 1000)),
  });
}

beforeEach(async () => {
  clock = 0;
  db = harness.freshDb();
  for (const collection of [RECORDS_COLLECTION, REFS_COLLECTION]) {
    for (const spec of INDEX_SPECS.filter((x) => x.collection === collection && x.options?.unique)) {
      await db.collection(collection).createIndex(spec.keySpec, spec.options);
    }
  }
  store = storeOver();
});

const writes = () => createRecordWrites({
  recordsStore: store, isTerminalState, readTicket: null, askedText: () => '', stageKinds: ['implementation', 'review', 'close-out'],
  listPeople: async () => PEOPLE,
});

/** Task records claiming `tickets`, by ticket. */
async function tasksFor(tickets) {
  const ids = {};
  for (const ticket of tickets) ids[ticket] = (await store.ensureTask(URL_KEY, { identifier: ticket, title: ticket, closed: false }, { by: 'harbour' })).id;
  return ids;
}

/** One open finding; returns its id. */
async function addNote({ to = `person:${OWNER}`, by = 'review', says, how, inTask = null }) {
  const input = { says, to, ...(how ? { how } : {}), ...(inTask ? { in: inTask } : {}) };
  const out = await writes().add({ urlKey: URL_KEY, kind: 'finding', by, pass: null, input });
  assert.ok(!out.problems, JSON.stringify(out.problems));
  return out.record.id;
}

/** A store whose collection reads are counted. */
function counting() {
  const counts = { reads: 0 };
  const wrap = (coll) => new Proxy(coll, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      if (['find', 'findOne', 'aggregate', 'countDocuments'].includes(prop)) return (...a) => { counts.reads += 1; return v.apply(target, a); };
      return v.bind(target);
    },
  });
  return { counts, counted: storeOver(wrap) };
}

describe('the reader carries the check, who filed it, and where the task stands', () => {
  test('how, by as a stage and as a person name, and the filing time', async () => {
    // Fails before LIN-4708: openFindingsFor dropped `fields.how` and `by`, so the rows had neither.
    const t = await tasksFor(['LIN-7']);
    await addNote({ says: 'The footer used the old token.', how: 'After deploy, open Home at 390px and confirm the footer reads "Source".', inTask: t['LIN-7'] });
    await addNote({ says: 'Asked by a person.', by: `person:${OTHER}`, inTask: t['LIN-7'] });
    const rows = await openFindingsFor({ recordsStore: store, urlKey: URL_KEY, accountId: OWNER, listPeople: async () => PEOPLE });
    assert.equal(rows.length, 2);
    const [byPerson, byStage] = rows; // newest first
    assert.equal(byStage.how, 'After deploy, open Home at 390px and confirm the footer reads "Source".');
    assert.equal(byStage.by, 'review', 'a stage name reads as written');
    assert.equal(byPerson.how, null, 'a note with no how says so');
    assert.equal(byPerson.by, 'Otto Other', 'a person id reads as the person\'s name, never the raw id');
    assert.ok(!JSON.stringify(rows).includes('person:'), 'no raw person id anywhere in the rows');
    assert.ok(byStage.at < byPerson.at, 'newest first, by filing time');
  });

  test('a person the workspace cannot name reads "someone"; the how reads as says does', async () => {
    const t = await tasksFor(['LIN-7', 'LIN-8']);
    await addNote({ says: 'x', how: `Check ${t['LIN-8']} is closed, then tell person:${OTHER}.`, by: `person:${OTHER}`, inTask: t['LIN-7'] });
    const [row] = await openFindingsFor({ recordsStore: store, urlKey: URL_KEY, accountId: OWNER, listPeople: async () => [] });
    assert.equal(row.by, 'someone');
    assert.equal(row.how, 'Check LIN-8 is closed, then tell someone.', 'a quoted task id reads as its ticket, a person id as a name');
  });

  test('who filed it and when are the first version\'s, not a later revision\'s', async () => {
    const t = await tasksFor(['LIN-7']);
    const id = await addNote({ says: 'First words.', by: 'close-out', inTask: t['LIN-7'] });
    const filedAt = (await store.current(URL_KEY, id)).at;
    await store.revise(URL_KEY, id, { fields: { says: 'Revised words.' } }, { by: 'review', reason: 'sharper' });
    const [row] = await openFindingsFor({ recordsStore: store, urlKey: URL_KEY, accountId: OWNER });
    assert.equal(row.says, 'Revised words.', 'the words are the current version\'s');
    assert.equal(row.by, 'close-out', 'filed by close-out, though review revised it');
    assert.equal(row.at, filedAt);
  });

  test('the state comes from the held set first, then the lookup, and an unknown state is null', async () => {
    const t = await tasksFor(['LIN-7', 'LIN-8', 'LIN-9']);
    for (const ticket of ['LIN-7', 'LIN-8', 'LIN-9']) await addNote({ says: `On ${ticket}.`, inTask: t[ticket] });
    const issues = [{ identifier: 'LIN-7', title: 'Fix the footer', state: { name: 'In Progress', type: 'started' } }];
    const asked = [];
    const lookupFacts = async (tickets) => {
      asked.push(...tickets);
      return { 'LIN-8': { title: 'Tidy the header', state: 'Done' } };
    };
    const rows = await openFindingsFor({ recordsStore: store, urlKey: URL_KEY, accountId: OWNER, titlesOf: titlesFromIssues(issues), statesOf: statesFromIssues(issues), lookupFacts });
    const by = Object.fromEntries(rows.map((r) => [r.ticket, r]));
    assert.deepEqual([by['LIN-7'].title, by['LIN-7'].state], ['Fix the footer', 'In Progress'], 'from the held set');
    assert.deepEqual([by['LIN-8'].title, by['LIN-8'].state], ['Tidy the header', 'Done'], 'from the lookup');
    assert.deepEqual([by['LIN-9'].title, by['LIN-9'].state], [null, null], 'unknown: nothing invented');
    assert.deepEqual(asked.sort(), ['LIN-8', 'LIN-9'], 'the lookup is asked only for what the held set lacks');
  });

  test('a failing lookup costs only the states and titles', async () => {
    const t = await tasksFor(['LIN-7']);
    await addNote({ says: 'On LIN-7.', inTask: t['LIN-7'] });
    const rows = await openFindingsFor({ recordsStore: store, urlKey: URL_KEY, accountId: OWNER, lookupFacts: async () => { throw new Error('tracker down'); } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].state, null);
  });

  test('the notes are read in a fixed number of store reads: 50 findings cost what 1 does (moved from lin-4552 with the reader)', async () => {
    // Fails with a per-finding ticket lookup (ticketOfTask in a loop) or a per-finding versions read for `by`: the reads would grow.
    const t = await tasksFor(['LIN-7', 'LIN-8', 'LIN-9']);
    await addNote({ says: 'Note 0.', how: 'Check 0.', inTask: t['LIN-7'] });
    const one = counting();
    assert.equal((await openFindingsFor({ recordsStore: one.counted, urlKey: URL_KEY, accountId: OWNER })).length, 1);
    for (let i = 1; i < 50; i++) await addNote({ says: `Note ${i}.`, how: `Check ${i}.`, by: i % 2 ? 'review' : `person:${OTHER}`, inTask: t[['LIN-7', 'LIN-8', 'LIN-9'][i % 3]] });
    const fifty = counting();
    const notes = await openFindingsFor({ recordsStore: fifty.counted, urlKey: URL_KEY, accountId: OWNER, listPeople: async () => PEOPLE });
    assert.equal(notes.length, 50);
    assert.ok(notes.every((n) => /^LIN-[789]$/.test(n.ticket) && n.how && n.by), 'every note names its ticket, its check and who filed it');
    assert.equal(fifty.counts.reads, one.counts.reads, `50 findings: ${fifty.counts.reads} reads; 1 finding: ${one.counts.reads}`);
    assert.ok(one.counts.reads <= 3, `the candidates, their versions and one claims read (${one.counts.reads})`);
  });
});

describe('the bounded lookup keeps the state beside the title, from one call', () => {
  const WS = { urlKey: 'lin-4708-lookup' };

  test('an answer with a state is cached whole; the title-only read is unchanged', async () => {
    // Fails before LIN-4708: there was no factsFor, and an object answer was not a title.
    const reads = [];
    const titles = createQuestionTaskTitles({ fetchTitle: async (_w, t) => { reads.push(t); return { title: `Title ${t}`, state: 'Done' }; } });
    assert.deepEqual(await titles.factsFor(WS, ['A-1']), { 'A-1': { title: 'Title A-1', state: 'Done' } });
    assert.deepEqual(await titles.titlesFor(WS, ['A-1']), { 'A-1': 'Title A-1' }, 'the question surfaces still read a title');
    assert.deepEqual(reads, ['A-1'], 'one tracker call gave both, and the second read was cached');
  });

  test('a bare-string answer (every existing caller) still works, with no state', async () => {
    const titles = createQuestionTaskTitles({ fetchTitle: async (_w, t) => `T ${t}` });
    assert.deepEqual(await titles.titlesFor(WS, ['B-1']), { 'B-1': 'T B-1' });
    assert.deepEqual(await titles.factsFor(WS, ['B-1']), { 'B-1': { title: 'T B-1', state: null } });
  });

  test('a caller may pass a larger per-call allowance; the default stays the factory\'s', async () => {
    const reads = [];
    const titles = createQuestionTaskTitles({ fetchTitle: async (_w, t) => { reads.push(t); return { title: t, state: 'Open' }; }, maxPerCall: 2 });
    const tickets = Array.from({ length: 30 }, (_, i) => `C-${i}`);
    await titles.factsFor(WS, tickets);
    assert.equal(reads.length, 2, 'the default allowance');
    await titles.factsFor(WS, tickets, { maxPerCall: NOTES_LOOKUP_ALLOWANCE });
    assert.equal(reads.length, 2 + NOTES_LOOKUP_ALLOWANCE, 'the page\'s allowance, still a bound');
  });
});

/** The notes routes over an express app; each request names its account and whether it is the owner by headers. */
async function serve({ recordsStore = store, questionTaskTitles = null, readTaskFacts = undefined } = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  const session = (req, res, next) => {
    req.workspace = { urlKey: URL_KEY, id: 'ws-1' };
    req.session = { accountId: req.get('x-account') || OWNER, workspaces: [{ urlKey: URL_KEY, name: 'WS' }] };
    next();
  };
  app.use(createNotesPageRoutes({
    workspaceFromUrl: session, getDeployInfo: () => ({}), getOpenRouterSource: () => null, recordsStore,
    accountStore: { resolveCanonicalAccountId: async (id) => id }, listPeople: async () => PEOPLE, questionTaskTitles,
    ...(readTaskFacts ? { readTaskFacts } : {}),
    // The resolver's bits (lib/run-controls.js): `x-owner: no` is a member, `x-owner: keyless` the owner with no live key.
    featureFlagsOf: async (req) => {
      const who = req.get('x-owner');
      return { owner: who !== 'no', runControls: who !== 'no' && who !== 'keyless', runSetup: who === 'keyless' };
    },
  }));
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return `http://127.0.0.1:${server.address().port}`;
}

const getPage = (base, headers = {}) => fetch(`${base}/workspace/${URL_KEY}/notes`, { headers });
const makeTask = (base, id, headers = {}) => fetch(`${base}/workspace/${URL_KEY}/notes/${id}/make-task`, {
  method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: '{}',
});
const recordIdsIn = (html) => [...html.matchAll(/data-testid="note" data-record-id="([^"]+)"/g)].map((m) => m[1]);

describe('the page: every note, newest first, with its check, in fixed reads', () => {
  test('140 notes on 91 tasks: all rendered, newest first, how and by present, the store reads of one note', async () => {
    // Fails before LIN-4708: there was no /notes route (404), and no reader row carried how or by.
    const tickets = Array.from({ length: 91 }, (_, i) => `LIN-${1000 + i}`);
    const t = await tasksFor(tickets);
    const ids = [];
    ids.push(await addNote({ says: 'Note 0 says the footer is wrong.', how: 'Check 0: open Home and read the footer.', inTask: t[tickets[0]] }));
    const one = counting();
    let base = await serve({ recordsStore: one.counted });
    assert.equal(recordIdsIn(await (await getPage(base)).text()).length, 1);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    server = null;
    for (let i = 1; i < 140; i++) {
      ids.push(await addNote({ says: `Note ${i} says the footer is wrong.`, how: `Check ${i}: open Home and read the footer.`, by: i % 2 ? 'review' : `person:${OTHER}`, inTask: t[tickets[i % 91]] }));
    }
    await addNote({ says: 'For the project, not the owner.', to: 'project' });
    const many = counting();
    base = await serve({ recordsStore: many.counted });
    const res = await getPage(base);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.deepEqual(recordIdsIn(html), [...ids].reverse(), 'every note, newest first, no cap and no fold');
    for (let i = 0; i < 140; i++) assert.ok(html.includes(`Check ${i}: open Home and read the footer.`), `note ${i}'s check is on the page`);
    assert.equal((html.match(/filed by review,/g) || []).length, 71, 'note 0 and the 70 odd ones');
    assert.equal((html.match(/filed by Otto Other,/g) || []).length, 69);
    assert.ok(!html.includes('person:'), 'no raw person id');
    assert.ok(!html.includes('For the project'), 'a note to the project is not the owner\'s');
    assert.match(html, /data-testid="notes-count">140</, 'the count is in the heading');
    assert.equal(many.counts.reads, one.counts.reads, `140 notes: ${many.counts.reads} reads; 1 note: ${one.counts.reads}`);
  });

  test('a lookup that never answers: the page still renders within its wait, every note present, no state shown', async () => {
    const t = await tasksFor(['LIN-7', 'LIN-8']);
    await addNote({ says: 'On LIN-7.', how: 'Check LIN-7.', inTask: t['LIN-7'] });
    await addNote({ says: 'On LIN-8.', how: 'Check LIN-8.', inTask: t['LIN-8'] });
    const base = await serve({ questionTaskTitles: createQuestionTaskTitles({ fetchTitle: () => new Promise(() => {}), waitMs: 50 }) });
    const started = Date.now();
    const html = await (await getPage(base)).text();
    assert.ok(Date.now() - started < 2000, `rendered in ${Date.now() - started}ms`);
    assert.equal(recordIdsIn(html).length, 2);
    assert.ok(!html.includes('data-testid="note-state"'), 'an unknown state shows nothing');
  });

  test('the route gives the bounded lookup the page\'s larger allowance, not the 5 s readers\' default (finding-44ca9a42)', async () => {
    const tickets = Array.from({ length: NOTES_LOOKUP_ALLOWANCE + 6 }, (_, i) => `LIN-${100 + i}`);
    const t = await tasksFor(tickets);
    for (const ticket of tickets) await addNote({ says: `On ${ticket}.`, inTask: t[ticket] });
    const reads = [];
    const questionTaskTitles = createQuestionTaskTitles({ fetchTitle: async (_w, ticket) => { reads.push(ticket); return { title: `T ${ticket}`, state: 'Done' }; } });
    const base = await serve({ questionTaskTitles });
    const html = await (await getPage(base)).text();
    assert.equal(recordIdsIn(html).length, tickets.length, 'every note renders');
    assert.equal(reads.length, NOTES_LOOKUP_ALLOWANCE, 'one load starts the page\'s allowance of lookups: more than the factory default of 8, no more than the allowance');
  });

  test('a lookup that answers shows the tracker\'s state word; a held set wins and is not looked up', async () => {
    const t = await tasksFor(['LIN-7', 'LIN-8']);
    await addNote({ says: 'On LIN-7.', inTask: t['LIN-7'] });
    await addNote({ says: 'On LIN-8.', inTask: t['LIN-8'] });
    const seen = [];
    const questionTaskTitles = createQuestionTaskTitles({ fetchTitle: async (_w, ticket) => { seen.push(ticket); return { title: `Looked ${ticket}`, state: 'Done' }; } });
    const readTaskFacts = () => ({ complete: true, issues: [{ identifier: 'LIN-7', title: 'Held LIN-7', state: { name: 'In Review' } }] });
    const base = await serve({ questionTaskTitles, readTaskFacts });
    const html = await (await getPage(base)).text();
    assert.match(html, /Held LIN-7<\/span><\/a> <span class="note-state" data-testid="note-state">In Review</);
    assert.match(html, /Looked LIN-8<\/span><\/a> <span class="note-state" data-testid="note-state">Done</);
    assert.deepEqual(seen, ['LIN-8']);
  });
});

describe('a note is its addressee\'s own', () => {
  test('two accounts in one workspace each see only their own notes', async () => {
    // Fails if the page read every open finding, or read by a fixed account rather than the session's.
    const t = await tasksFor(['LIN-7']);
    const mine = await addNote({ says: 'For the owner.', inTask: t['LIN-7'] });
    const theirs = await addNote({ says: 'For the other.', to: `person:${OTHER}`, inTask: t['LIN-7'] });
    const base = await serve();
    assert.deepEqual(recordIdsIn(await (await getPage(base, { 'x-account': OWNER })).text()), [mine]);
    assert.deepEqual(recordIdsIn(await (await getPage(base, { 'x-account': OTHER })).text()), [theirs]);
  });

  test('a member (not the owner) gets no Notes page and no make-a-task, and nothing is written', async () => {
    const t = await tasksFor(['LIN-7']);
    const id = await addNote({ says: 'For the owner.', inTask: t['LIN-7'] });
    const base = await serve();
    const page = await getPage(base, { 'x-owner': 'no' });
    assert.equal(page.status, 403);
    assert.ok(!(await page.text()).includes('For the owner'), 'no note text');
    const made = await makeTask(base, id, { 'x-owner': 'no' });
    assert.equal(made.status, 403);
    assert.equal((await store.current(URL_KEY, id)).state, 'open');
    assert.equal(await store.current(URL_KEY, fixedIdOf('task', id, 'make-task')), null, 'no task was made');
  });

  // LIN-4735: Notes is a rail place for every owner, so its page answers the owner with no live key too.
  test('the owner with no live key gets the Notes page, with their note', async () => {
    const t = await tasksFor(['LIN-8']);
    const id = await addNote({ says: 'For the keyless owner.', inTask: t['LIN-8'] });
    const base = await serve();
    const page = await getPage(base, { 'x-owner': 'keyless' });
    assert.equal(page.status, 200);
    assert.deepEqual(recordIdsIn(await page.text()), [id]);
  });

  test('make-a-task on someone else\'s note is refused and writes nothing', async () => {
    const t = await tasksFor(['LIN-7']);
    const theirs = await addNote({ says: 'For the other.', to: `person:${OTHER}`, inTask: t['LIN-7'] });
    const toProject = await addNote({ says: 'For the project.', to: 'project' });
    const base = await serve();
    const before = await db.collection(RECORDS_COLLECTION).countDocuments({});
    for (const id of [theirs, toProject, 'finding-deadbeef']) {
      const res = await makeTask(base, id, { 'x-account': OWNER });
      assert.equal(res.status, 422, id);
      assert.equal((await res.json()).error, 'That is not an open note addressed to you');
    }
    assert.equal(await db.collection(RECORDS_COLLECTION).countDocuments({}), before, 'not one record written');
    assert.equal((await store.current(URL_KEY, theirs)).state, 'open');
  });

  test('make-a-task on one\'s own note hands it on into one task for the project; a retry finds the same task', async () => {
    const t = await tasksFor(['LIN-7']);
    const id = await addNote({ says: 'Footer is wrong.', how: 'Open Home and read the footer.', inTask: t['LIN-7'] });
    const base = await serve();
    const res = await makeTask(base, id);
    assert.equal(res.status, 200);
    const body = await res.json();
    const taskId = fixedIdOf('task', id, 'make-task');
    assert.deepEqual(body, { ok: true, id, taskId });
    const task = await store.current(URL_KEY, taskId);
    assert.equal(task.to, 'project');
    assert.equal(task.by, `person:${OWNER}`);
    assert.equal(task.fields['done-when'], 'Footer is wrong.');
    const ended = await store.current(URL_KEY, id);
    assert.equal(ended.state, 'handed-on');
    assert.equal(ended.ended.into, taskId);
    assert.equal(ended.ended.reason, 'made a task from Notes');
    // The page no longer lists it; a second press is refused (the note has ended) and makes no second task.
    assert.deepEqual(recordIdsIn(await (await getPage(base)).text()), []);
    assert.equal((await makeTask(base, id)).status, 422);
    assert.equal((await db.collection(RECORDS_COLLECTION).distinct('id', { kind: 'task', to: 'project' })).length, 1);
  });

  test('a refusal is answered in JSON whatever the post\'s content type (the page has no form-post path)', async () => {
    const t = await tasksFor(['LIN-7']);
    const theirs = await addNote({ says: 'For the other.', to: `person:${OTHER}`, inTask: t['LIN-7'] });
    const base = await serve();
    const res = await fetch(`${base}/workspace/${URL_KEY}/notes/${theirs}/make-task`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { error: 'That is not an open note addressed to you' });
  });

  test('the backlog\'s make-a-task, now the same body, still takes only a finding to the project', async () => {
    // Characterises the extracted body on the project route: the precondition, the refusal words, the task and the end.
    const t = await tasksFor(['LIN-7']);
    const toOwner = await addNote({ says: 'For the owner.', inTask: t['LIN-7'] });
    const toProject = await addNote({ says: 'For the project.', to: 'project' });
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => { req.workspace = { urlKey: URL_KEY }; req.session = { accountId: OWNER }; next(); });
    app.use(createProjectPageRoutes({ workspaceFromUrl: (req, res, next) => next(), getDeployInfo: () => ({}), getOpenRouterSource: () => null, recordsStore: store, accountStore: { resolveCanonicalAccountId: async (id) => id } }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (id) => fetch(`${base}/workspace/${URL_KEY}/project/records/${id}/make-task`, { method: 'POST', redirect: 'manual' });
    const refused = await post(toOwner);
    assert.equal(refused.status, 303);
    assert.match(refused.headers.get('location'), /refused=That%20is%20not%20an%20open%20finding%20on%20the%20backlog/);
    assert.equal((await store.current(URL_KEY, toOwner)).state, 'open');
    const made = await post(toProject);
    assert.equal(made.headers.get('location'), `/workspace/${URL_KEY}/project`);
    const ended = await store.current(URL_KEY, toProject);
    assert.equal(ended.state, 'handed-on');
    assert.equal(ended.ended.reason, 'made a task from the backlog');
    assert.equal(ended.ended.into, fixedIdOf('task', toProject, 'make-task'));
  });
});

describe('the markup', () => {
  const NOW = new Date('2026-12-05T12:00:00Z');
  const row = (extra = {}) => ({
    recordId: 'finding-0000aaaa', ticket: 'LIN-7', title: 'Fix the footer', state: 'Done', by: 'close-out', at: '2026-12-02T12:00:00Z',
    says: 'The footer used the old token.', how: 'After deploy, open Home at 390px and confirm the footer reads Source and nothing else.', ...extra,
  });

  test('a note shows its task, state, the check in full, the context, and who filed it how long ago', () => {
    const html = renderNote(row(), { urlKey: URL_KEY, now: NOW });
    assert.match(html, /data-testid="note-id">LIN-7</);
    assert.match(html, /data-testid="note-title">Fix the footer</);
    assert.match(html, /data-testid="note-state">Done</);
    assert.match(html, /data-testid="note-check"><p>After deploy, open Home at 390px and confirm the footer reads Source and nothing else.<\/p>/);
    assert.match(html, /data-testid="note-context">.*The footer used the old token\./);
    assert.match(html, /data-testid="note-meta">filed by close-out, 3 days ago</);
  });

  test('no how: the check is says, and there is no context; says equal to how adds nothing', () => {
    assert.equal(checkOf(row({ how: null })), 'The footer used the old token.');
    assert.equal(contextOf(row({ how: null })), '');
    assert.equal(contextOf(row({ how: 'Same words.', says: 'Same  words.' })), '');
    assert.ok(!renderNote(row({ how: null }), { urlKey: URL_KEY, now: NOW }).includes('note-context'));
  });

  test('an unknown state shows nothing; a note with no ticket reads without a link and never names a record', () => {
    assert.ok(!renderNote(row({ state: null }), { urlKey: URL_KEY, now: NOW }).includes('note-state'));
    const none = renderNote(row({ ticket: null, title: null }), { urlKey: URL_KEY, now: NOW });
    assert.ok(!none.includes('href='));
    assert.match(none, /data-testid="note-no-task">No task</);
  });

  test('every control names the note\'s task and first words; the reason field has a label and is required', () => {
    const html = renderNote(row(), { urlKey: URL_KEY, now: NOW });
    const name = 'LIN-7: After deploy, open Home at 390px and confirm…';
    assert.equal(noteNameOf(row()), name);
    assert.ok(html.includes(`aria-label="Clear the note on ${name}"`));
    assert.ok(html.includes(`aria-label="Make a task from the note on ${name}"`));
    assert.ok(html.includes(`aria-label="Decline the note on ${name}"`));
    assert.match(html, /<label class="note-decline-label" for="note-reason-finding-0000aaaa">Decline because<\/label><input [^>]*id="note-reason-finding-0000aaaa"[^>]* required /);
  });

  test('the page is framed at notes, with the count in its heading and no note when empty', () => {
    const html = renderNotesPage({ urlKey: URL_KEY, notes: [] }, { featureFlags: { owner: true, runControls: true } });
    assert.match(html, /<h1[^>]*>Notes<\/h1>/);
    assert.match(html, /data-testid="notes-count-none">Nothing is waiting for you</);
    assert.match(html, /data-testid="notes-count-some" class="hidden"/);
    assert.match(html, /<script type="module" src="\/notes-page\.js/);
    assert.match(html, /href="\/notes\.css/);
  });
});

describe('the page module: each action takes its line out', () => {
  const NOW = new Date('2026-12-05T12:00:00Z');
  const rows = [1, 2, 3].map((i) => ({ recordId: `finding-0000000${i}`, ticket: `LIN-${i}`, title: `Task ${i}`, by: 'review', at: '2026-12-04T12:00:00Z', says: `Says ${i}.`, how: `Check ${i}.` }));

  async function pageWorld() {
    const world = importWorld();
    const html = renderNotesPage({ urlKey: URL_KEY, notes: rows, now: NOW }, { featureFlags: { owner: true, runControls: true } });
    world.document.body.innerHTML = html.slice(html.indexOf('<body'), html.lastIndexOf('</body>')).replace(/^<body[^>]*>/, '').replace(/<script[\s\S]*?<\/script>/g, '');
    const mod = await world.importPage('notes-page.js');
    const lines = () => [...world.document.querySelectorAll('[data-testid="note"]')].map((el) => el.dataset.recordId);
    const note = (id) => world.document.querySelector(`[data-testid="note"][data-record-id="${id}"]`);
    const count = () => world.document.querySelector('[data-testid="notes-count"]').textContent;
    return { world, mod, lines, note, count };
  }

  function stubFetch(answer) {
    const calls = [];
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return answer(url); };
    return { calls, restore: () => { globalThis.fetch = real; } };
  }

  test('clear ends the note done, takes the line out, sets the count and moves focus to the next Clear', async () => {
    const { world, mod, lines, note, count } = await pageWorld();
    const f = stubFetch(() => ({ ok: true, json: async () => ({ ok: true }) }));
    try {
      assert.equal(await mod.clearNote(note('finding-00000001'), { urlKey: URL_KEY }), true);
      assert.deepEqual(f.calls, [{ url: `/workspace/${URL_KEY}/records/finding-00000001/end`, body: { state: 'done', reason: 'cleared from Notes' } }]);
      assert.deepEqual(lines(), ['finding-00000002', 'finding-00000003']);
      assert.equal(count(), '2');
      assert.equal(world.document.activeElement, note('finding-00000002').querySelector('[data-testid="note-clear"]'));
    } finally {
      f.restore();
      world.restore();
    }
  });

  test('decline needs a reason: empty is refused before anything is sent; with one it ends the note declined', async () => {
    const { world, mod, lines, note } = await pageWorld();
    const f = stubFetch(() => ({ ok: true, json: async () => ({ ok: true }) }));
    try {
      const line = note('finding-00000002');
      assert.equal(await mod.declineNote(line, { urlKey: URL_KEY }), false);
      assert.equal(f.calls.length, 0, 'nothing sent without a reason');
      assert.match(line.querySelector('[data-testid="note-feedback"]').textContent, /Say why/);
      line.querySelector('[data-testid="note-decline-reason"]').value = '  Already checked on staging.  ';
      assert.equal(await mod.declineNote(line, { urlKey: URL_KEY }), true);
      assert.deepEqual(f.calls, [{ url: `/workspace/${URL_KEY}/records/finding-00000002/end`, body: { state: 'declined', reason: 'Already checked on staging.' } }]);
      assert.deepEqual(lines(), ['finding-00000001', 'finding-00000003']);
    } finally {
      f.restore();
      world.restore();
    }
  });

  test('make a task posts to the notes route and takes the line out; the last line leaves the empty heading', async () => {
    const { world, mod, lines, note, count } = await pageWorld();
    const f = stubFetch(() => ({ ok: true, json: async () => ({ ok: true }) }));
    try {
      for (const id of ['finding-00000003', 'finding-00000002', 'finding-00000001']) assert.equal(await mod.makeTaskOf(note(id), { urlKey: URL_KEY }), true);
      assert.deepEqual(f.calls.map((c) => c.url), ['3', '2', '1'].map((i) => `/workspace/${URL_KEY}/notes/finding-0000000${i}/make-task`));
      assert.deepEqual(lines(), []);
      assert.equal(count(), '0');
      assert.equal(world.document.querySelector('[data-testid="notes-count-none"]').classList.contains('hidden'), false);
    } finally {
      f.restore();
      world.restore();
    }
  });

  test('a refusal keeps the line, says why on it and gives the controls back', async () => {
    const { world, mod, lines, note } = await pageWorld();
    const f = stubFetch(() => ({ ok: false, json: async () => ({ error: 'That is not an open note addressed to you' }) }));
    try {
      const line = note('finding-00000001');
      assert.equal(await mod.makeTaskOf(line, { urlKey: URL_KEY }), false);
      assert.equal(lines().length, 3);
      assert.equal(line.querySelector('[data-testid="note-feedback"]').textContent, 'That is not an open note addressed to you');
      assert.equal(line.querySelector('[data-testid="note-make-task"]').disabled, false);
    } finally {
      f.restore();
      world.restore();
    }
  });

  test('the page binds once on DOMContentLoaded: a click on Clear and a submit of Decline reach the actions', async () => {
    const { world, note, lines } = await pageWorld();
    const f = stubFetch(() => ({ ok: true, json: async () => ({ ok: true }) }));
    try {
      for (const fn of world.document.listenersOf('DOMContentLoaded')) fn();
      const page = world.document.querySelector('[data-testid="notes-page"]');
      const [onClick] = page.listenersOf('click');
      const [onSubmit] = page.listenersOf('submit');
      await onClick({ target: note('finding-00000001').querySelector('[data-testid="note-clear"]') });
      const form = note('finding-00000002').querySelector('[data-testid="note-decline-form"]');
      form.querySelector('input').value = 'Not needed.';
      let prevented = false;
      await onSubmit({ target: form, preventDefault: () => { prevented = true; } });
      assert.ok(prevented, 'the form does not navigate');
      assert.deepEqual(lines(), ['finding-00000003']);
    } finally {
      f.restore();
      world.restore();
    }
  });
});
