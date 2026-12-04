/**
 * LIN-4666 (piece A of LIN-4646, plan-acfa162d): ticket text reaches the prompt unchanged on every provider, and every
 * stage prompt that prints the Project line prints the project description.
 *
 * The provider capability pass (applyPromptCapabilities) shapes the prompt's skeleton for a non-Linear provider: it
 * renames `Linear`, rewrites `status to "Done"`, strips ` in <tracker>`, gates write steps in `## Workflow` and
 * strips `**Subtasks:**` lines. Before this ticket it ran over the ticket's own text too. The witnesses:
 *
 *   - canary: a ticket whose every quoted field carries those shapes renders each field unchanged, for every
 *     STAGE_KINDS kind (fresh and fix round), the router and a custom prompt, under the Jira, GitHub, GitHub Projects
 *     and local `ui`; the skeleton is shaped exactly as it is for a ticket whose text carries none of them;
 *   - forged token: ticket text holding the seam's marker characters around a hex body comes back as itself with the
 *     markers stripped, never decoded to another string;
 *   - no leak: no render output, the task chat's view included, carries a marker character;
 *   - project description: each kind that prints `**Project:**` follows it with the project's description, on Linear
 *     and Jira; with no description the line is unchanged;
 *   - parent without title: the parent prints its identifier alone (with its status when known), never "null".
 *
 * Linear parity is the existing pins: tests/unit/prompt-templates.test.js (e2) and the LIN-4467 witness.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { STAGE_KINDS } from '../../lib/prompts/stage-kinds.js';
import { PROMPT_TEMPLATES, generatePrompt, generateCustomPrompt } from '../../lib/prompt-templates.js';
import * as formatters from '../../lib/prompt-formatters.js';
import { buildSelectorArgs, formatIssueContext } from '../../lib/openrouter.js';
import { buildRouterPrompt } from '../../lib/stage-router.js';
import { buildTaskChatMessages } from '../../lib/prompts/task-chat-template.js';
import { buildAutopilotKickoff } from '../../lib/prompts/autopilot-kickoff.js';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { GitHubProvider } from '../../lib/providers/github/index.js';
import { GitHubProjectsProvider } from '../../lib/providers/github-projects/index.js';
import { LocalProvider } from '../../lib/providers/local/index.js';
import { LinearProvider } from '../../lib/providers/linear/index.js';

const { formatParent, applyPromptCapabilities, resolvePromptUi } = formatters;

// The seam's two marker characters (private use; lib/prompt-formatters.js ticketText).
const OPEN = '';
const CLOSE = '';
const hex = (s) => Buffer.from(s, 'utf8').toString('hex');

const PROVIDERS = {
  Linear: new LinearProvider().ui,
  Jira: new JiraProvider().ui,
  GitHub: new GitHubProvider().ui,
  'GitHub Projects': new GitHubProjectsProvider().ui,
  Local: new LocalProvider().ui
};
const NON_LINEAR = Object.keys(PROVIDERS).filter(p => p !== 'Linear');

// Every field of the ticket a prompt quotes. Each value is four lines, each line tagged with its field, so a line the
// pass rewrote or dropped is named by its tag.
const FIELDS = [
  'title', 'description', 'label', 'state', 'assignee',
  'parentTitle', 'parentState', 'siblingTitle', 'siblingState', 'childTitle', 'childState',
  'commentBody', 'commentUser', 'projectName', 'projectDescription', 'attachmentTitle', 'blockerTitle'
];
const tag = (field, n) => `[[${field}:${n}]]`;

// The shapes the capability pass rewrites: the tracker name, the status wording, the " in <tracker>" suffix, a
// `**Subtasks:**` line, a `## Workflow` heading and a numbered write step.
const CANARY_LINES = (f) => [
  `${tag(f, 1)} Linear says status to "Done" in GitHub Issues in GitHub Projects in Jira`,
  `**Subtasks:** x ${tag(f, 2)}`,
  `## Workflow ${tag(f, 3)}`,
  `1. **Start**: Set it status to "In Progress" in Linear ${tag(f, 4)}`
];
const NEUTRAL_LINES = (f) => [1, 2, 3, 4].map(n => `${tag(f, n)} plain words ${n}`);

const at = (day) => `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`;

function ticket(linesOf) {
  const t = (f) => linesOf(f).join('\n');
  const issue = {
    id: 'ENG-900',
    identifier: 'ENG-900',
    title: t('title'),
    description: t('description'),
    url: 'https://example.test/browse/ENG-900',
    state: { name: t('state'), type: 'started' },
    labels: [t('label')],
    priority: 2,
    assignee: { name: t('assignee') },
    createdAt: at(1),
    blockedBy: [{ identifier: 'ENG-950', title: t('blockerTitle'), state: { name: 'To Do', type: 'unstarted' } }]
  };
  const child = { id: 'c-1', identifier: 'ENG-901', title: t('childTitle'), state: { name: t('childState'), type: 'unstarted' } };
  const base = {
    parent: { identifier: 'ENG-899', title: t('parentTitle'), state: { name: t('parentState'), type: 'started' } },
    siblings: [{ identifier: 'ENG-902', title: t('siblingTitle'), state: { name: t('siblingState'), type: 'unstarted' } }],
    children: [child],
    project: { name: t('projectName'), description: t('projectDescription') },
    comments: [{ id: 'k1', body: t('commentBody'), user: t('commentUser'), createdAt: at(2) }],
    attachments: [{ id: 'att:1', title: t('attachmentTitle'), kind: 'file', contentType: 'text/markdown' }],
    landingChanges: [{ id: 'change-1', ref: 'https://github.com/o/r/pull/1', head: 'abc' }]
  };
  return {
    issue,
    modes: {
      fresh: { ...base, reviewRound: { fixRound: false } },
      fix: { ...base, reviewRound: { fixRound: true } }
    },
    router: { ...base, focusedChild: { issue: child } }
  };
}

const CANARY = ticket(CANARY_LINES);
const NEUTRAL = ticket(NEUTRAL_LINES);

const CUSTOM = {
  name: 'Custom canary',
  template: [
    '# Custom for {{identifier}}', '', '## Workflow', '', '1. **Start**: Set {{identifier}} status to "In Progress" in Linear',
    '2. Read it in Linear', '', '## Ticket', '', '{{title}}', '{{description}}', '{{status}}', '{{labels}}', '{{project}}',
    '**Subtasks:**', '{{children}}', '{{comments}}'
  ].join('\n')
};

/** Every public render of one ticket under one provider ui: each kind (fresh, fix round), the router, a custom prompt. */
function renders(t, ui) {
  const out = {};
  for (const kind of Object.keys(STAGE_KINDS)) {
    for (const [mode, context] of Object.entries(t.modes)) {
      out[`${kind}:${mode}`] = generatePrompt(kind, t.issue, context, {}, ui).prompt;
    }
  }
  out.router = buildRouterPrompt(buildSelectorArgs(t.issue, t.router, {}, ui));
  out.custom = generateCustomPrompt(CUSTOM, t.issue, t.modes.fresh, {}, ui).prompt;
  return out;
}

