// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests for lib/render-task-edit.js (LIN-1565).
 *
 * Run with: node --test tests/unit/render-task-edit.test.js
 *
 * Pins the contract the dedicated task-edit page owns:
 *   - the four v1 fields, under the `name`s the unchanged PATCH route reads
 *   - the state control's TWO branches: a real <select> when the provider
 *     supplied states, the free-text input when it could not
 *   - the option `value` rule (UUID state id → the UUID, otherwise the name),
 *     which is what keeps the wire value identical to the form this replaces
 *     while short-circuiting Linear's ambiguous-symbolic-state 422
 *   - escaping of the user-controlled issue title in BOTH raw sinks
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { renderTaskEditPage } from '../../lib/render-task-edit.js';
// Side-effect import: the shared shell's nav resolves a provider for the
// workspace switcher, so the Linear provider must be registered in this context.
import '../../lib/providers/linear/index.js';
// LIN-1886/LIN-2018: the Jira preselect case is driven off the REAL provider
// — its own states() vocabulary (now the project's real per-project statuses,
// LIN-2018) and its own canonical state mapping — so the render assertion
// cannot pass against a hand-written state shape the provider never actually
// emits.
import { JiraProvider, jiraStatusToCanonical } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';
// LIN-2052: GitHub has no priority to save, so its edit form hides the control the
// same way Jira's does. Driven off the REAL provider's ui, as the Jira case is.
import { GitHubProvider } from '../../lib/providers/github/index.js';

const ISSUE = {
  id: '11111111-2222-3333-4444-555555555555',
  identifier: 'LIN-42',
  title: 'Fix the thing',
  description: 'Some body text',
  state: { name: 'In Progress', type: 'started' },
  priority: 2,
};

const LINEAR_STATES = [
  { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 'ffffffff-0000-1111-2222-333333333333', name: 'In Progress', type: 'started', position: 2 },
];

// Local/GitHub-shaped states: ids are short slugs, not UUIDs.
const LOCAL_STATES = [
  { id: 'unstarted', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 'started', name: 'In Progress', type: 'started', position: 2 },
  { id: 'completed', name: 'Done', type: 'completed', position: 3 },
];

function render(overrides = {}, options = {}) {
  return renderTaskEditPage({ issue: ISSUE, states: [], urlKey: 'acme', ...overrides }, options);
}

/** The document `<head>` only — a whole-document assertion would pass for the wrong reason. */
function head(html) {
  return html.slice(0, html.indexOf('</head>'));
}

