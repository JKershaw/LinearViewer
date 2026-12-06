// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4667 end to end (plan-1bdaf14a, "Witnesses", last item): a Jira task's stage prompt carries the context a
 * Linear one does, and quotes the ticket exactly.
 *
 * The REAL JiraProvider reads a subtask (ENG-3) under a story (ENG-1) under an epic (ENG-9) from the fake client;
 * `generatePrompt` renders that context under Jira's `ui`, exactly as the dispatch path does. Before LIN-4667 the
 * parent had no title or status (it printed `ENG-1: "null" (Unknown)` until LIN-4666's formatter fix, then the bare
 * `ENG-1`), the project was the native Jira project with no description, and no sibling was listed.
 *
 * The plan kind prints the siblings as `**Sibling Tasks:**`; the research kind (with bug, design and blocked) prints
 * the same list as `**Related Tasks:**`. Both are rendered, so the witness holds for each heading.
 * The ticket's own `Linear` words, in every ticket field this render quotes (the title, the parent, the sibling, the
 * project's description), survive the provider wording pass (LIN-4666's seam, on main). A stage prompt does not print
 * the ticket's description: its words reach the agent through the brief's `## As asked`.
 */
process.env.NODE_ENV = 'test';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrompt } from '../../lib/prompt-templates.js';
import { JiraProvider } from '../../lib/providers/jira/index.js';
import { createFakeJiraClient } from '../../lib/providers/jira/fake-client.js';

const SITE = 'https://acme.atlassian.net';
const SCOPE = { email: 'ada@acme.com', apiToken: 'tok-123', site: SITE };
const PROJECT = { id: '10001', key: 'ENG', name: 'Engineering' };
const TODO = { id: '11', name: 'To Do', statusCategory: { key: 'new' } };
const DOING = { id: '12', name: 'In Progress', statusCategory: { key: 'indeterminate' } };
const EPIC_TYPE = { id: '10000', name: 'Epic', hierarchyLevel: 1 };
const STORY_TYPE = { id: '10001', name: 'Story', hierarchyLevel: 0 };
const SUBTASK_TYPE = { id: '10002', name: 'Sub-task', hierarchyLevel: -1, subtask: true };

const adf = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const issue = (id, key, fields) => ({
  id, key,
  fields: {
    description: null, status: TODO, project: PROJECT, issuetype: STORY_TYPE, labels: [], parent: null,
    created: '2026-02-01T10:00:00.000Z', updated: '2026-02-02T10:00:00.000Z', ...fields,
  },
});
const nested = i => ({ id: i.id, key: i.key, fields: { summary: i.fields.summary, status: i.fields.status, issuetype: i.fields.issuetype } });

const EPIC = issue('30009', 'ENG-9', { summary: 'Checkout epic', description: adf('Everything a buyer does to pay, as Linear does it.'), issuetype: EPIC_TYPE, status: DOING });
const STORY = issue('20001', 'ENG-1', { summary: 'Pay by card like Linear', description: adf('The story plan.'), status: DOING, parent: nested(EPIC) });
// The ticket's own text names Linear: the wording pass must not turn it into "Jira".
const TASK = issue('20003', 'ENG-3', {
  summary: 'Card form like the Linear one', description: adf('Copy the Linear checkout flow, field for field.'),
  issuetype: SUBTASK_TYPE, parent: { id: STORY.id, key: STORY.key },
});
const SIBLING = issue('20004', 'ENG-4', { summary: 'Card errors, Linear style', issuetype: SUBTASK_TYPE, parent: nested(STORY) });

async function render(kind) {
  const client = createFakeJiraClient({ projects: [PROJECT], issues: [EPIC, STORY, TASK, SIBLING] });
  const provider = new JiraProvider({ clientFactory: () => client, site: SITE });
  const context = await provider.fetchIssueContext(SCOPE, 'ENG-3');
  return generatePrompt(kind, context.issue, context, {}, provider.ui).prompt;
}

describe('LIN-4667 a Jira stage prompt carries Linear\'s context and quotes the ticket exactly', () => {
  for (const [kind, heading] of [['plan', 'Sibling Tasks'], ['research', 'Related Tasks']]) {
    test(`${kind}: parent with real title and status, no "null", the ${heading} list, the epic's description, the ticket's own text`, async () => {
      const prompt = await render(kind);
      assert.match(prompt, /\*\*Parent Task:\*\* ENG-1: "Pay by card like Linear" \(In Progress\)/);
      assert.doesNotMatch(prompt, /"null"|: null\b/);
      assert.match(prompt, new RegExp(`\\*\\*${heading}:\\*\\*\\n- ENG-4: "Card errors, Linear style" \\(To Do\\)`));
      assert.match(prompt, /\*\*Project:\*\* Checkout epic\n\*\*Project Description:\*\*\nEverything a buyer does to pay, as Linear does it\./);
      assert.match(prompt, /ENG-3: Card form like the Linear one\n/, 'the title keeps its own word');
      assert.match(prompt, /in Jira/, 'the skeleton around the ticket is still worded for Jira');
    });
  }
});