/** The render with each field line put back to a placeholder, so the canary and neutral tickets compare as skeletons. */
function skeleton(text, linesOf) {
  let s = text;
  for (const f of FIELDS) linesOf(f).forEach((line, i) => { s = s.split(line).join(`<<${f}:${i + 1}>>`); });
  return s;
}

const count = (text, s) => text.split(s).length - 1;

/**
 * Each field line that does not come back whole: a copy is changed (its tag is there, the line is not), or a copy is
 * dropped (the neutral ticket's render, which no pass touches, quotes that line more often).
 */
function changedLines(text, neutral) {
  const bad = [];
  for (const f of FIELDS) {
    CANARY_LINES(f).forEach((line, i) => {
      const tags = count(text, tag(f, i + 1));
      const whole = count(text, line);
      const quoted = count(neutral, tag(f, i + 1));
      if (tags !== whole) bad.push(`${f}:${i + 1} changed (${whole} of ${tags} whole)`);
      else if (whole !== quoted) bad.push(`${f}:${i + 1} dropped (${whole} of ${quoted} kept)`);
    });
  }
  return bad;
}

describe('LIN-4666 canary: ticket text is quoted unchanged on every provider', () => {
  test('STAGE_KINDS is every template the witness renders', () => {
    assert.deepEqual(Object.keys(STAGE_KINDS).sort(), Object.keys(PROMPT_TEMPLATES).sort());
  });

  for (const provider of Object.keys(PROVIDERS)) {
    test(`${provider}: every kind (fresh and fix round), the router and a custom prompt quote each field unchanged`, () => {
      const canary = renders(CANARY, PROVIDERS[provider]);
      const neutral = renders(NEUTRAL, PROVIDERS[provider]);
      const failures = [];
      for (const [name, text] of Object.entries(canary)) {
        const bad = changedLines(text, neutral[name]);
        if (bad.length) failures.push(`${name}: ${bad.join(', ')}`);
        else if (skeleton(text, CANARY_LINES) !== skeleton(neutral[name], NEUTRAL_LINES)) {
          failures.push(`${name}: the skeleton around the ticket text is shaped differently`);
        }
      }
      assert.deepEqual(failures, [], `${provider}: ticket text the capability pass changed`);
    });
  }

  test('the skeleton is still shaped for a non-Linear provider: renamed, write steps gated, subtask sections stripped', () => {
    for (const provider of NON_LINEAR) {
      const ui = PROVIDERS[provider];
      for (const [name, text] of Object.entries(renders(NEUTRAL, ui))) {
        assert.ok(!/\bLinear\b/.test(text), `${provider} ${name}: the tracker is renamed`);
        if (!ui.subtasks) assert.ok(!/^\*\*(Subtasks|Existing Subtasks):\*\*$/m.test(text), `${provider} ${name}: subtask sections stripped`);
        if (!ui.write) assert.ok(!/^\d+\. \*\*Start\*\*/m.test(text), `${provider} ${name}: write steps gated`);
      }
    }
  });

  test('the net covers every field: each field is quoted by at least one render', () => {
    const all = Object.values(PROVIDERS).flatMap(ui => Object.values(renders(CANARY, ui))).join('\n');
    const missing = FIELDS.filter(f => !all.includes(tag(f, 1)));
    assert.deepEqual(missing, [], 'fields no render quotes');
  });
});

