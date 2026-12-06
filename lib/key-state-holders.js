// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * lib/key-state-holders.js — the registrations behind the one per-key reset (LIN-4168).
 *
 * `registerKeyStateHolders(keyState, instances)` is the only place that says which in-memory holders are kept per
 * workspace key and which caches are global. server.js builds the real instances and calls it once; the round-trip test
 * calls it with fresh instances from the same factories. Nothing else registers a holder.
 *
 * A holder added later and not registered here is caught by tests/unit/key-state-census.test.js, which scans for
 * in-memory containers and fails on any that is neither registered nor written down as a global-only exception or
 * another disposition.
 */

/** The harness marks a mock workspace with this token; the provider never sees it, so there is nothing to fetch. */
const MOCK_ACCESS_TOKEN = 'test-token';

/**
 * @typedef {Object} KeyStateInstances
 * @property {{holder: Object, refresh: Function}} taskFacts - createTaskFactsHolder's holder and createTaskFactsRefresh's refresh
 * @property {Object} workspaceIssuesMemo - createWorkspaceIssuesMemo
 * @property {Object} sessionsFeedCache - createSessionsFeedCache (the server's singleton)
 * @property {{dashboard: Object, dispatchGuard: Object}} taskDoneCaches - createTaskDoneCache instances, one per owner
 * @property {Object} workspaceTokenCache - createWorkspaceTokenCache
 * @property {Object} rejectedCredentialRegistry - createRejectedCredentialRegistry
 * @property {Object} refreshOnResolveGate - createRefreshOnResolveGate
 * @property {Function} installationTokenFor - createInstallationTokenResolver's resolver, with `forgetWorkspace` / `lookupsFor`
 * @property {Object} workspaceKpisCache - createWorkspaceKpisCache (routes/workspace-kpis.js `workspaceKpisCacheFor`, LIN-4201)
 * @property {Object} timelineFragment - lib/task-timeline.js `createTimelineFragmentReader` (LIN-4405)
 * @property {Object} questionTaskTitles - lib/question-task-titles.js `createQuestionTaskTitles` (LIN-4553)
 */

/**
 * Register every in-memory per-key holder and every global-only exception on `keyState`.
 * @param {ReturnType<import('./key-state.js').createKeyState>} keyState
 * @param {KeyStateInstances} instances
 */
