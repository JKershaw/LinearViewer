// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/state-words.js: the one word for each state a task, step or run can be in (LIN-4552; split out of
 * lib/task-state.js by LIN-4622). A leaf: it imports nothing, so both owners read it without a cycle. lib/task-state.js
 * decides a task's state and re-exports these words (its importers keep their import); lib/step-state.js decides a
 * step's and a run's (docs/architecture/runs-and-steps.md) and words them from here. Before the split, the run page
 * (lib/run-view.js) reading the step rule closed a cycle (task-state → run-view → step-state → task-state) and a suite
 * that loaded lib/task-state.js first read `STATE_WORDS` before it was initialised.
 */

/**
 * LIN-4552 (LIN-4159): the one word for each decided task state that is said the same everywhere a task's state is shown: Home's
 * rows and opened task, and the task page's pill (lib/render-task-page.js reads this table for both of its pill tables). A running
 * or failed task's words carry its stage and are built per task below; their pill words are the state's own name.
 */
export const STATE_WORDS = Object.freeze({
  'needs-you': 'needs you',
  parked: 'parked',
  failed: 'failed',
  running: 'running',
  queued: 'queued',
  done: 'done',
  backlog: 'backlog',
  // LIN-4620: a step's or run's states (docs/architecture/runs-and-steps.md, lib/step-state.js STEP_STATE_WORDS).
  working: 'working',
  stopped: 'stopped',
});

/**
 * LIN-4622 (finding-8dfdc4b3): the word for an unfinished run with no activity for the recent-activity window (the Runs
 * page's idle, `stale` on the feed). A recency flag shown in place of a state, not a state, so it is not in STATE_WORDS.
 * Served to the browser as a shared leaf (lib/vendor-assets.js SHARED_MODULES), so public/observation.js spells no word.
 */
export const IDLE_WORD = 'idle';
