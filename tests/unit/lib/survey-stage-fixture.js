// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The two Survey stages and the fixture ticket they render with (LIN-4248), shared by the stage test
 * (tests/unit/lin-4248-survey-stages.test.js) and the workshop's notebook check
 * (tests/unit/workshop/lin-4248-survey-notebook.test.js), which LIN-4763 split from it.
 */
// The two Surveys, by name: the stage test tests the Survey stages themselves. LIN-4251 gave `context` the
// same `one-comment` write mode, so the value no longer picks out the Surveys. The pin test in
// lin-4253-stage-traits.test.js holds each kind's writes value, with its reason.
// LIN-4277 (why this stays a literal): deriving the set from `writes` plus `route === null` would
// make the stage test's "neither Survey has a route" assert prove itself, since the set would be
// defined by that same `route` check. And a future never-offered one-comment stage would join the set
// silently instead of being named here. The literal is the decision; the test checks it.
export const SURVEYS = ['survey-task', 'survey-place'];
export const FIXTURE_ISSUE = {
  id: 'issue-4248', identifier: 'LIN-1', title: 'A fixture ticket', description: 'Its description, as it reads now.',
  url: 'https://linear.app/example/issue/LIN-1', state: { name: 'Backlog', type: 'backlog' }, labels: [],
  createdAt: '2026-01-01T00:00:00.000Z'
};
export const FIXTURE_CONTEXT = { parent: null, siblings: [], project: { name: 'P' }, children: [], comments: [] };
