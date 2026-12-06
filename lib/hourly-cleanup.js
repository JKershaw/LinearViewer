// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The hourly cleanup run (LIN-3424). Moved out of server.js's listen callback
 * so a unit test can drive one tick; server.js arms it with
 * `setInterval(run, CLEANUP_INTERVAL_MS)` and holds the timer for shutdown.
 *
 * This run is the only trigger for sweeping expired sessions and stale
 * pending-pick carriers in live ones (LIN-4662, via the session store's
 * cleanup), for the opt-in prompt-trace retention sweep (LIN-4638), and for the sweep of
 * abandoned local-only accounts (LIN-4686), and for the shared rate-limit
 * hits past their window (LIN-4687, lib/rate-limit-store.js). The blocks are
 * hand-written on purpose — not a registry — and each has its own try/catch,
 * so one store failing never skips the rest.
 */

/**
 * @param {Object} stores
 * @param {{log: Function, error: Function}} [stores.logger=console]
 * @returns {() => Promise<void>} One hourly tick.
 */
export function createHourlyCleanupRun({
  dispatchQueueStore,
  freeTierStore,
  proxyTokenStore,
  observationSessionsStore,
  harbourFeedbackTokenStore,
  observerStateStore,
  observerShadowLogStore,
  sessionStore,
  consumerHeartbeatStore,
  recordsStore = null,
  sweepAbandonedLocalAccounts = null,
  sweepTraceRetention = null,
  sweepRateLimitHits = null,
  logger = console
}) {
  return async () => {
    try {
      const removedCount = await dispatchQueueStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Dispatch queue cleanup: removed ${removedCount} expired items`)
      }
    } catch (err) {
      logger.error('Dispatch queue cleanup error:', err)
    }
    try {
      // LIN-4493: the records query log has no TTL index (lib/db-indexes.js); its expiry is swept here.
      if (recordsStore) {
        const removedCount = await recordsStore.cleanupQueryLog()
        if (removedCount > 0) {
          logger.log(`Records query log cleanup: removed ${removedCount} expired rows`)
        }
      }
    } catch (err) {
      logger.error('Records query log cleanup error:', err)
    }
    try {
      const removedCount = await freeTierStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Free tier cleanup: removed ${removedCount} expired records`)
      }
    } catch (err) {
      logger.error('Free tier cleanup error:', err)
    }
    // LIN-4687: the shared rate-limit count has no TTL index; rows past their
    // window are reclaimed here. Every count filters on `at`, so a missed tick
    // changes no answer.
    try {
      if (sweepRateLimitHits) {
        const removedCount = await sweepRateLimitHits()
        if (removedCount > 0) {
          logger.log(`Rate-limit hits cleanup: removed ${removedCount} expired hits`)
        }
      }
    } catch (err) {
      logger.error('Rate-limit hits cleanup error:', err)
    }
    try {
      const removedCount = await proxyTokenStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Proxy token cleanup: removed ${removedCount} expired/consumed tokens`)
      }
    } catch (err) {
      logger.error('Proxy token cleanup error:', err)
    }
    try {
      const removedCount = await observationSessionsStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Observation sessions cleanup: removed ${removedCount} expired derived docs`)
      }
    } catch (err) {
      logger.error('Observation sessions cleanup error:', err)
    }
    try {
      const removedCount = await harbourFeedbackTokenStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Harbour feedback token cleanup: removed ${removedCount} expired tokens`)
      }
    } catch (err) {
      logger.error('Harbour feedback token cleanup error:', err)
    }
    try {
      const removedCount = await observerStateStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Observer state cleanup: removed ${removedCount} decommissioned instance(s)`)
      }
    } catch (err) {
      logger.error('Observer state cleanup error:', err)
    }
    try {
      const removedCount = await observerShadowLogStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Observer shadow log cleanup: removed ${removedCount} aged entries`)
      }
    } catch (err) {
      logger.error('Observer shadow log cleanup error:', err)
    }
    try {
      const removedCount = await sessionStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Session cleanup: removed ${removedCount} expired sessions`)
      }
    } catch (err) {
      logger.error('Session cleanup error:', err)
    }
    // LIN-1952: consumer heartbeats expire 15 min after receipt; reads already
    // filter expiresAt, so this sweep only reclaims the rows.
    try {
      const removedCount = await consumerHeartbeatStore.cleanup()
      if (removedCount > 0) {
        logger.log(`Consumer heartbeat cleanup: removed ${removedCount} expired heartbeats`)
      }
    } catch (err) {
      logger.error('Consumer heartbeat cleanup error:', err)
    }
    // LIN-4686: local-only accounts nothing reaches any more (lib/abandoned-local-accounts.js), with their
    // workspaces and starter data, a bounded batch per tick. After the queue, token and session sweeps above, so
    // what expired this hour is already gone. Anything unreadable keeps the account; a delete that fails part-way
    // is finished on a later tick.
    try {
      if (sweepAbandonedLocalAccounts) {
        const { swept = [], failed = null } = (await sweepAbandonedLocalAccounts()) || {};
        if (swept.length > 0) {
          logger.log(`Abandoned local account sweep: removed ${swept.length} account(s) with their workspaces`)
        }
        if (failed) {
          logger.error('Abandoned local account sweep error (left for the next tick):', failed.error)
        }
      }
    } catch (err) {
      logger.error('Abandoned local account sweep error:', err)
    }
    // LIN-4638: prompt traces are kept forever unless a workspace's owner sets a
    // shorter time. This deletes only for workspaces that did, and only their own
    // traces (lib/prompt-trace-retention.js); a failed preference read deletes nothing.
    try {
      if (sweepTraceRetention) {
        const { removed = 0, workspaces = 0 } = (await sweepTraceRetention()) || {}
        if (removed > 0) {
          logger.log(`Prompt trace retention: removed ${removed} traces across ${workspaces} workspace(s)`)
        }
      }
    } catch (err) {
      logger.error('Prompt trace retention error:', err)
    }
  }
}