describe('LIN-4666 forged token: ticket text cannot forge a token', () => {
  const forged = `before ${OPEN}${hex('evil Linear text')}${CLOSE} after ${OPEN} lone ${CLOSE} end`;
  const expected = `before ${hex('evil Linear text')} after  lone  end`;

  test('ticketText round-trips through the capability pass to the text with its markers stripped', () => {
    assert.equal(typeof formatters.ticketText, 'function', 'lib/prompt-formatters.js exports ticketText');
    const token = formatters.ticketText(forged);
    assert.ok(!token.includes('\n'), 'a token is one line');
    for (const ui of Object.values(PROVIDERS)) {
      const caps = formatters.resolvePromptUi({}, ui);
      assert.equal(formatters.applyPromptCapabilities(`x ${token} y`, caps), `x ${expected} y`);
    }
  });

  test('a forged title renders as itself, markers stripped, never decoded', () => {
    for (const [provider, ui] of Object.entries(PROVIDERS)) {
      const issue = { ...NEUTRAL.issue, title: forged };
      const out = generatePrompt('plan', issue, NEUTRAL.modes.fresh, {}, ui).prompt;
      assert.ok(out.includes(expected), `${provider}: the forged text comes back as itself`);
      assert.ok(!out.includes('evil Linear text') && !out.includes('evil Jira text'), `${provider}: never decoded`);
    }
  });
});

describe('LIN-4666 no leak: no render output carries a marker character', () => {
  const lone = `a ${OPEN} b ${CLOSE} c`;
  const withMarkers = ticket((f) => [...CANARY_LINES(f), lone]);

  test('every kind, the router, a custom prompt and the task chat prompt, under every provider', () => {
    const leaks = [];
    for (const [provider, ui] of Object.entries(PROVIDERS)) {
      const outs = {
        ...renders(withMarkers, ui),
        'task-chat prompt': buildTaskChatMessages(withMarkers.issue, withMarkers.router, 'q', [], ui.displayName)[0].content
      };
      for (const [name, text] of Object.entries(outs)) {
        if (text.includes(OPEN) || text.includes(CLOSE)) leaks.push(`${provider} ${name}`);
      }
    }
    assert.deepEqual(leaks, [], 'renders carrying a marker');
  });
});

describe('LIN-4666 the autopilot kickoff prints its title through the seam (LIN-4680 close-out)', () => {
  const kickoff = (title) => buildAutopilotKickoff({ baseUrl: 'https://host', issue: { identifier: 'LIN-9', title }, standalone: true });

  test('a title holding Linear-shaped text and forged markers renders as itself, markers stripped, never decoded', () => {
    const forged = `status to "Done" in Linear ${OPEN}${hex('evil text')}${CLOSE} ${OPEN} lone ${CLOSE}`;
    const out = kickoff(forged);
    assert.ok(out.includes(`(status to "Done" in Linear ${hex('evil text')}  lone )`), 'the title comes back as itself');
    assert.ok(!out.includes('evil text'), 'a forged token is never decoded');
    assert.ok(!out.includes(OPEN) && !out.includes(CLOSE), 'no marker character leaks');
  });

  test('a plain title renders exactly as before', () => {
    assert.ok(kickoff('Plain title').includes('run on autopilot until **LIN-9** (Plain title)\nis done.'));
  });
});

