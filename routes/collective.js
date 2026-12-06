// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Collective routes — the experimental cross-project discussion (LIN-450, V1).
 *
 * Anchored at /workspace/:urlKey/collective (reusing workspaceFromUrl + the
 * experimental feature-gate-redirect-to-settings pattern), the page is *anchored* to
 * one workspace for auth/rail/gate but *operates* over the user-selected subset
 * of `session.workspaces`: it fans a participant prompt out to each selected
 * workspace's unchanged dispatch route, and fronts a thin Yap proxy to render the
 * live channel and inject the human's input.
 *
 *   GET  /workspace/:urlKey/collective              — page shell (gated)
 *   POST /workspace/:urlKey/collective/start        — multi-workspace dispatch fan-out
 *   GET  /workspace/:urlKey/api/collective/state     — JSON poll fronting yap.poll
 *   POST /workspace/:urlKey/api/collective/say       — inject human input via yap.say
 *
 * V1 scope: rigging + one reusable participant prompt template. Recaps, a durable
 * transcript store, auto-cadence, and the within-a-project variant are deferred.
 */

import { Router } from 'express';
import { renderCollectivePage } from '../lib/render-collective.js';
import { renderErrorPage } from '../lib/render.js';
import { getFeatureFlags } from '../lib/feature-defaults.js';
import { requestFeatureFlags } from '../lib/run-controls.js';
import { normalizeYapChannel, nickFromWorkspaceName, randomChannelName } from '../lib/yap-client.js';
import { createDispatchItem } from '../lib/dispatch-factory.js';
import { resolveRunnerOwnerRefusal } from '../lib/runner-owner-gate.js';
import { attachProxyContext, provisionBootstrapToken, shouldUseMcpTokenField } from '../lib/proxy-preamble.js';
import { getProvider } from '../lib/providers/registry.js';
import { badRequest, jsonError, notFound, serviceUnavailable } from '../lib/errors.js';
import { findWorkspaceIndexByUrlKey } from '../lib/workspace-lookup.js';
import {
  buildCollectiveParticipantPrompt,
  buildCollectiveFacilitatorPrompt,
  DEFAULT_COLLECTIVE_CHANNEL,
  DEFAULT_COLLECTIVE_TOPIC,
  CHARACTER_FIELDS,
} from '../lib/prompts/collective-participant.js';
import { SESSION_TARGETS } from '../lib/dispatch-targets.js';
import { publicOrigin, requestOriginOrNull, ORIGIN_UNRESOLVED_REFUSAL } from '../lib/public-origin.js';

// Substrate is DECIDED (John, 2026-06-13): full Claude Code sessions only.
// `dash` is pure-code-change execution and `local`/Harbour OS isn't a fan-out
// target here, so the Collective takes the session subset (cli/web).

// A stable observer nick the server uses to read the channel on the human's
// behalf (poll needs a nick). The human's own posts go out under their say nick.
const OBSERVER_NICK = 'linearviewer';
const DEFAULT_HUMAN_NICK = 'John';

const MAX_SAY_LENGTH = 2000;
const MAX_NICK_LENGTH = 32;

/**
 * Pull the five persona fields off a client-supplied character, trimmed, omitting
 * any that are empty/missing. An empty result ({}) merges over
 * DEFAULT_COLLECTIVE_CHARACTER in buildCollectiveParticipantPrompt to reproduce
 * the byte-identical default participant — so a character with no persona fields
 * is exactly the pre-LIN-1048 default fan-out. Never trust extra client keys
 * (name/save/id/workspaceUrlKey) into the persona overlay.
 */
function pickCharacterFields(character = {}) {
  const out = {};
  for (const f of CHARACTER_FIELDS) {
    if (typeof character[f] === 'string' && character[f].trim()) {
      out[f] = character[f].trim();
    }
  }
  return out;
}

/**
 * @param {Object} deps
 * @param {Function} deps.workspaceFromUrl      - middleware: session + req.workspace
 * @param {Object}   deps.dispatchQueueStore    - dispatch store (addItem)
 * @param {Object}   [deps.proxyTokenStore]     - proxy token store (mint readWrite per participant)
 * @param {Object}   [deps.collectivePresetsStore] - preset meetings store (LIN-1050; built-in + custom list/get/createCustom/delete)
 * @param {Object|null} deps.yapClient          - Yap HTTP client (null when YAP_BASE_URL unset)
 * @param {Function} deps.getOpenRouterSource   - (req) → 'oauth'|'env'|'free'|null
 * @param {Function} deps.getDeployInfo         - () → deploy metadata
 * @returns {Router}
 */
