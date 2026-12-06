/**
 * lib/home-shell.js — Home's first answer, drawn without the tracker (LIN-4707).
 *
 * Home used to send nothing until one full read of the tracker had finished (lib/home-pipeline.js gatherHomePage), which
 * on a workspace of thousands of tickets left the person waiting. Home now answers in two modes of the one route
 * (server.js `GET /workspace/:urlKey/`), over the one renderer (lib/render.js renderPage):
 *
 *   - shell (a plain navigation): this module. It draws the frame and what Harbour already holds: the halt banner, Waiting
 *     on you and its count (the owner's, from the same reduction the live fragment reads, `waitingStanding`), the run
 *     options. Every part drawn from the tracker read is an empty slot (renderPage `homeShell`).
 *   - full (`?load=full`): today's page, unchanged. The browser reads it once after load and fills the slots from it
 *     (public/app.js initHomeFill), so what fills is what the full page draws, by construction.
 *
 * The contract this module keeps: it makes no tracker call. It is handed no provider and no fetch, only store reads, so a
 * tracker that is slow, down or signed out cannot hold the shell (tests/unit/lin-4707-home-shell.test.js).
 *
 * Its Waiting cards take their task titles from the held task facts when they are warm (no provider call, as the live
 * fragment does); a cold set leaves a card its identifier, and the fill brings the title (public/waiting-merge.js
 * refreshWaitingCards). No `workspace` is passed to the standing, so its bounded tracker title lookup is never asked.
 */

import { readHaltForPoll, POLL_HALT_READ_TIMEOUT_MS } from './poll-halt.js';
import { titlesFromIssues } from './open-questions.js';

/**
 * @param {Object} deps - the server's store reads
 * @param {Function} deps.renderPage - lib/render.js renderPage
 * @param {Function} deps.requestFeatureFlags - lib/run-controls.js (store reads only: the stored flags and the runner bits)
 * @param {Function} deps.waitingStanding - lib/home-row-states.js createWaitingStanding's reduction
 * @param {Function} deps.readTaskFacts - `(urlKey) => { complete, issues }`, the held task facts (no provider call)
 * @param {Object} deps.customPromptsStore
 * @param {Function} deps.readFilledRung
 * @param {Object} deps.taskModeStore
 * @param {Object} deps.accountStore
 * @param {Object|null} [deps.workspaceHaltStore]
 * @param {number} [deps.haltReadTimeoutMs]
 * @param {Function} [deps.onError] - receives a failed Waiting read
 * @param {Object} request
 * @param {Object} request.req - the Express request (`session`, `workspace`, `get`)
 * @param {Object} request.workspace
 * @param {Object} request.deployInfo
 * @param {string|null} request.openRouterSource
 * @returns {Promise<string>} the shell's HTML
 */
export async function renderHomeShell(deps, { req, workspace, deployInfo, openRouterSource }) {
  const {
    renderPage, requestFeatureFlags, waitingStanding, readTaskFacts, customPromptsStore, readFilledRung,
    taskModeStore = null, accountStore = null, workspaceHaltStore = null, haltReadTimeoutMs = POLL_HALT_READ_TIMEOUT_MS,
    onError = (error) => console.error('Home shell: Waiting on you read failed:', error?.message || error),
  } = deps;
  const urlKey = workspace.urlKey;
  const accountId = req.session?.accountId ?? null;

  // The same halt read the full page makes, started first. It never rejects (lib/poll-halt.js).
  const haltRead = readHaltForPoll(workspaceHaltStore, urlKey, haltReadTimeoutMs);
  let customPrompts = [];
  try {
    customPrompts = (await customPromptsStore.list(urlKey)).map(p => ({ id: p.id, name: p.name }));
  } catch (e) { /* non-fatal, as on the full page */ }
  const featureFlags = await requestFeatureFlags(req);

  // Waiting on you is the owner's (renderWaitingSection draws nothing for anyone else), so only the owner's shell reads it, as
  // homeRowStates reads it only with `runControls`. A failed read costs the cards and the count, never the page: the fill
  // merges the full page's cards in.
  let questions = [];
  let rulingCount = 0;
  if (featureFlags.runControls === true) {
    try {
      const held = readTaskFacts(urlKey);
      const titlesOf = held && held.complete ? titlesFromIssues(held.issues) : null;
      const standing = await waitingStanding({ urlKey, accountId, titlesOf });
      questions = standing?.questions ?? [];
      rulingCount = standing?.ruling ? standing.ruling.rows.length : 0;
    } catch (error) {
      onError(error);
    }
  }

  const filledRung = await readFilledRung({ taskModeStore, accountStore, accountId, urlKey });
  const halt = await haltRead;
  const isLocalhost = ['localhost', '127.0.0.1'].some(h => req.get?.('host')?.startsWith(h));
  // organizationName is null: the tab title falls back to the workspace's name in the session (renderFrame), and the fill
  // writes the full page's title.
  return renderPage([], [], [], null, {
    homeShell: true,
    halt,
    rulingCount,
    // An empty Map, so the count line draws its waiting part (inProgressSummaryHtml reads parts only with row states).
    rowStates: new Map(),
    homeView: { inProgressTrees: [], trees: [], recent: { nodes: [], remaining: 0 }, upNext: [], waiting: { questions } },
    filledRung,
    workspaces: req.session?.workspaces ?? [],
    workspace,
    openRouterSource,
    deployInfo,
    urlKey,
    featureFlags,
    customPrompts,
    isLocalhost,
    proxyDefault: req.session?.proxyDefault,
  });
}