describe('LIN-4666 project description: every stage prompt printing Project prints it', () => {
  const D = 'The epic goal, line one.\n\n## Its own heading\n- a list item in Linear\n**Subtasks:** 9';
  const issue = { ...NEUTRAL.issue, title: 'Plain', description: 'Plain.' };
  const ctx = (project) => ({ ...NEUTRAL.modes.fresh, project });

  for (const provider of ['Linear', 'Jira']) {
    test(`${provider}: the description block follows the Project line, printed in full`, () => {
      const ui = PROVIDERS[provider];
      const kinds = Object.keys(STAGE_KINDS).filter(k =>
        generatePrompt(k, issue, ctx({ name: 'Witness project' }), {}, ui).prompt.includes('**Project:** Witness project'));
      assert.ok(kinds.length > 10, `the kinds that print Project: ${kinds.join(', ')}`);
      const missing = kinds.filter(k => !generatePrompt(k, issue, ctx({ name: 'Witness project', description: D }), {}, ui)
        .prompt.includes(`**Project:** Witness project\n**Project Description:**\n${D}\n`));
      assert.deepEqual(missing, [], 'kinds printing Project without the description block');
    });

    test(`${provider}: no description leaves the Project line unchanged`, () => {
      const ui = PROVIDERS[provider];
      for (const k of Object.keys(STAGE_KINDS)) {
        const bare = generatePrompt(k, issue, ctx({ name: 'Witness project' }), {}, ui).prompt;
        assert.equal(generatePrompt(k, issue, ctx({ name: 'Witness project', description: '' }), {}, ui).prompt, bare, k);
        assert.equal(generatePrompt(k, issue, ctx({ name: 'Witness project', description: null }), {}, ui).prompt, bare, k);
        assert.ok(!bare.includes('**Project Description:**'), k);
      }
    });
  }

  test('the router prints the project name only', () => {
    const out = buildRouterPrompt(buildSelectorArgs(issue, { ...NEUTRAL.router, project: { name: 'Witness project', description: D } }, {}, null));
    assert.ok(out.includes('**Project:** Witness project\n'));
    assert.ok(!out.includes('The epic goal'), 'no project description in the router');
  });
});

describe('LIN-4666 parent without title: never "null"', () => {
  // A formatter's output holds ticketText tokens until the capability pass decodes them.
  const parentLine = (parent) => applyPromptCapabilities(formatParent(parent), resolvePromptUi({}, PROVIDERS.Jira));

  test('formatParent prints the identifier alone, with its status when known', () => {
    assert.equal(parentLine({ identifier: 'ENG-1', title: null, state: { name: 'To Do' } }), 'ENG-1 (To Do)');
    assert.equal(parentLine({ identifier: 'ENG-1', title: null }), 'ENG-1');
    assert.equal(parentLine({ identifier: 'ENG-1' }), 'ENG-1');
    assert.equal(parentLine({ identifier: 'ENG-1', title: 'Real', state: { name: 'To Do' } }), 'ENG-1: "Real" (To Do)', 'a titled parent is unchanged');
  });

  test('no render prints "null" for a parent with no title', () => {
    const parent = { identifier: 'ENG-1', title: null, state: null };
    const context = { ...NEUTRAL.modes.fresh, parent };
    const routerCtx = { ...NEUTRAL.router, parent };
    const outs = {
      ...Object.fromEntries(Object.keys(STAGE_KINDS).map(k => [k, generatePrompt(k, NEUTRAL.issue, context, {}, PROVIDERS.Jira).prompt])),
      router: buildRouterPrompt(buildSelectorArgs(NEUTRAL.issue, routerCtx, {}, PROVIDERS.Jira)),
      'task-chat view': formatters.decodeTicketText(formatIssueContext(NEUTRAL.issue, routerCtx))
    };
    const bad = Object.entries(outs).filter(([, text]) => /ENG-1\b[^\n]*\bnull\b/.test(text)).map(([k]) => k);
    assert.deepEqual(bad, [], 'renders printing the parent as null');
  });
});