export function registerKeyStateHolders(keyState, instances) {
  const { taskFacts, workspaceIssuesMemo, sessionsFeedCache, taskDoneCaches, workspaceTokenCache, rejectedCredentialRegistry, refreshOnResolveGate, installationTokenFor, workspaceKpisCache, timelineFragment, questionTaskTitles } = instances;

  // Task facts: cleared, then refilled from the new seed (LIN-4110). The refill runs after every clear and after the seam
  // has finished seeding, so it reads the new seed and never the old one. A mock workspace is never refilled: its set is
  // refused by the write gate (`mock`), so the fetch would be wasted on every mock seam call (LIN-4168 D5).
  // LIN-4648: the same holder keeps the workspace's page copies (every account, every team), their in-flight refreshes and
  // their attempt floors. The clear waits out every refresh of the workspace, drops every copy, moves the workspace's
  // generation on (a read started before the reset cannot land after it) and forgets every floor, so a seed seam never
  // serves a previous seed's pages.
  keyState.holder({
    name: 'task-facts',
    async clear({ urlKey }) {
      const pending = taskFacts.refresh.inFlightFor(urlKey);
      if (pending) await pending.catch(() => {});
      taskFacts.holder.clearWorkspace(urlKey);
      taskFacts.refresh.forget(urlKey);
    },
    async refill({ urlKey, workspace, accountId = null }) {
      if (!workspace || workspace.accessToken === MOCK_ACCESS_TOKEN) return;
      const started = taskFacts.refresh({ urlKey, workspace, accountId, urgent: true });
      if (started.promise) await started.promise;
      taskFacts.refresh.forget(urlKey);
    },
    probe: ({ urlKey }) => taskFacts.holder.countFor(urlKey),
  });

  keyState.holder({
    name: 'workspace-issues-memo',
    clear: (ctx) => workspaceIssuesMemo.clear(ctx),
    probe: (ctx) => workspaceIssuesMemo.countFor(ctx),
  });

  // The workspace KPIs page's cache (LIN-4201), keyed by urlKey with a 60 s TTL. A seed seam must not see the previous
  // seed's figures.
  keyState.holder({
    name: 'workspace-kpis-cache',
    clear: ({ urlKey }) => workspaceKpisCache.clear({ urlKey }),
    probe: ({ urlKey }) => workspaceKpisCache.countFor({ urlKey }),
  });

  // The task page's "Steps on one clock" fragment cache (LIN-4405), keyed by urlKey and task with a 30 s TTL. A seed
  // seam must not see the previous seed's sessions.
  keyState.holder({
    name: 'task-timeline-fragment',
    clear: ({ urlKey }) => timelineFragment.clear({ urlKey }),
    probe: ({ urlKey }) => timelineFragment.countFor({ urlKey }),
  });

  // A question card's task titles from the tracker (LIN-4553), keyed by urlKey and ticket, hits kept 10 min and misses 2 min. A
  // seed seam must not see the previous seed's titles.
  keyState.holder({
    name: 'question-task-titles',
    clear: ({ urlKey }) => questionTaskTitles.clear({ urlKey }),
    probe: ({ urlKey }) => questionTaskTitles.countFor({ urlKey }),
  });

  keyState.holder({
    name: 'sessions-feed',
    clear: ({ urlKey }) => sessionsFeedCache.clear(urlKey),
    probe: ({ urlKey }) => sessionsFeedCache.countFor(urlKey),
  });

  // Two instances of the touched-task done cache. Both are keyed `${urlKey}::${identifier}`, so both are per key.
  keyState.holder({
    name: 'task-done:dashboard',
    clear: ({ urlKey }) => taskDoneCaches.dashboard.clear(urlKey),
    probe: ({ urlKey }) => taskDoneCaches.dashboard.countFor(urlKey),
  });
  keyState.holder({
    name: 'task-done:dispatch-guard',
    clear: ({ urlKey }) => taskDoneCaches.dispatchGuard.clear(urlKey),
    probe: ({ urlKey }) => taskDoneCaches.dispatchGuard.countFor(urlKey),
  });

  // Keyed `${urlKey}::${owner|*}`. A session can reach it under a key the same worker used for another provider a moment
  // earlier (resolveWorkspaceAccess serves a cached token for up to 30 s), so it is per-key state, not a credential exception.
  keyState.holder({
    name: 'workspace-token',
    clear: ({ urlKey }) => workspaceTokenCache.clearUrlKey(urlKey),
    probe: ({ urlKey }) => workspaceTokenCache.countFor(urlKey),
  });

  // Refresh cooldowns keyed by `${ownerAccountId}:${urlKey}` (LIN-1980, LIN-2097). Reachable from every seam that seeds an
  // expired or rejected credential on the key.
  keyState.holder({
    name: 'rejected-credentials:scope-attempts',
    clear: ({ urlKey }) => rejectedCredentialRegistry.forgetScopesFor(urlKey),
    probe: ({ urlKey }) => rejectedCredentialRegistry.scopeAttemptsFor(urlKey),
  });
  keyState.holder({
    name: 'refresh-on-resolve:cooldown',
    clear: ({ urlKey }) => refreshOnResolveGate.forgetUrlKey(urlKey),
    probe: ({ urlKey }) => refreshOnResolveGate.countFor(urlKey),
  });

  // The repo-installation lookups, keyed `${workspaceId}|${repo}` with a 5 min TTL (a null answer 60 s). The workspace id is the
  // per-key identity, and a connection-backed spec that changes installations inside the TTL would otherwise read the previous
  // answer: the LIN-4110 class, reachable from a seam. Cleared by workspace id, so an id-less ctx clears nothing.
  keyState.holder({
    name: 'installation-lookups',
    clear: ({ workspace }) => { if (workspace?.id) installationTokenFor.forgetWorkspace(workspace.id); },
    probe: ({ workspace }) => (workspace?.id ? installationTokenFor.lookupsFor(workspace.id) : 0),
  });

  // Caches that can only be cleared globally. Each is keyed by something other than a workspace key, so a per-key reset
  // cannot reach it sensibly, and each says what clears it.
  const global = (name, why, clearedBy) => keyState.globalOnly({ name, why, clearedBy });
  // Known gap, carried from the plan: the seams do not reset the comment dedupe. Its generation tracker is per workspace key,
  // but the dedupe entries it tags are hashed, so the only clear is the global one below.
  global('comment-dedupe', 'Keyed by a hash of the comment body and the workspace generation tag. Entries are hashed, so they cannot be tied to one workspace (lib/proxy-dedupe.js, both the entries and the generation tracker).', '/test/clear-comment-dedupe');
  global('proxy-credential-trail', 'Feeds one diagnostic log line (`[credential-rejected]`) and changes no behaviour. Bounded by RESOLUTION_TRAIL_LIMIT (lib/proxy-credential-trail.js).', 'LRU bound');
  global('connection-credential-caches', 'Installation tokens and mint failures (keyed by installation id) and the repo-lookup single-flight (`pendingByKey`, in-flight work) in lib/connection-credential.js. The per-key repo lookups are the registered `installation-lookups` holder.', 'TTL');
  global('observation-materializer-inflight', 'Single-flight rebuild registry keyed per workspace. It is in-flight work, and clearing it would abandon a running rebuild (lib/observation-sessions-materializer.js).', 'settles on its own');
  global('pr-status-chat-cache', 'Keyed by (repo, number, sha), 60 s TTL. A chat tool catalog is built per call site and starts cold (lib/chat-tools.js).', '60 s TTL');
  global('ci-wake-sweep-backoff', 'Lineage-keyed back-off for a server sweep. The sweep is inert without a configured base URL, and no seam seeds a lineage (lib/ci-wake-sweep.js).', 'process restart');
  global('rate-limiters', 'express-rate-limit memory stores keyed by client IP, account or proven-credential hash, not workspace (routes/proxy.js and the other per-credential limiters; the signed-out doors count in the shared store, lib/rate-limit-store.js, LIN-4687), and proxyLimiter\'s capped record of proven credential hashes. Process-lifetime; the test skip disables the limiters.', 'window expiry; LRU cap; process restart');
  global('rejected-credentials:fingerprint-maps', 'Keyed by credential fingerprint, not workspace: entries, rejection counts, supersessions and witnesses (lib/rejected-credentials.js). Known gap: a fingerprint shared by two keys is shared state.', 'TTL; LRU limit');
  global('runner-kit-cache', 'Static runner-kit files read from disk, keyed by file name (routes/runner-kit.js).', 'process restart');
  global('pr-status-fail-open', 'Keyed by repo and PR number, not workspace (lib/github-pr-status.js).', '/test/clear-pr-status');
  global('pr-status-seeded', 'Keyed by repo and PR number, not workspace (lib/github-pr-status.js).', '/test/clear-pr-status');
  global('pr-state-shared', 'Keyed by repo and PR number, not workspace (lib/pr-state-store.js).', '/test/clear-pr-status');
  global('kpi-cache', 'Instance-wide aggregates over every workspace (lib/kpi-page.js).', 'resetKpiCache (routes/test.js, /test/clear-kpi-rollup)');
  global('yap-buffers', 'A fake chat server keyed by channel name, not workspace (routes/test.js).', '/test/yap/clear');
  global('library-cache', 'Static content read from disk, keyed by file, not workspace (lib/library.js).', 'process restart');
  global('provider-registry', 'Process configuration: the registered provider singletons (providers/registry.js).', 'process restart');
  global('workspace-token-refresh-inflight', 'In-flight refresh work keyed `owner::urlKey::provider`. It is not state, and clearing it would abandon a running refresh (lib/workspace-token-refresh.js).', 'settles on its own');
  global('connection-refresh-inflight', 'In-flight refresh keyed by connection id (lib/connection-credential.js). It is not state.', 'settles on its own');
  global('task-share-cache', 'Keyed by share token, 5 s TTL, one entry per public share page (routes/task-share.js). /test/clear-task-shares removes the links.', '5 s TTL; /test/clear-task-shares');
  global('process-lifetime-memos', 'Process-lifetime dedupe, timers and identity-keyed WeakMaps. None is keyed by workspace (unpriced-models, pipeline-loops, scheduler, connection-binding, run-controls).', 'process restart');
}