describe('renderTaskEditPage — the four v1 fields', () => {
  test('renders title, description, state and priority under the PATCH route names', () => {
    const html = render();
    for (const name of ['title', 'description', 'stateId', 'priority']) {
      assert.ok(html.includes(`name="${name}"`), `expected a control named ${name}`);
    }
  });

  test('prefills the form from the issue', () => {
    const html = render();
    assert.ok(html.includes('value="Fix the thing"'));
    assert.ok(html.includes('>Some body text</textarea>'));
    assert.ok(html.includes('<option value="2" selected>High</option>'));
  });

  test('description carries a Write/Preview toggle and an initially-hidden preview pane (LIN-1575)', () => {
    const html = render();
    assert.ok(html.includes('data-testid="task-edit-tab-write"'));
    assert.ok(html.includes('data-testid="task-edit-tab-preview"'));
    // Write is the tab active on arrival — the textarea, not the preview, is
    // what the server renders visible.
    const writeTab = html.match(/<button[^>]*data-testid="task-edit-tab-write"[^>]*>/)[0];
    assert.ok(/aria-selected="true"/.test(writeTab));
    // The preview pane ships `hidden` — the plain textarea is always what's
    // live at first paint, never a fresh-page flash of an empty preview.
    assert.ok(/<div class="task-edit-preview" id="task-edit-description-preview" data-task-edit-preview data-testid="task-edit-preview" hidden><\/div>/.test(html));
  });

  // LIN-1575 review, finding 2. `aria-selected` is only honoured on roles like
  // tab/option/row/treeitem; on a bare <button> the UA drops it, so the first
  // cut announced "Write, button / Preview, button" with no active state and no
  // relationship to the pane each one reveals. Pinning all three attributes
  // together is the point — re-adding `aria-selected` alone would silently
  // reproduce the bug.
  test('the Write/Preview toggle is a real ARIA tablist, not aria-selected on bare buttons (LIN-1575)', () => {
    const html = render();

    const tablist = html.match(/<div[^>]*data-testid="task-edit-desc-tabs"[^>]*>/)[0];
    assert.ok(/role="tablist"/.test(tablist), 'the tab container needs role="tablist"');
    assert.ok(/aria-label="[^"]+"/.test(tablist), 'the tablist needs an accessible name');

    for (const [tab, controls, selected] of [
      ['write', 'task-edit-description', 'true'],
      ['preview', 'task-edit-description-preview', 'false'],
    ]) {
      const btn = html.match(new RegExp(`<button[^>]*data-testid="task-edit-tab-${tab}"[^>]*>`))[0];
      assert.ok(/role="tab"/.test(btn), `the ${tab} tab needs role="tab"`);
      assert.ok(new RegExp(`aria-selected="${selected}"`).test(btn), `${tab} aria-selected should be ${selected}`);
      assert.ok(
        new RegExp(`aria-controls="${controls}"`).test(btn),
        `the ${tab} tab must point at the element it reveals`
      );
      // An aria-controls target that doesn't exist is worse than none at all.
      assert.ok(html.includes(`id="${controls}"`), `nothing on the page has id="${controls}"`);
    }
  });

  // LIN-1575 review, finding 1. `.comment-body` is the COMMENT stylesheet
  // (p/code/a only), so borrowing it left the preview without list, fenced-code
  // or blockquote treatment — worse than the dashboard renders the very same
  // description. The rules now live on `.task-edit-preview` (public/task-edit.css);
  // this pins the class contract those rules hang off, and that the comment
  // stylesheet is not silently reintroduced.
  test('the preview pane owns its Markdown typography and does not borrow .comment-body (LIN-1575)', () => {
    const html = render();
    const pane = html.match(/<div[^>]*data-testid="task-edit-preview"[^>]*>/)[0];
    assert.ok(/class="task-edit-preview"/.test(pane));
    assert.ok(!/comment-body/.test(pane), '.comment-body styles p/code/a only — see public/task-edit.css');
  });

  test('renders NO field beyond the v1 four (the PATCH route reads no others)', () => {
    const html = render();
    for (const name of ['assigneeId', 'labelIds', 'estimate', 'cycleId', 'projectId', 'teamId']) {
      assert.ok(!html.includes(`name="${name}"`), `${name} is out of scope for this page`);
    }
  });

  test('the form carries the FETCHED record id, not the URL param', () => {
    // The page is reachable by identifier too; the PATCH must always get the
    // canonical id.
    const html = render({ issueId: 'LIN-42' });
    assert.ok(html.includes(`data-issue-id="${ISSUE.id}"`));
  });

  test('Save renders DISABLED so the form cannot natively submit before JS arms it', () => {
    // Saving is entirely JS-driven (there is no server-side form POST), so a
    // native submit in the window before the end-of-body script runs would GET
    // `…/edit?title=…&stateId=…` and silently discard the edit. public/task-edit.js
    // enables the button as the last thing it does, so enabled ⇔ handler attached.
    const html = render();
    assert.ok(/<button type="submit"[^>]*data-testid="task-edit-submit"[^>]*disabled>/.test(html),
      'submit button ships disabled');
  });

  test('the title field is focused on arrival, and it is the ONLY autofocus', () => {
    // The ticket's own metric is "interactions before you can type": without
    // this the page arrives with focus on <body>, which is no better than the
    // inline form it replaced (that one focused its first control from JS).
    // Server-rendered, so it holds during the pre-arm window above too.
    const html = render();
    assert.ok(/<input[^>]*data-testid="task-edit-title"[^>]*>/.test(html));
    const titleInput = html.match(/<input[^>]*data-testid="task-edit-title"[^>]*>/)[0];
    assert.ok(/\sautofocus[\s>]/.test(titleInput), 'the title input carries autofocus');
    // A second autofocus would make which field wins browser-dependent.
    assert.strictEqual((html.match(/\sautofocus[\s>]/g) || []).length, 1);
  });

  test('links back to the dashboard from both the way back and Cancel (LIN-4563: the way back is the frame\'s)', () => {
    const html = render();
    assert.ok(html.includes('<a class="frame-back" href="/workspace/acme/" data-testid="frame-back">← Home</a>'));
    assert.ok(html.includes('href="/workspace/acme/" data-testid="task-edit-cancel"'));
  });

  // LIN-4563: the page's way back has one owner. Cancel takes the frame's parent href, so it follows where the person came from.
  test('Cancel lands where the frame\'s way back does: Backlog from Backlog, Home from Home or from nowhere', () => {
    for (const [from, href, back] of [
      ['backlog', '/workspace/acme/backlog', '← Backlog'],
      ['home', '/workspace/acme/', '← Home'],
      [undefined, '/workspace/acme/', '← Home'],
    ]) {
      const html = render({}, { from });
      assert.ok(html.includes(`<a class="frame-back" href="${href}" data-testid="frame-back">${back}</a>`), `way back from ${from}`);
      assert.ok(html.includes(`href="${href}" data-testid="task-edit-cancel"`), `Cancel from ${from}`);
    }
  });
});