export function createCollectiveRoutes({
  workspaceFromUrl,
  dispatchQueueStore,
  proxyTokenStore,
  collectiveCharactersStore,
  collectivePresetsStore,
  yapClient,
  getOpenRouterSource,
  getDeployInfo,
  workspacePreferencesStore,
  // LIN-3383: the hoisted workspace-owner seam (server.js). Each participant
  // seat enqueues on its workspace's runner, so the session must own it.
  workspaceOwnerCheck = null,
}) {
  const router = Router();

  // ─── HTML page ──────────────────────────────────────────────────────────────

  router.get('/workspace/:urlKey/collective', workspaceFromUrl, async (req, res) => {
    const workspace = req.workspace;
    const featureFlags = await requestFeatureFlags(req);

    // Gate: experimental feature must be enabled (mirrors the task-chat gate).
    if (featureFlags.collective !== true) {
      return res.redirect(`/workspace/${encodeURIComponent(workspace.urlKey)}/settings/features`);
    }

    try {
      // Saved custom + auto-recorded recent characters for this anchor workspace.
      const characters = collectiveCharactersStore
        ? await collectiveCharactersStore.list(workspace.urlKey)
        : [];

      // Built-in + custom preset meetings for this anchor workspace (LIN-1050).
      // The renderer lists these in the preset picker (`lib/render-collective.js`).
      const presets = collectivePresetsStore
        ? await collectivePresetsStore.list(workspace.urlKey)
        : [];

      const html = renderCollectivePage(
        {
          workspaces: (req.session.workspaces || []).map(w => ({ urlKey: w.urlKey, name: w.name })),
          characters,
          presets,
          // A fresh, friendly channel suggestion per page load (words + date),
          // so each new discussion lands in its own channel by default.
          defaultChannel: randomChannelName(),
          defaultTopic: DEFAULT_COLLECTIVE_TOPIC,
          yapConfigured: !!yapClient,
        },
        {
          deployInfo: getDeployInfo(),
          urlKey: workspace.urlKey,
          openRouterSource: getOpenRouterSource(req),
          workspaces: req.session.workspaces,
          featureFlags,
        }
      );
      res.send(html);
    } catch (error) {
      console.error('Collective page error:', error);
      const html = renderErrorPage('Something Went Wrong', 'Could not load the Collective page. Please try again.', {
        action: 'Try again',
        actionUrl: `/workspace/${encodeURIComponent(workspace.urlKey)}/collective`,
      });
      res.status(500).send(html);
    }
  });

  // ─── Start: multi-workspace dispatch fan-out ─────────────────────────────────

  router.post('/workspace/:urlKey/collective/start', workspaceFromUrl, async (req, res) => {
    const featureFlags = getFeatureFlags(req.session);
    if (featureFlags.collective !== true) {
      return jsonError(res, 403, 'Collective feature is not enabled');
    }

    const {
      channel: rawChannel,
      characters: rawCharacters,
      target: rawTarget,
      topic: rawTopic,
      facilitator: rawFacilitator,
      objective: rawObjective,
      exitCondition: rawExitCondition,
    } = req.body || {};

    const channel = normalizeYapChannel(rawChannel || DEFAULT_COLLECTIVE_CHANNEL);
    if (!channel) {
      return badRequest.json(res, 'A valid channel name is required');
    }

    const target = rawTarget || 'cli';
    if (!SESSION_TARGETS.includes(target)) {
      return badRequest.json(res, `target must be one of: ${SESSION_TARGETS.join(', ')}`);
    }

    if (!Array.isArray(rawCharacters) || rawCharacters.length === 0) {
      return badRequest.json(res, 'Select at least one character');
    }

    // Each character carries its own repo binding (workspaceUrlKey). Resolve that
    // binding against session.workspaces — never trust the client, and never
    // dispatch to a workspace the user isn't connected to. A character whose bound
    // workspace is no longer connected (a stale binding) is dropped silently; the
    // 400 stays only when NONE of the characters resolve to a connected workspace.
    const connected = req.session.workspaces || [];
    const byKey = new Map(connected.map(w => [w.urlKey, w]));
    const roster = [];
    for (const c of rawCharacters) {
      if (!c || typeof c !== 'object') continue;
      const ws = byKey.get(c.workspaceUrlKey);
      if (!ws) continue; // stale repo binding — drop
      roster.push({ ws, character: pickCharacterFields(c), raw: c });
    }

    if (roster.length === 0) {
      return badRequest.json(res, 'None of the selected characters are bound to a connected workspace');
    }

    const topic = (typeof rawTopic === 'string' && rawTopic.trim())
      ? rawTopic.trim().slice(0, 500)
      : DEFAULT_COLLECTIVE_TOPIC;

    // LIN-3931: a prose participant embeds this origin in its prompt (beside its minted bootstrap),
    // so with no Host and no PUBLIC_ORIGIN it would read `http://undefined`. Refuse the whole start
    // here, before any participant is queued: a refusal part-way through the fan-out would leave a
    // half-started collective. Claude-code participants would not embed it; that is the PR's open
    // question, since the harness is only known per participant, inside the fan-out.
    const proxyBaseUrl = requestOriginOrNull(req);
    if (proxyBaseUrl === null) {
      return jsonError(res, 400, ORIGIN_UNRESOLVED_REFUSAL.message, { code: ORIGIN_UNRESOLVED_REFUSAL.code, retryable: ORIGIN_UNRESOLVED_REFUSAL.retryable });
    }
    const yapBaseUrl = yapClient?.baseUrl || process.env.YAP_BASE_URL || '';
    const yapPassword = process.env.YAP_PASSWORD || null;

    // Assign distinct nicks across the selected set (Yap nicks are forgeable, but
    // distinct nicks keep the transcript legible). Disambiguate slug collisions.
    const usedNicks = new Set();
    const assignNick = (name) => {
      let base = nickFromWorkspaceName(name);
      let nick = base;
      let n = 2;
      while (usedNicks.has(nick.toLowerCase())) {
        const suffix = `-${n++}`;
        nick = `${base.slice(0, MAX_NICK_LENGTH - suffix.length)}${suffix}`;
      }
      usedNicks.add(nick.toLowerCase());
      return nick;
    };

    // The fan-out iterates over CHARACTERS (LIN-1048): the caller supplies a
    // roster of personas, each bound to a connected workspace. A character with
    // no persona fields collapses (via pickCharacterFields → the builder's merge)
    // to the byte-identical DEFAULT_COLLECTIVE_CHARACTER participant, so the
    // default fan-out is unchanged; a filled-in character prepends its persona
    // block. `anchorKey` is the workspace the picker/store live under.
    const anchorKey = req.workspace.urlKey;

    // Facilitator designation is OPT-IN (LIN-1049): a `facilitator` body field
    // naming a bound workspaceUrlKey promotes that seat to the facilitator prompt;
    // unset → today's leaderless room is unchanged. `objective`/`exitCondition`
    // are optional overrides threaded only to the facilitator.
    const facilitatorKey = (typeof rawFacilitator === 'string' && rawFacilitator.trim())
      ? rawFacilitator.trim()
      : null;
    const facilitatorObjective = (typeof rawObjective === 'string' && rawObjective.trim())
      ? rawObjective.trim().slice(0, 500)
      : null;
    const facilitatorExitCondition = (typeof rawExitCondition === 'string' && rawExitCondition.trim())
      ? rawExitCondition.trim().slice(0, 2000)
      : null;

    // Pre-pass (LIN-1049): assign every nick and designate the facilitator BEFORE
    // any prompt is built, so each prompt can name the whole room. The first
    // roster entry bound to `facilitatorKey` wins (a workspaceUrlKey may appear
    // more than once); at most one facilitator.
    const facilitatorIndex = findWorkspaceIndexByUrlKey(roster.map(r => r.ws), facilitatorKey);
    const entries = roster.map(({ ws, character, raw }, i) => {
      const nick = assignNick(ws.name);
      const isFacilitator = i === facilitatorIndex;
      return { ws, character, raw, nick, isFacilitator };
    });

    // Build the shared roster ONCE and pass the SAME array to every builder call
    // (LIN-1049). Objective/value are left to the builder's fallback when a seat's
    // persona omits them, keeping the default source of truth in one place. The
    // self line is derived per-participant from `nick`, so no per-seat mutation.
    const rosterLines = entries.map(({ ws, character, raw, nick, isFacilitator }) => ({
      name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name.trim() : ws.name,
      nick,
      objective: character.objective,
      value: character.value,
      isFacilitator,
    }));

    const dispatched = [];
    for (const { ws, character, raw, nick, isFacilitator } of entries) {

      // Declared provider identity for this seat's bound workspace (LIN-2354).
      // `ws.provider` is the raw, uncoerced field — `getProvider` (unlike
      // `getProviderForWorkspace`) carries no legacy-Linear fallback, so an
      // undeclared provider correctly yields `null` here rather than "Linear".
      const providerDisplayName = getProvider(ws.provider)?.ui?.displayName ?? null;
      // LIN-2804: capability summary, same source/derivation as providerDisplayName
      // above — threaded to attachProxyContext below (the only consumer today;
      // buildCollectiveParticipantPrompt/buildCollectiveFacilitatorPrompt don't
      // gate any endpoint hint on it, out of scope per this ticket's class sweep).
      const providerUi = getProvider(ws.provider)?.ui ?? null;

      // LIN-3383 owner-only runner enqueue, per participant workspace (never the
      // anchor): a seat in a workspace this session does not own is marked
      // ok:false and nothing is enqueued for it; the owned seats still launch.
      // Ahead of the factory, the token mint and the character bookkeeping.
      const seatRefusal = await resolveRunnerOwnerRefusal({
        ownerCheck: workspaceOwnerCheck,
        workspaceId: ws.id,
        accountId: req.session?.accountId,
        target
      });
      if (seatRefusal) {
        console.warn(`Collective: enqueue refused for ${ws.urlKey}: ${seatRefusal.code} — LIN-3383`);
        dispatched.push({ urlKey: ws.urlKey, name: ws.name, nick, ok: false, error: seatRefusal.error, code: seatRefusal.code });
        continue;
      }

      // Build the participant/facilitator prompt for a given proxy token pair.
      // Hoisted so finalizePrompt can build it either WITHOUT a token (claude-code,
      // where the credential travels out-of-band) or WITH the inline Linear-access
      // block (prose harnesses). The designated seat gets the DISTINCT facilitator
      // prompt (LIN-1049); everyone else the participant prompt. Both share roster.
      const buildPrompt = ({ proxyBaseUrl: pbUrl, proxyToken: pToken }) => {
        const buildArgs = {
          channel,
          nick,
          yapBaseUrl,
          yapPassword,
          topic,
          proxyBaseUrl: pbUrl,
          proxyToken: pToken,
          character,
          roster: rosterLines,
          providerDisplayName,
        };
        return isFacilitator
          ? buildCollectiveFacilitatorPrompt({
              ...buildArgs,
              objective: facilitatorObjective,
              exitCondition: facilitatorExitCondition,
            })
          : buildCollectiveParticipantPrompt(buildArgs);
      };

      try {
        // Create through the shared factory (LIN-1139). CONVERGENCE (LIN-1135):
        // the collective fan-out previously hand-rolled addItem with NO model/
        // harness resolution at all — it now inherits the participant workspace's
        // dispatch defaults (resolveDispatchDefaults), closing that inheritance gap.
        //
        // TOKEN DELIVERY (LIN-1173): the bootstrap mint + prompt build now run
        // INSIDE finalizePrompt, AFTER the harness is resolved, so this path finally
        // joins the shared finalizePrompt → attachProxyContext seam (LIN-1155/1157).
        // When the resolved harness is claude-code the token travels out-of-band as
        // the structured `bootstrapToken` field and the prompt carries NO token/curl
        // prose (attachProxyContext, mcp mode; fail-closed per LIN-1175 — an
        // un-mintable token throws, and the surrounding catch marks the participant
        // ok:false rather than launching a credential-less session). Every OTHER
        // harness (incl. the null default this path keeps — see applyDefaultHarness
        // below) keeps the byte-identical bespoke Linear-access prose block: a
        // best-effort single-use BOOTSTRAP (LIN-376) is minted and embedded inline,
        // exactly as before; if the store is absent or minting fails, dispatch
        // proceeds without it (the discussion still works; the participant just
        // lacks Linear access).
        //
        // applyDefaultHarness:false — inherit configured defaults, but do NOT
        // interpose the claude-code floor (LIN-1159 scoped that to the proxy
        // dispatch boundary). A no-defaults workspace's harness stays null, so it
        // takes the prose branch and its prompt is byte-identical to before.
        const item = await createDispatchItem({
          store: dispatchQueueStore,
          urlKey: ws.urlKey,
          workspacePreferencesStore,
          proxyTokenStore,
          applyDefaultHarness: false,
          kind: 'custom',
          finalizePrompt: async (resolvedHarness) => {
            if (shouldUseMcpTokenField(resolvedHarness)) {
              // claude-code: no inline token. attachProxyContext mints the bootstrap,
              // hands it back as `bootstrapToken`, and appends the credential-free
              // MCP access block to a prompt built with no Linear-access prose.
              return attachProxyContext({
                proxyTokenStore,
                urlKey: ws.urlKey,
                baseUrl: proxyBaseUrl,
                issueIdentifier: null,
                prompt: buildPrompt({ proxyBaseUrl: null, proxyToken: null }),
                label: 'collective',
                providerDisplayName,
                providerUi,
                harness: resolvedHarness,
                // LIN-1376: stamp the initiating account so the exchanged token
                // resolves under LIN-1366 owner-scoping (token ownership keys on
                // accountId).
                createdBy: req.session?.accountId || null,
              });
            }
            // Prose harnesses: byte-identical bespoke Linear-access block. Mint a
            // best-effort single-use BOOTSTRAP and embed it inline; an absent
            // store / failed mint drops the block, as before.
            //
            // LIN-1582: this mint goes through provisionBootstrapToken — the same
            // helper the claude-code branch above reaches via attachProxyContext —
            // rather than calling proxyTokenStore.createToken inline. Before, this
            // was the one Collective mint the DISPATCH_OWNERLESS_BROKER_COMPAT
            // switch did not govern, so with the lane off it still minted an
            // ownerless bootstrap whose ownerlessness the exchanged working token
            // inherited (the LIN-1576 failure shape). The forwarded token options
            // are byte-identical to the inline call it replaces (kind/scope/label/
            // ttl/createdBy), and because shouldUseMcpTokenField is false on this
            // branch by construction, `useMcp` stays false: a refusal or a failed
            // mint degrades to `null` and simply drops the access block, exactly
            // as the inline try/catch did. Prose mode never throws, so a
            // participant is never failed over a missing token — that fail-closed
            // posture belongs to the claude-code branch alone (LIN-1175).
            let proxyToken = null;
            try {
              proxyToken = await provisionBootstrapToken({
                proxyTokenStore,
                urlKey: ws.urlKey,
                baseUrl: proxyBaseUrl,
                label: 'collective',
                harness: resolvedHarness,
                createdBy: req.session?.accountId || null,
              });
            } catch (err) {
              // Unreachable on this branch (prose mode returns null instead of
              // throwing), kept so a future harness-resolution change cannot turn
              // a best-effort mint into a failed participant.
              console.error(`Collective: proxy token mint failed for ${ws.urlKey}:`, err.message);
            }
            return {
              prompt: buildPrompt({ proxyBaseUrl: proxyToken ? proxyBaseUrl : null, proxyToken }),
              bootstrapToken: null,
            };
          },
          fields: {
            promptName: isFacilitator ? 'collective-facilitator' : 'collective-participant',
            target,
            dispatchedBy: req.session?.accountId || null,
          }
        });
        dispatched.push({ urlKey: ws.urlKey, name: ws.name, nick, id: item._id, ok: true });

        // Remember this dispatched character for the picker. The store is
        // partitioned by the anchor workspace but the record carries its own repo
        // binding. A newly-defined character the user opted to save (`save`) is
        // persisted as `custom` first; every dispatched character is then recorded
        // as `recent` (recordRecent dedupes against an existing custom/recent, so a
        // saved character is not double-listed). We do NOT gate on `!raw.id`: the
        // real client (public/collective.js addDefinedCharacter) assigns every
        // define-new row a local `pending-N` id, so `!raw.id` would make custom
        // persistence unreachable from the UI (LIN-1048). Re-saving is idempotent —
        // createCustom dedupes by identity (repo binding + persona) and promotes a
        // twin in place — so dropping the guard cannot double-list.
        if (collectiveCharactersStore) {
          const record = {
            workspaceUrlKey: ws.urlKey,
            workspaceName: ws.name,
            name: typeof raw.name === 'string' ? raw.name : '',
            ...character,
          };
          if (raw.save) {
            try {
              await collectiveCharactersStore.createCustom(anchorKey, record);
            } catch (saveErr) {
              // A full custom store (or bad input) must not block the dispatch —
              // the participant is already queued. Surface it in logs only.
              console.error(`Collective: save custom character failed for ${anchorKey}:`, saveErr.message);
            }
          }
          await collectiveCharactersStore.recordRecent(anchorKey, record);
        }
      } catch (err) {
        console.error(`Collective: dispatch failed for ${ws.urlKey}:`, err.message);
        dispatched.push({ urlKey: ws.urlKey, name: ws.name, nick, ok: false, error: 'dispatch failed' });
      }
    }

    res.status(201).json({ channel, topic, target, dispatched });
  });

  // ─── Presets: custom preset meeting CRUD (LIN-1050, S4) ──────────────────────
  // No authoring UI: the picker only lists and launches presets, and a dedicated
  // "save as preset" form has no named consumer in the ticket text. These routes exist so the store is usable end-to-end and so
  // a future feature (e.g. LIN-1051) can save a generated meeting as a preset.
  // Presets are repo-agnostic by design (beat 1) — no repo/workspace-binding
  // validation belongs here; that happens only at LAUNCH time (client-side,
  // reusing /start's existing session.workspaces re-validation).

  router.post('/workspace/:urlKey/collective/presets', workspaceFromUrl, async (req, res) => {
    const featureFlags = getFeatureFlags(req.session);
    if (featureFlags.collective !== true) {
      return jsonError(res, 403, 'Collective feature is not enabled');
    }
    if (!collectivePresetsStore) {
      return jsonError(res, 503, 'Preset storage is not configured');
    }

    try {
      const preset = await collectivePresetsStore.createCustom(req.workspace.urlKey, req.body || {});
      res.status(201).json({ preset });
    } catch (error) {
      console.error('Collective preset create error:', error.message);
      const status = /required|non-empty|between 1 and|exactly one facilitator|repo-agnostic|characters or less|maximum of/.test(error.message)
        ? 400
        : 500;
      jsonError(res, status, error.message || 'Failed to create preset');
    }
  });

  router.delete('/workspace/:urlKey/collective/presets/:presetId', workspaceFromUrl, async (req, res) => {
    const featureFlags = getFeatureFlags(req.session);
    if (featureFlags.collective !== true) {
      return jsonError(res, 403, 'Collective feature is not enabled');
    }
    if (!collectivePresetsStore) {
      return jsonError(res, 503, 'Preset storage is not configured');
    }

    try {
      const deleted = await collectivePresetsStore.delete(req.workspace.urlKey, req.params.presetId);
      if (!deleted) {
        return notFound.json(res, 'Preset not found');
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('Collective preset delete error:', error.message);
      jsonError(res, 500, 'Failed to delete preset');
    }
  });

  // ─── Preview: build the participant prompt without dispatching ───────────────
  // Lets the user view (and copy) exactly the prompt each participant receives,
  // for the chosen channel/topic. Uses a sample nick and a placeholder Linear
  // token so the full shape — including the auto-appended Linear-access block —
  // is visible without minting a real token.

  router.post('/workspace/:urlKey/collective/preview', workspaceFromUrl, async (req, res) => {
    const featureFlags = getFeatureFlags(req.session);
    if (featureFlags.collective !== true) {
      return jsonError(res, 403, 'Collective feature is not enabled');
    }

    const { channel: rawChannel, topic: rawTopic, nick: rawNick, character: rawCharacter } = req.body || {};
    const channel = normalizeYapChannel(rawChannel || DEFAULT_COLLECTIVE_CHANNEL);
    if (!channel) {
      return badRequest.json(res, 'A valid channel name is required');
    }
    const topic = (typeof rawTopic === 'string' && rawTopic.trim())
      ? rawTopic.trim().slice(0, 500)
      : DEFAULT_COLLECTIVE_TOPIC;

    // Representative nick: the supplied one, else the first connected workspace,
    // else a generic placeholder.
    const sampleNick = (typeof rawNick === 'string' && nickFromWorkspaceName(rawNick))
      ? nickFromWorkspaceName(rawNick)
      : nickFromWorkspaceName(req.session.workspaces?.[0]?.name || 'your-project');

    // Thread the selected character so preview matches dispatch (LIN-1048): an
    // empty/absent character collapses to the default participant, exactly as
    // /start does. Omitting this is the preview/dispatch-divergence bug.
    const character = (rawCharacter && typeof rawCharacter === 'object')
      ? pickCharacterFields(rawCharacter)
      : null;

    // providerDisplayName (LIN-2354) is deliberately left unthreaded here: preview
    // builds one representative prompt with a placeholder token, not scoped to any
    // single bound workspace (sampleNick's fallback is illustrative only, not a
    // real binding), so there is no single declared provider to name — the access
    // block correctly renders the provider-neutral form.
    const prompt = buildCollectiveParticipantPrompt({
      channel,
      nick: sampleNick,
      yapBaseUrl: yapClient?.baseUrl || process.env.YAP_BASE_URL || '',
      yapPassword: process.env.YAP_PASSWORD || null,
      topic,
      proxyBaseUrl: publicOrigin(req),
      proxyToken: 'YOUR_READWRITE_PROXY_TOKEN', // placeholder — real token minted at dispatch
      character,
    });

    res.json({ channel, topic, nick: sampleNick, prompt });
  });

  // ─── JSON poll: render the live channel ──────────────────────────────────────

  router.get('/workspace/:urlKey/api/collective/state', workspaceFromUrl, async (req, res) => {
    if (!yapClient) {
      return serviceUnavailable.json(res, 'Yap is not configured (set YAP_BASE_URL)');
    }

    const channel = normalizeYapChannel(req.query.channel || DEFAULT_COLLECTIVE_CHANNEL);
    if (!channel) {
      return badRequest.json(res, 'A valid channel name is required');
    }
    const since = Math.max(parseInt(req.query.since, 10) || 0, 0);

    try {
      const result = await yapClient.poll(channel, OBSERVER_NICK, since);
      // Normalise Yap's message shape for the client: Yap returns the body in a
      // `text` field (verified against the live server), with `message` used
      // only on the outbound say request. Expose a stable shape so the renderer
      // never has to guess the field name.
      const messages = (result.messages || []).map(m => ({
        id: m.id,
        nick: m.nick || '?',
        text: m.text ?? m.message ?? '',
        type: m.type || 'message',
        timestamp: m.timestamp ?? null,
      }));
      res.json({
        channel,
        messages,
        cursor: result.cursor ?? since,
        truncated: !!result.truncated,
      });
    } catch (error) {
      console.error('Collective state error:', error.message);
      jsonError(res, 502, 'Could not reach Yap', { detail: error.detail || null });
    }
  });

  // ─── Inject human input ──────────────────────────────────────────────────────

  router.post('/workspace/:urlKey/api/collective/say', workspaceFromUrl, async (req, res) => {
    if (!yapClient) {
      return serviceUnavailable.json(res, 'Yap is not configured (set YAP_BASE_URL)');
    }

    const { channel: rawChannel, message, nick: rawNick } = req.body || {};
    const channel = normalizeYapChannel(rawChannel || DEFAULT_COLLECTIVE_CHANNEL);
    if (!channel) {
      return badRequest.json(res, 'A valid channel name is required');
    }
    if (!message || typeof message !== 'string' || !message.trim()) {
      return badRequest.json(res, 'message is required');
    }
    if (message.length > MAX_SAY_LENGTH) {
      return badRequest.json(res, `message exceeds maximum length of ${MAX_SAY_LENGTH}`);
    }

    const nick = (typeof rawNick === 'string' && nickFromWorkspaceName(rawNick))
      ? nickFromWorkspaceName(rawNick)
      : DEFAULT_HUMAN_NICK;

    try {
      const result = await yapClient.say(channel, nick, message);
      res.json({ ok: true, id: result.id ?? null, timestamp: result.timestamp ?? null });
    } catch (error) {
      console.error('Collective say error:', error.message);
      jsonError(res, 502, 'Could not post to Yap', { detail: error.detail || null });
    }
  });

  return router;
}