describe('renderTaskEditPage — the state control', () => {
  test('renders a <select> when states are supplied', () => {
    const html = render({ states: LOCAL_STATES });
    assert.ok(/<select[^>]*name="stateId"[^>]*data-testid="task-edit-stateId"/.test(html));
    assert.ok(html.includes('>Done</option>'));
  });

  test('falls back to the text input when states are empty', () => {
    const html = render({ states: [] });
    assert.ok(!/<select[^>]*name="stateId"/.test(html), 'no select without states');
    // Same name AND same testid as the select branch — one contract either way.
    assert.ok(/<input[^>]*name="stateId"[^>]*data-testid="task-edit-stateId"/.test(html));
    // Prefilled with the current state NAME, exactly as the inline form was.
    assert.ok(html.includes('value="In Progress"'));
  });

  test('option value is the state id when it is a UUID (Linear)', () => {
    const html = render({ states: LINEAR_STATES });
    assert.ok(html.includes('<option value="ffffffff-0000-1111-2222-333333333333" selected>In Progress</option>'));
    assert.ok(html.includes('<option value="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee">Todo</option>'));
  });

  test('option value is the state NAME when the id is not a UUID (Local/GitHub)', () => {
    const html = render({ states: LOCAL_STATES });
    assert.ok(html.includes('<option value="In Progress" selected>In Progress</option>'));
    assert.ok(html.includes('<option value="Done">Done</option>'));
  });

  test('marks the issue\'s current state selected — and only that one', () => {
    const html = render({ states: LOCAL_STATES });
    assert.strictEqual((html.match(/<option[^>]* selected>/g) || []).length, 2,
      'exactly one selected state option, plus one selected priority option');
    assert.ok(html.includes('<option value="In Progress" selected>'));
  });

  test('orders options by board position, not by the provider\'s array order', () => {
    const shuffled = [LOCAL_STATES[2], LOCAL_STATES[0], LOCAL_STATES[1]];
    const html = render({ states: shuffled });
    const optionOrder = [...html.matchAll(/<option value="[^"]*"[^>]*>([^<]+)<\/option>/g)]
      .map(m => m[1])
      .slice(0, 3);
    assert.deepStrictEqual(optionOrder, ['Todo', 'In Progress', 'Done']);
  });

  test('a state with no id degrades to its name rather than emitting an empty value', () => {
    const html = render({ states: [{ name: 'Triage', position: 0 }] });
    assert.ok(html.includes('<option value="Triage">Triage</option>'));
  });

  // LIN-1997. The task's current state is archived, so the list does not carry
  // it. The browser selects the first option by default, and a title-only save
  // would submit that first state. The control must open on an empty leading
  // option instead, so nothing real is preselected.
  test('a current state missing from the list opens on an empty leading option, never the first real state (LIN-1997)', () => {
    const archived = { ...ISSUE, state: { id: 'archived-id', name: 'Archived', type: 'canceled' } };
    const html = render({ issue: archived, states: LOCAL_STATES });
    const select = html.match(/<select[^>]*name="stateId"[^>]*>([\s\S]*?)<\/select>/)[1];
    const options = [...select.matchAll(/<option value="([^"]*)"([^>]*)>/g)];
    assert.strictEqual(options[0][1], '', 'the leading option carries the empty value');
    assert.ok(options[0][2].includes(' selected'), 'and it is the selected one');
    assert.strictEqual(options.filter(m => m[2].includes(' selected')).length, 1, 'exactly one option is selected');
    assert.ok(!/<option value="(?!")[^"]*"[^>]* selected/.test(select), 'no real state is preselected');
  });

  test('the unlisted leading option is labelled with the current state name', () => {
    const archived = { ...ISSUE, state: { id: 'archived-id', name: 'Archived', type: 'canceled' } };
    const html = render({ issue: archived, states: LOCAL_STATES });
    assert.ok(html.includes('<option value="" selected>Archived (current)</option>'));
  });

  test('a current state that IS listed gets no empty leading option', () => {
    const html = render({ states: LOCAL_STATES });
    assert.ok(!/<option value="" selected>/.test(html), 'no placeholder when the current state is selectable');
    assert.ok(!/<select[^>]*name="stateId"[^>]*><option value="">/.test(html));
  });

  // LIN-1886 D2 / LIN-2018. Driven with a CUSTOM Jira workflow status name on
  // purpose, against a REAL per-project states() read (LIN-2018 — previously
  // the fixed synthetic todo/in-progress/done vocabulary): only a real id
  // match proves the preselect isn't a name coincidence. Without the id
  // stamp, NO option is selected, the browser defaults the <select> to its
  // first entry ('To Do'), and a user saving a title-only edit silently
  // regresses the issue's status.
  test('preselects the current option for a CUSTOM Jira status name, via the canonical state id', async () => {
    const client = createFakeJiraClient({
      projects: [{ id: '10001', key: 'ENG', name: 'Engineering' }],
      projectStatuses: {
        ENG: [{
          id: '1', name: 'Task', subtask: false,
          statuses: [
            { id: '11', name: 'To Do', statusCategory: { key: 'new' } },
            { id: '12', name: 'Ready for QA', statusCategory: { key: 'indeterminate' } },
            { id: '13', name: 'Done', statusCategory: { key: 'done' } },
          ],
        }],
      },
    });
    const provider = new JiraProvider({ clientFactory: () => client, site: 'https://acme.atlassian.net' });
    const states = await provider.states({ email: 'a@b.com', apiToken: 't', site: 'https://acme.atlassian.net' }, 'ENG');
    const jiraIssue = {
      ...ISSUE,
      state: jiraStatusToCanonical({
        fields: { status: { id: '12', name: 'Ready for QA', statusCategory: { key: 'indeterminate' } } }
      }),
    };
    // Jira's ui.priority is false, so the priority control (and its own selected
    // option) is not rendered — every selected option below is a state option.
    const html = renderTaskEditPage({ issue: jiraIssue, states, urlKey: 'acme' }, { ui: { priority: false } });

    assert.ok(html.includes('<option value="Ready for QA" selected>Ready for QA</option>'),
      'the option matching the issue\'s real custom status is preselected, via its real id');
    assert.strictEqual((html.match(/<option[^>]* selected>/g) || []).length, 1,
      'exactly one option is selected');
    assert.ok(!html.includes('<option value="To Do" selected>'),
      'the first option is NOT the one selected — that is the silent status regression');
  });

  test('a Jira states() read with no team (no id stamp available) degrades to the free-text input, never a broken <select>', () => {
    const html = render({ states: [] }); // states() with no teamId now returns [] (LIN-2018)
    assert.ok(html.includes('name="stateId"'));
    assert.ok(html.includes('<input type="text"'), 'degrades to the text input, mirroring every other capability-gated read');
  });

  // LIN-2052: GitHub's save path never writes priority (its ui.priority is false, so the
  // control is hidden rather than saved as a silent no-op). Pinned beside the Jira case.
  test('a GitHub-bound issue hides the priority control, mirroring Jira (LIN-2052)', () => {
    const html = render({ states: LOCAL_STATES }, { ui: new GitHubProvider().ui });
    assert.ok(!html.includes('name="priority"'), 'no priority <select> is rendered');
    assert.ok(!html.includes('data-testid="task-edit-priority"'), 'no priority test hook either');
    assert.ok(html.includes('name="stateId"'), 'the rest of the form still renders');
  });

  test('a provider that does not disable priority still shows the control (Linear/Local, LIN-2052)', () => {
    const html = render({ states: LOCAL_STATES }, { ui: { inlineEdit: true, priority: true } });
    assert.ok(html.includes('name="priority"'));
    assert.ok(html.includes('data-testid="task-edit-priority"'));
  });
});

describe('renderTaskEditPage — escaping the user-controlled title', () => {
  const HOSTILE = '</title><script>alert(1)</script>';
  const hostileIssue = { ...ISSUE, title: HOSTILE };

  test('escapes the title in the document HEAD specifically', () => {
    // LIN-4563: the tab names the page by its identifier ("Edit LIN-42 · <Workspace>"); a provider without one falls back
    // to "Edit task". Either way the hostile title never reaches <title>, and the line under the h1 carries it escaped.
    const html = render({ issue: hostileIssue });
    const h = head(html);
    // The head legitimately carries the shell's theme-prepaint <script>, so assert
    // on the <title> ELEMENT's own content, not on the head as a whole.
    const titleEl = h.match(/<title>([\s\S]*?)<\/title>/);
    assert.ok(titleEl, 'a <title> element is present');
    assert.ok(!titleEl[1].includes('<script>'), 'raw script tag reached the <title>');
    assert.ok(titleEl[1].startsWith('Edit LIN-42 · '));
    assert.ok(html.includes('<p class="page-header__subtitle">&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>'));
    // The injected `</title>` must not have closed the element early.
    assert.strictEqual((h.match(/<title>/g) || []).length, 1);
    assert.strictEqual((h.match(/<\/title>/g) || []).length, 1);
  });

  test('escapes the title in the page heading', () => {
    const html = render({ issue: hostileIssue });
    const body = html.slice(html.indexOf('</head>'));
    assert.ok(!body.includes('<script>alert(1)</script>'));
    assert.ok(body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  test('escapes the title in the prefilled input value (attribute break-out)', () => {
    const html = render({ issue: { ...ISSUE, title: '" onfocus="alert(1)' } });
    assert.ok(!html.includes('onfocus="alert(1)"'));
    assert.ok(html.includes('value="&quot; onfocus=&quot;alert(1)"'));
  });

  test('escapes the description in the textarea', () => {
    const html = render({ issue: { ...ISSUE, description: '</textarea><script>alert(1)</script>' } });
    assert.ok(!html.includes('</textarea><script>'));
    assert.ok(html.includes('&lt;/textarea&gt;'));
  });

  test('escapes a hostile state name in both control branches', () => {
    const hostile = { ...ISSUE, state: { name: '"><script>alert(1)</script>', type: 'started' } };
    const fallback = render({ issue: hostile, states: [] });
    assert.ok(!fallback.includes('<script>alert(1)</script>'));

    const withSelect = render({ issue: ISSUE, states: [{ id: 'x', name: '"><script>alert(1)</script>' }] });
    assert.ok(!withSelect.includes('<script>alert(1)</script>'));
  });
});

describe('renderTaskEditPage — not-found body', () => {
  test('renders a page (not a crash) when the issue is null', () => {
    const html = renderTaskEditPage({ issue: null, urlKey: 'acme', issueId: 'LIN-999' }, {});
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('data-testid="task-edit-not-found"'));
    // LIN-4759: a workspace with no name on record is named by its urlKey, never "Workspace".
    assert.ok(html.includes('<title>Task not found · acme</title>'));
    assert.ok(html.includes('<code>LIN-999</code>'));
  });

  test('renders no form and loads no page script on the not-found body', () => {
    const html = renderTaskEditPage({ issue: null, urlKey: 'acme', issueId: 'nope' }, {});
    assert.ok(!html.includes('data-testid="task-edit-form"'));
    assert.ok(!html.includes('/task-edit.js'));
  });

  test('escapes the echoed id', () => {
    const html = renderTaskEditPage({ issue: null, urlKey: 'acme', issueId: '<script>alert(1)</script>' }, {});
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;'));
  });
});

describe('renderTaskEditPage — shell wiring', () => {
  test('loads its own stylesheet and page script', () => {
    const html = render();
    assert.ok(html.includes('href="/task-edit.css"'));
    assert.ok(html.includes('src="/task-edit.js"'));
    // common.js must come first — task-edit.js depends on window.api.
    assert.ok(html.indexOf('src="/common.js"') < html.indexOf('src="/task-edit.js"'));
  });

  test('loads the vendored marked + purify pair before task-edit.js (LIN-1575, no new dependency)', () => {
    const html = render();
    assert.ok(html.includes('src="/marked.min.js"'));
    assert.ok(html.includes('src="/purify.min.js"'));
    assert.ok(html.indexOf('src="/marked.min.js"') < html.indexOf('src="/task-edit.js"'));
    assert.ok(html.indexOf('src="/purify.min.js"') < html.indexOf('src="/task-edit.js"'));
  });

  test('names the page by the identifier, with the title on the line under it (LIN-4563)', () => {
    const html = render();
    assert.ok(html.includes('<h1>Edit LIN-42</h1>'));
    assert.ok(html.includes('<p class="page-header__subtitle">Fix the thing</p>'));
    assert.equal(html.match(/<h1>/g).length, 1);
  });

  test('falls back to "Edit task" when the provider supplies no identifier', () => {
    const html = render({ issue: { ...ISSUE, identifier: undefined } });
    assert.ok(html.includes('<h1>Edit task</h1>'));
    assert.ok(html.includes('Fix the thing'));
  });
});
