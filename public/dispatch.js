/**
 * Dispatch Page Client-Side Logic
 *
 * Handles all dispatch page interactions:
 * - Custom prompt dispatcher (textarea + dispatch buttons)
 * - Queue list (live list of active items with auto-refresh)
 * - Token management (create, list, revoke)
 * - Dispatch history (paginated resolved items)
 *
 * Loaded only on the /dispatch page, as a native ES module (LIN-4560). A module
 * runs after every classic script on the page, wherever it is listed, once the
 * document is parsed and before DOMContentLoaded, so common.js (escapeHtml(),
 * api(), updateQueueBadge(), dispatchPrompt(), showModal(), toast()) and
 * decision-panel.js have run. It now runs after app.js (the other module, listed
 * before it), so app.js's DOMContentLoaded init registers first: app.js's
 * inits read nothing this file sets up (no `.prompt-container` or disclosure
 * placeholder on this page) and this file's inits read nothing app.js sets up.
 * Its top-level names are module-scoped: nothing classic reads them (the queue
 * badge's updater is common.js's). Exported names are its test seams. History
 * rows draw and follow their transcripts through public/transcript-live.js (the
 * one transcript look, lib/transcript.js, kept live; LIN-4560), as the run page
 * does.
 */

import { createTranscriptFollower, redrawTranscript, transcriptItemsHtml } from './transcript-live.js'

const UUID_DISPATCH_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Queue list polling state
let queueListPollId = null
const QUEUE_LIST_POLL_MS = 3000

// Workspace halt polling state (LIN-2994 Surface 4 / LIN-3026). Halt changes
// rarely, so this gets its own slow interval rather than piggybacking on the
// queue's 3s timer (which would couple the two sections and triple the reads
// for no benefit).
let haltPollId = null
const HALT_POLL_MS = 30000
// A halt read that hasn't answered by now is treated as a failed read, so a
// hung GET shows the failure state + disclosure instead of "Loading…"
// forever (close-out L9).
const HALT_READ_TIMEOUT_MS = 10000
// The last halt state successfully read or written (`undefined` until the
// first success). A failed read/write keeps showing it rather than replacing
// it with failure text, since the server still holds it (close-out L3).
let haltLastKnown

// =============================================================================
// Dispatch Prompt
// =============================================================================

/**
 * Format prompt text with slash command highlighting.
 * Detects /command at the start and wraps it in a styled span.
 */
function formatPromptHtml(text) {
  const match = text.match(/^(\/\S+)(.*)$/s)
  if (match) {
    return `<span class="slash-command">${escapeHtml(match[1])}</span>${escapeHtml(match[2])}`
  }
  return escapeHtml(text)
}

/**
 * Fetch the current favourite prompts as a Set of exact strings (LIN-1011).
 * Used to reflect the ⭐ toggle state on Recent items. Non-fatal: an empty Set
 * on failure just renders every star as un-favourited.
 */
async function fetchFavoritePromptSet(urlKey) {
  try {
    // on401:false — the recents render owns the 401→/logout redirect; this
    // companion fetch must not double-bounce.
    const data = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/favorite-prompts`, { on401: false })
    return new Set((data && data.prompts) || [])
  } catch (e) {
    return new Set()
  }
}

/**
 * Render recent custom prompts into a container element.
 *
 * Each item carries a ⭐ toggle (LIN-1011) reflecting whether that exact string
 * is already favourited. The favourite set is fetched here when not supplied so
 * existing single-arg callers (e.g. the post-dispatch refresh) keep working.
 */
async function renderDispatchRecentPrompts(container, urlKey, favoriteSet = null) {
  if (!container) return

  try {
    // Default on401 — preserves this call's existing 401→/logout redirect.
    const data = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/recent-prompts`)
    const prompts = data && data.prompts
    if (!prompts || prompts.length === 0) {
      container.innerHTML = ''
      return
    }

    const favorites = favoriteSet || await fetchFavoritePromptSet(urlKey)

    container.innerHTML = `
      <div class="queue-recents-label">Recent:</div>
      <div class="queue-recents-list">
        ${prompts.map(p => {
          const isFav = favorites.has(p)
          // The star sits INSIDE the recent item; the delegated handler matches
          // it first and returns early so a star click doesn't also refill.
          const star = `<button class="queue-recent-star${isFav ? ' is-favorite' : ''}" data-prompt="${escapeHtml(p)}" title="${isFav ? 'Remove from favourites' : 'Save to favourites'}" aria-label="${isFav ? 'Remove from favourites' : 'Save to favourites'}" aria-pressed="${isFav}">${isFav ? '★' : '☆'}</button>`
          return `<button class="queue-recent-item" data-prompt="${escapeHtml(p)}">${star}<span class="queue-recent-text">${formatPromptHtml(p)}</span></button>`
        }).join('')}
      </div>
    `
  } catch (e) {
    // Non-fatal: just don't show recents
  }
}

/**
 * Render the durable favourites list into a container element (LIN-1011).
 *
 * A curated list that survives the recents roll-off. Each item refills the
 * textarea on click (like a recent item) and carries a ✕ un-star affordance.
 * The list is fetched here when not supplied.
 */
async function renderDispatchFavoritePrompts(container, urlKey, prompts = null) {
  if (!container) return

  try {
    if (!prompts) {
      // on401:false — the recents render owns the redirect on this page.
      const data = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/favorite-prompts`, { on401: false })
      prompts = (data && data.prompts) || []
    }
    if (!prompts || prompts.length === 0) {
      container.innerHTML = ''
      return
    }

    container.innerHTML = `
      <div class="queue-recents-label">Favourites:</div>
      <div class="queue-recents-list">
        ${prompts.map(p => {
          // The ✕ sits INSIDE the favourite item; the delegated handler matches
          // it first and returns early so a remove click doesn't also refill.
          const remove = `<button class="queue-favorite-remove" data-prompt="${escapeHtml(p)}" title="Remove from favourites" aria-label="Remove from favourites">✕</button>`
          return `<button class="queue-favorite-item" data-prompt="${escapeHtml(p)}">${remove}<span class="queue-recent-text">${formatPromptHtml(p)}</span></button>`
        }).join('')}
      </div>
    `
  } catch (e) {
    // Non-fatal: just don't show favourites
  }
}

/**
 * Refresh both the Favourites and Recent lists together (LIN-1011).
 *
 * Favourite membership drives the ⭐ state on Recent items, so the two lists
 * must re-render as a pair after any favourite mutation. Fetches the favourite
 * set once and threads it into the recents render to avoid a double fetch.
 */
async function refreshDispatchPromptLists(favoritesContainer, recentsContainer, urlKey) {
  const favoriteSet = await fetchFavoritePromptSet(urlKey)
  await renderDispatchFavoritePrompts(favoritesContainer, urlKey, [...favoriteSet])
  await renderDispatchRecentPrompts(recentsContainer, urlKey, favoriteSet)
}

/**
 * Dispatch a custom prompt and update UI feedback
 */
async function dispatchPageCustomPrompt({ urlKey, prompt, target, kind, promptName, btn, textarea, feedbackEl, recentsContainer, execScope, presetScope }) {
  const originalText = btn.textContent
  btn.textContent = 'sending...'
  btn.disabled = true

  try {
    // Proxy-context appending is now handled internally by dispatchPrompt()
    // (LIN-1137). The dispatch.js `typeof maybeAppendProxyBlock` guard and the
    // separate append call are no longer needed.

    const { model, harness } = window.readDispatchExecControls(execScope)
    const presetId = readDispatchPresetPicker(presetScope)

    // Custom prompts are not anchored to a Linear issue — opt out of the
    // issue-link contract explicitly. A loaded Autopilot kickoff carries an
    // explicit kind ('autopilot') and name so it's tagged as the meta-loop.
    // LIN-3079: the autopilot kickoff promises a proxy token, so force the
    // server-side attach for that kind only (the boundary F3: an edited/reloaded
    // textarea clears dataset.kind, so it falls back to the ordinary toggle).
    await dispatchPrompt({
      urlKey,
      prompt,
      promptName: promptName || 'Custom',
      kind: kind || undefined,
      target,
      issueless: true,
      model,
      harness,
      presetId,
      proxyForce: kind === 'autopilot'
    })

    btn.textContent = 'dispatched!'
    if (feedbackEl) {
      feedbackEl.textContent = ''
      feedbackEl.className = 'dispatch-prompt-feedback'
    }

    // Save to recent prompts, then refresh recents list
    // on401:false — a background best-effort save must not bounce the page to /logout.
    try {
      await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/recent-prompts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
        on401: false
      })
    } catch (e) {
      // Best-effort
    }

    // Clear textarea. Clearing from code does NOT fire `input`, so strip the
    // Autopilot metadata too (LIN-3079 D1): otherwise the next refilled ordinary
    // prompt inherits kind=autopilot and gets a forced proxy attach.
    if (textarea) {
      textarea.value = ''
      delete textarea.dataset.kind
      delete textarea.dataset.promptName
    }

    // Refresh recents
    if (recentsContainer) {
      renderDispatchRecentPrompts(recentsContainer, urlKey)
    }

    // Update badge and queue list
    if (typeof updateQueueBadge === 'function') updateQueueBadge(urlKey)
    refreshQueueList(urlKey)
  } catch (e) {
    if (e && e.status === 401) {
      window.location.href = '/logout'
      return
    }
    console.error('Failed to dispatch custom prompt:', e)
    btn.textContent = 'failed'
    if (feedbackEl) {
      feedbackEl.textContent = 'dispatch failed'
      feedbackEl.className = 'dispatch-prompt-feedback error'
    }
  }

  setTimeout(() => {
    if (btn.isConnected) {
      btn.textContent = originalText
      btn.disabled = false
    }
  }, 1500)
}

// =============================================================================
// Preset Picker (LIN-1391 S9)
// =============================================================================

/**
 * Read-only resolved-selection reflection text for a chosen preset (LIN-2719
 * S4) — "so it is clear what will run", per the ticket's Expected bullet,
 * WITHOUT filling the authorable exec-controls inputs (see the deviation note
 * on dispatchPageCustomPrompt below: filling them would post explicit values
 * that outrank the very preset they came from, per
 * lib/dispatch-factory.js's precedence chain). Effort is reflected here but
 * has no authorable exec-controls counterpart on Dispatch (Settings-only,
 * LIN-2616) — this line is the only place it's visible on this page.
 * @param {{harness?: string, model?: string, effort?: string, byKind?: Object}} [config]
 * @returns {string}
 */
function formatDispatchPresetReflection(config) {
  if (!config) return ''
  const parts = []
  if (config.harness) parts.push(`harness: ${config.harness}`)
  if (config.model) parts.push(`model: ${config.model}`)
  if (config.effort) parts.push(`effort: ${config.effort}`)
  let text = parts.length ? parts.join(' · ') : 'no top-level overrides'
  if (config.byKind && Object.keys(config.byKind).length) {
    text += ' — per-type overrides apply'
  }
  return text
}

/**
 * Fetch the workspace's saved dispatch presets and render a `<select>` picker
 * plus a read-only resolved-selection reflection (LIN-2719 S4) into the given
 * container. Non-fatal on failure: an empty/failed fetch just leaves the
 * picker with only the "— none —" option, same as an empty preset list — and
 * both collapse to the same `presets = []`, so the empty-state "create a
 * preset" link (LIN-2719 S3) covers both cases from one branch.
 */
async function loadDispatchPresetPicker(container) {
  const urlKey = container.dataset.urlKey
  let presets = []
  try {
    // on401:false — this is a background enrichment fetch on a page whose
    // primary content already loaded; it must not bounce the page to /logout.
    const data = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/presets`, { on401: false })
    presets = (data && data.presets) || []
  } catch (e) {
    // Non-fatal: picker just offers "none"
  }

  const optionsHtml = presets.map(p =>
    `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`
  ).join('')
  // Nothing on this page said where a preset comes from — link to where one
  // is actually created (LIN-2719 S3), the reverse direction of Settings'
  // "use on Dispatch" link (lib/render-settings.js).
  const emptyLinkHtml = presets.length
    ? ''
    : `<a href="/workspace/${encodeURIComponent(urlKey)}/settings/models#dispatch-presets" class="settings-action dispatch-preset-create-link" data-testid="dispatch-preset-create-link">create a preset &rarr;</a>`
  container.innerHTML = `<select class="dispatch-preset-select" aria-label="Preset">
    <option value="">&mdash; none &mdash;</option>
    ${optionsHtml}
  </select>
  <span class="dispatch-preset-reflection" data-testid="dispatch-preset-reflection"></span>
  ${emptyLinkHtml}`

  const select = container.querySelector('.dispatch-preset-select')
  const reflectionEl = container.querySelector('[data-testid="dispatch-preset-reflection"]')
  const updateReflection = () => {
    const preset = presets.find(p => p.id === select.value)
    reflectionEl.textContent = preset ? formatDispatchPresetReflection(preset.config) : ''
  }
  select.addEventListener('change', updateReflection)

  // Deep link from Settings' "use on Dispatch" affordance (LIN-2719 S3):
  // pre-select the picker only — never the authorable exec-controls inputs.
  try {
    const presetParam = new URLSearchParams(window.location.search).get('preset')
    if (presetParam && presets.some(p => p.id === presetParam)) {
      select.value = presetParam
    }
  } catch (e) {
    // Non-fatal: just don't pre-select
  }
  updateReflection()
}

/**
 * Read the selected preset id back out of a preset-picker container (or the
 * select itself). Blank selection reads back `undefined` (never sent), same
 * blank-omitted contract as readDispatchExecControls' model field.
 */
function readDispatchPresetPicker(scopeEl) {
  if (!scopeEl) return undefined
  const select = scopeEl.matches('.dispatch-preset-select')
    ? scopeEl
    : scopeEl.querySelector('.dispatch-preset-select')
  return (select && select.value) || undefined
}

/**
 * Initialize dispatch prompt on dispatch page.
 */
function initDispatchPagePrompt() {
  const textarea = document.querySelector('.dispatch-prompt-input')
  if (!textarea) return

  if (textarea.dataset.initialized) return
  textarea.dataset.initialized = 'true'

  const urlKey = textarea.dataset.urlKey
  // LIN-3889: the send panel is found by its attribute, not the section's style class.
  const section = textarea.closest('[data-send-panel]')
  const recentsContainer = section.querySelector('.dispatch-recents-container')
  const favoritesContainer = section.querySelector('.dispatch-favorites-container')
  const feedbackEl = section.querySelector('.dispatch-prompt-feedback')
  const goalInput = section.querySelector('.dispatch-autopilot-goal')

  // Inject the shared model/harness exec controls (LIN-1096) into the
  // server-rendered placeholder container, using the resolved workspace
  // default (if any) as a UX-only placeholder hint (LIN-1094).
  const execContainer = section.querySelector('.dispatch-exec-controls-container')
  if (execContainer) {
    const defaultModel = execContainer.dataset.defaultModel || ''
    const defaultHarness = execContainer.dataset.defaultHarness || ''
    execContainer.innerHTML = window.renderDispatchExecControls('dispatch-page', {
      modelDefault: defaultModel || undefined,
      harnessDefault: defaultHarness || undefined
    })
  }

  // Inject the preset picker (LIN-1391 S9) into its server-rendered placeholder,
  // alongside the exec controls above. A selected preset's id rides the
  // dispatch POST as `presetId` (routes/dispatch.js already resolves it,
  // LIN-1390 S6); routing/precedence itself is not this page's concern.
  const presetContainer = section.querySelector('.dispatch-preset-picker-container')
  if (presetContainer) {
    loadDispatchPresetPicker(presetContainer)
  }

  // Load favourites + recent prompts (favourite membership drives the ⭐ state
  // on recent items, so render them as a pair) — LIN-1011.
  refreshDispatchPromptLists(favoritesContainer, recentsContainer, urlKey)

  // Prefill the goal from ?goal= so the experimental "next run" page can hand off
  // a chosen goal paragraph to the existing launch path (LIN-603). Empty/absent
  // means "continue until stopped" — no prefill needed.
  if (goalInput) {
    try {
      const goalParam = new URLSearchParams(window.location.search).get('goal')
      // LIN-2818: mirrors the textarea's own maxlength="1000". This prefill is
      // URL-bound (it IS the `?goal=` value), so it stays at 1000 rather than the
      // scoped POST body cap — the query-string transport can't carry more.
      if (goalParam) goalInput.value = goalParam.slice(0, 1000)
    } catch (e) {
      // Non-fatal: just don't prefill
    }
  }

  // Fetch the general (stack-walk) Autopilot kickoff and drop it into the
  // textarea, tagged so the next dispatch carries kind=autopilot. A free-text
  // goal (optional, paragraphs fine) focuses the run; an empty goal is the
  // "continue until stopped" open-ended walk. Shared by both the "load Autopilot"
  // and "continue until stopped" buttons (LIN-603).
  // Fetch the general (stack-walk) kickoff for the current goal and drop it
  // into the textarea, tagged so the next dispatch carries kind=autopilot.
  // Button-free so it can be reused both by the buttons (via
  // loadAutopilotKickoff) and the goal-handoff dispatch path (LIN-639), where
  // the send button owns its own state. Throws on fetch failure for the caller
  // to surface.
  async function fillAutopilotKickoff({ forceNoGoal = false, variant = null } = {}) {
    if (forceNoGoal && goalInput) goalInput.value = ''
    // The goal must be baked into the fetched prompt — the textarea's input
    // listener strips dataset.kind/promptName on any keystroke, so it can't be
    // hand-typed in after loading. Append it as ?goal= for buildAutopilotKickoff.
    const goal = goalInput ? goalInput.value.trim() : ''
    const data = await window.fetchAutopilotKickoff({
      urlKey,
      goal: goal || undefined,
      variant: variant || undefined,
      on401: false
    })
    textarea.value = data.prompt
    textarea.dataset.kind = data.kind || 'autopilot'
    textarea.dataset.promptName = data.promptName || 'Autopilot (stack walk)'
  }

  async function loadAutopilotKickoff(btn, { forceNoGoal = false, variant = null } = {}) {
    const original = btn.textContent
    btn.disabled = true
    btn.textContent = 'loading...'
    try {
      await fillAutopilotKickoff({ forceNoGoal, variant })
      textarea.focus()
      btn.textContent = 'loaded ✓'
    } catch (err) {
      btn.textContent = 'failed'
      if (feedbackEl) {
        feedbackEl.textContent = `autopilot load failed: ${err.message}`
        feedbackEl.className = 'dispatch-prompt-feedback error'
      }
    } finally {
      setTimeout(() => {
        if (btn.isConnected) { btn.textContent = original; btn.disabled = false }
      }, 1500)
    }
  }

  // A loaded Autopilot kickoff tags the next dispatch as kind='autopilot'. Any
  // hand-typing afterwards reverts it to a plain custom prompt — the kind is a
  // property of "this is the generated kickoff", not of edited freeform text.
  textarea.addEventListener('input', () => {
    delete textarea.dataset.kind
    delete textarea.dataset.promptName
  })

  // Single delegated handler on the dispatch section
  section.addEventListener('click', async (e) => {
    // Handle proxy toggle clicks (window.ProxyToggle in common.js binds the
    // button itself; bail here so this section's other handlers don't fire)
    if (e.target.closest('.prompt-proxy-toggle')) return

    // Handle "load Autopilot" clicks: fetch the general (stack-walk) kickoff,
    // focused by the (optional, paragraph-friendly) goal field, and drop it into
    // the textarea tagged so the next dispatch carries kind=autopilot.
    const loadBtn = e.target.closest('.dispatch-load-autopilot')
    if (loadBtn) {
      e.preventDefault()
      // LIN-836: the stepper sibling carries data-variant="stepper"; classic has none.
      await loadAutopilotKickoff(loadBtn, { variant: loadBtn.dataset.variant || null })
      return
    }

    // Handle "continue until stopped" clicks: the explicit empty-goal affordance.
    // Clears any typed goal and loads the open-ended stack-walk kickoff (LIN-603).
    const continueBtn = e.target.closest('.dispatch-continue-until-stopped')
    if (continueBtn) {
      e.preventDefault()
      await loadAutopilotKickoff(continueBtn, { forceNoGoal: true })
      return
    }

    // Handle dispatch button clicks
    const btn = e.target.closest('.dispatch-prompt-send')
    if (btn) {
      e.preventDefault()
      let prompt = textarea.value.trim()

      // Goal-handoff launch (LIN-639): when the prompt is empty but a goal is
      // set — e.g. arriving via the next-run ?goal= handoff (LIN-603) — the
      // user expects dispatching to launch with that goal, not to be rejected
      // with the misleading "prompt is empty". Bake the goal into an Autopilot
      // kickoff transparently (the same prompt "load Autopilot" would produce),
      // then dispatch it.
      const goal = goalInput ? goalInput.value.trim() : ''
      if (!prompt && goal) {
        try {
          await fillAutopilotKickoff()
          prompt = textarea.value.trim()
        } catch (err) {
          if (feedbackEl) {
            feedbackEl.textContent = `autopilot load failed: ${err.message}`
            feedbackEl.className = 'dispatch-prompt-feedback error'
          }
          return
        }
      }

      if (!prompt) {
        if (feedbackEl) {
          // A goal field (proxy-gated) means either a prompt or a goal is a
          // valid input, so say so rather than naming only the prompt.
          feedbackEl.textContent = goalInput ? 'enter a prompt or a goal' : 'prompt is empty'
          feedbackEl.className = 'dispatch-prompt-feedback error'
          setTimeout(() => { feedbackEl.textContent = '' }, 1500)
        }
        return
      }

      const target = btn.dataset.target || 'cli'
      // A loaded Autopilot kickoff sets these; hand-typed prompts leave them undefined.
      const kind = textarea.dataset.kind || undefined
      const promptName = textarea.dataset.promptName || undefined
      await dispatchPageCustomPrompt({ urlKey, prompt, target, kind, promptName, btn, textarea, feedbackEl, recentsContainer, execScope: execContainer, presetScope: presetContainer })
      return
    }

    // LIN-1011: favourite ⭐ toggle on a recent item. Matched BEFORE the parent
    // recent-item refill so a star click toggles the favourite instead of
    // refilling the textarea. Toggle by current state, then re-render both lists.
    const star = e.target.closest('.queue-recent-star')
    if (star) {
      e.preventDefault()
      e.stopPropagation()
      const prompt = star.dataset.prompt
      if (prompt) {
        const isFav = star.classList.contains('is-favorite')
        try {
          await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/favorite-prompts`, {
            method: isFav ? 'DELETE' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt }),
            on401: false
          })
        } catch (err) {
          // Best-effort; a failed toggle just leaves the lists as they were.
        }
        await refreshDispatchPromptLists(favoritesContainer, recentsContainer, urlKey)
      }
      return
    }

    // LIN-1011: ✕ un-star on a favourite item. Matched BEFORE the parent
    // favourite-item refill so a remove click doesn't also refill the textarea.
    const favRemove = e.target.closest('.queue-favorite-remove')
    if (favRemove) {
      e.preventDefault()
      e.stopPropagation()
      const prompt = favRemove.dataset.prompt
      if (prompt) {
        try {
          await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/favorite-prompts`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ prompt }),
            on401: false
          })
        } catch (err) {
          // Best-effort
        }
        await refreshDispatchPromptLists(favoritesContainer, recentsContainer, urlKey)
      }
      return
    }

    // LIN-1011: clicking a favourite refills the textarea (same as a recent
    // item). Setting `.value` from code does NOT fire the `input` listener, so
    // the Autopilot metadata must be stripped here explicitly — otherwise a
    // refilled ordinary prompt inherits kind=autopilot (LIN-3079 D1).
    const favItem = e.target.closest('.dispatch-favorites-container .queue-favorite-item')
    if (favItem) {
      e.preventDefault()
      const prompt = favItem.dataset.prompt
      if (prompt) {
        textarea.value = prompt
        delete textarea.dataset.kind
        delete textarea.dataset.promptName
        textarea.focus()
      }
      return
    }

    // Handle recent prompt clicks. Same as the favourite refill: setting
    // `.value` from code skips the `input` listener, so strip the Autopilot
    // metadata explicitly (LIN-3079 D1).
    const item = e.target.closest('.dispatch-recents-container .queue-recent-item')
    if (item) {
      e.preventDefault()
      const prompt = item.dataset.prompt
      if (prompt) {
        textarea.value = prompt
        delete textarea.dataset.kind
        delete textarea.dataset.promptName
        textarea.focus()
      }
    }
  })
}

/**
 * Initialize the Dispatch options disclosure on the dispatch page.
 *
 * Mirrors the navbar disclosure convention (state owned by the trigger via
 * aria-expanded + a .hidden panel; close on outside-click and Esc) but is
 * self-contained — it does not touch the delegated .dispatch-prompt-send
 * handler in initDispatchPagePrompt().
 *
 * Note: the panel sits inside .dispatch-section, which owns the delegated send
 * handler, so we must NOT stopPropagation on panel clicks (that would prevent
 * the send handler from firing). Instead, the outside-click listener uses a
 * contains() guard to leave in-panel clicks alone.
 */
function initDispatchToggle() {
  const toggle = document.querySelector('.dispatch-toggle')
  const panel = document.getElementById('dispatch-options')
  if (!toggle || !panel) return

  const isOpen = () => toggle.getAttribute('aria-expanded') === 'true'

  function closePanel() {
    toggle.setAttribute('aria-expanded', 'false')
    panel.classList.add('hidden')
  }

  function openPanel() {
    toggle.setAttribute('aria-expanded', 'true')
    panel.classList.remove('hidden')
  }

  toggle.addEventListener('click', () => {
    if (isOpen()) closePanel()
    else openPanel()
  })

  // Close on outside-click. Guard with contains() rather than stopPropagation
  // so clicks on option buttons still reach the delegated send handler.
  document.addEventListener('click', (e) => {
    if (!isOpen()) return
    if (toggle.contains(e.target) || panel.contains(e.target)) return
    closePanel()
  })

  // Close on Esc and return focus to the trigger.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) {
      closePanel()
      toggle.focus()
    }
  })
}

// =============================================================================
// Queue List
// =============================================================================

/**
 * Fetch and render the queue list
 */
async function refreshQueueList(urlKey) {
  const container = document.querySelector('.queue-list')
  if (!container) return

  try {
    // on401:false — this 3s poll surfaces failure inline (empty state below);
    // a transient 401 must not bounce the page to /logout mid-poll.
    const { items } = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch`, { on401: false })
    renderDispatchQueueList(container, items, urlKey)
  } catch (e) {
    console.error('Failed to load queue items:', e)
    container.innerHTML = '<div class="queue-list-empty">Failed to load queue</div>'
  }
}

/**
 * Render queue items in the list section
 */
function renderDispatchQueueList(container, items, urlKey) {
  if (items.length === 0) {
    container.innerHTML = '<div class="queue-list-empty">Queue is empty</div>'
    return
  }

  // Shared row markup (LIN-1244): identical `.queue-item*` rows to the nav-badge
  // popover (app.js) via window.renderQueueRow, so the twins stay in lockstep.
  // `card:true` keeps the /dispatch list's `.card` wrapper.
  container.innerHTML = items.map(item => window.renderQueueRow(item, urlKey, { card: true })).join('')
}

/**
 * Remove a queue item from the dispatch page queue list
 */
async function removeQueueListItem(urlKey, itemId) {
  if (!itemId || !UUID_DISPATCH_REGEX.test(itemId)) {
    console.error('Invalid itemId format')
    return
  }

  try {
    // toastOnError:true + default on401 — mirrors the dashboard's removeQueueItem
    // (app.js); a removal that previously only console.error'd now surfaces.
    await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      toastOnError: true
    })

    // Remove item from DOM
    document.querySelector(`.queue-list .queue-item[data-item-id="${itemId}"]`)?.remove()

    // Update badge
    if (typeof updateQueueBadge === 'function') updateQueueBadge(urlKey)

    // Check if queue is now empty
    const container = document.querySelector('.queue-list')
    if (container && container.querySelectorAll('.queue-item').length === 0) {
      container.innerHTML = '<div class="queue-list-empty">Queue is empty</div>'
    }
  } catch (e) {
    console.error('Failed to remove queue item:', e)
  }
}

/**
 * Initialize queue list with auto-refresh
 */
function initQueueList() {
  const container = document.querySelector('.queue-list')
  if (!container) return

  const urlKey = container.dataset.urlKey
  refreshQueueList(urlKey)

  // Start polling for queue updates
  queueListPollId = setInterval(() => {
    if (!document.hidden) {
      refreshQueueList(urlKey)
    }
  }, QUEUE_LIST_POLL_MS)

  // Handle remove button clicks (delegated)
  container.addEventListener('click', async (e) => {
    const removeBtn = e.target.closest('.queue-item-remove')
    if (!removeBtn) return

    e.preventDefault()
    e.stopPropagation()

    const itemId = removeBtn.dataset.itemId
    const itemUrlKey = removeBtn.dataset.urlKey
    await removeQueueListItem(itemUrlKey, itemId)
  })
}

// =============================================================================
// Workspace Halt (LIN-2994 Surface 4 / LIN-3026)
//
// Decision-4 best-effort surface: this is a REQUEST only. The runner honours a
// stored halt (LIN-2995, `lib/runner-kit/runner.mjs` `haltAction`) but only on
// its next poll, so the status copy always says "requested", never
// "paused"/"stopped". Its own small client-side read; no server-render-path
// involvement (server.js is untouched).
// =============================================================================

// The degraded-mode disclosure has exactly one source: the server-rendered
// `.halt-disclaimer` (lib/render-dispatch.js). Every client-side failure
// state reads that node's own markup rather than keeping a second literal
// here, so the two can never drift (close-out L1) — an operator sees
// identical wording whether the page loaded fine or is failing to load.
function haltDisclosureHtml() {
  const disclaimerEl = document.querySelector('.halt-disclaimer')
  return disclaimerEl ? disclaimerEl.innerHTML : ''
}

// The same disclosure as plain text, for toasts (which render text only).
function haltDisclosureText() {
  const disclaimerEl = document.querySelector('.halt-disclaimer')
  return disclaimerEl ? disclaimerEl.textContent : ''
}

// LIN-3687 (carries LIN-3684): explicit label per HALT_MODES value (pinned by
// tests/unit/dispatch-feedback-entries.test.js); unknown modes show the
// capitalised raw mode rather than silently reading as "Pause".
const HALT_MODE_LABELS = { pause: 'Pause', stop: 'Stop' }

/**
 * Builds the requested-not-effective status line for a halt object (or the
 * unset state). Never renders "paused"/"stopped", and drops the "by <who>"
 * clause entirely when `setBy` is null rather than rendering "by null".
 */
function formatHaltStatusHtml(halt) {
  if (!halt) return 'No halt requested.'
  const mode = String(halt.mode)
  const verb = HALT_MODE_LABELS[mode] || mode.charAt(0).toUpperCase() + mode.slice(1)
  const time = escapeHtml(new Date(halt.setAt).toLocaleString())
  const by = halt.setBy ? ` by ${escapeHtml(halt.setBy)}` : ''
  return `${escapeHtml(verb)} requested — ${time}${by}. The runner applies it on its next poll.`
}

function renderHaltStatus(halt) {
  haltLastKnown = halt
  const statusEl = document.querySelector('.halt-status')
  if (statusEl) statusEl.innerHTML = formatHaltStatusHtml(halt)
}

function renderHaltFailure(actionLabel) {
  const statusEl = document.querySelector('.halt-status')
  if (!statusEl) return
  const failure = `${actionLabel} ${haltDisclosureHtml()}`
  statusEl.innerHTML = haltLastKnown === undefined
    ? failure
    : `Last known: ${formatHaltStatusHtml(haltLastKnown)}<br>${failure}`
}

function toastHaltFailure(message) {
  toast(`${message} ${haltDisclosureText()}`, { type: 'error', duration: 10000 })
}

async function refreshHaltStatus(urlKey) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HALT_READ_TIMEOUT_MS)
  try {
    const { halt } = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/halt`, { on401: false, signal: controller.signal })
    renderHaltStatus(halt)
  } catch (e) {
    console.error('Failed to load workspace halt:', e)
    renderHaltFailure('Failed to load halt status.')
  } finally {
    clearTimeout(timer)
  }
}

async function requestWorkspaceHalt(urlKey, mode) {
  try {
    const { halt } = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/halt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
      on401: false
    })
    // Render straight from the write response — no extra GET round-trip.
    renderHaltStatus(halt)
  } catch (e) {
    console.error('Failed to request workspace halt:', e)
    renderHaltFailure(`Failed to request ${mode}.`)
    toastHaltFailure(`Failed to request ${mode}: ${e.message}.`)
  }
}

async function resumeWorkspaceHalt(urlKey) {
  try {
    await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/halt`, { method: 'DELETE', on401: false })
    renderHaltStatus(null)
  } catch (e) {
    console.error('Failed to resume workspace:', e)
    renderHaltFailure('Failed to resume.')
    toastHaltFailure(`Failed to resume: ${e.message}.`)
  }
}

/**
 * Initialize the Workspace Halt section: its own small read, a slow periodic
 * refresh (document.hidden skip, cleared in the shared beforeunload handler
 * alongside the queue timer), and the Pause/Stop/Resume controls.
 */
function initWorkspaceHalt() {
  const statusEl = document.querySelector('.halt-status')
  if (!statusEl) return

  const urlKey = statusEl.dataset.urlKey
  refreshHaltStatus(urlKey)

  haltPollId = setInterval(() => {
    if (!document.hidden) {
      refreshHaltStatus(urlKey)
    }
  }, HALT_POLL_MS)

  // The halt controls are `type="button"`, never `type="submit"` — this
  // `<form>` never fires a submit event, so it cannot be picked up by
  // #create-token-form's id-scoped submit handler (or any other form's).
  // Click delegation only, matching the queue list's remove-button pattern.
  // LIN-3889: the form and its buttons are found by data attributes (`data-halt-form`,
  // `data-halt-mode`), not the button style classes, so the button look can move. A member's
  // page has no halt form, so `form` is null there and no listener is registered (LIN-3849).
  const form = document.querySelector('[data-halt-form]')
  if (form) {
    form.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-halt-mode]')
      if (!btn) return
      e.preventDefault()

      if (btn.dataset.haltMode === 'pause') {
        await requestWorkspaceHalt(urlKey, 'pause')
      } else if (btn.dataset.haltMode === 'stop') {
        await requestWorkspaceHalt(urlKey, 'stop')
      } else if (btn.dataset.haltMode === 'resume') {
        await resumeWorkspaceHalt(urlKey)
      }
    })
  }
}

// =============================================================================
// Token Management (minting only: the key list and revoke live in Settings › Agent access)
// =============================================================================

/**
 * LIN-3618: a token's expiry as list/modal text. Null or absent `expiresAt` is a
 * token with no expiry (every legacy row); `now` is injectable for tests.
 */
function formatDispatchTokenExpiry(expiresAt, now = new Date()) {
  if (!expiresAt) return 'never expires'
  const when = new Date(expiresAt)
  return `${when.getTime() > now.getTime() ? 'expires' : 'expired'} ${when.toLocaleDateString()}`
}

/**
 * Create a new dispatch token
 */
async function createDispatchToken(urlKey, label) {
  const submitBtn = document.querySelector('#create-token-form button[type="submit"]')
  const originalText = submitBtn?.textContent

  try {
    if (submitBtn) submitBtn.textContent = 'creating...'

    // on401:false — keep the existing throw→catch→toast path (no redirect) so
    // the button-text reset in `finally` still runs.
    const { token, expiresAt } = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
      on401: false
    })

    // Show token in modal (one-time display)
    showDispatchTokenModal(token, expiresAt)
  } catch (e) {
    console.error('Failed to create token:', e)
    toast('Failed to create token: ' + e.message, { type: 'error' })
  } finally {
    if (submitBtn) submitBtn.textContent = originalText
  }
}

/**
 * LIN-3618: the mint modal's body, pure so it can run under test. Shows the
 * token's expiry ("expires <date>" / "never expires") beside the one-time token.
 * `now` is injectable for tests, as in formatDispatchTokenExpiry (LIN-3949).
 */
function dispatchTokenModalBody(token, expiresAt, now = new Date()) {
  return `
    <p>Copy this token now - it won't be shown again:</p>
    <div class="token-display">
      <span class="token-value">${escapeHtml(token)}</span>
      <button class="token-copy-btn">copy</button>
    </div>
    <div class="token-usage-hint">
      This token ${formatDispatchTokenExpiry(expiresAt, now)}.<br>
      Use in Authorization header:<br>
      <code>Authorization: Bearer &lt;token&gt;</code>
    </div>
  `
}

/**
 * Show modal with newly created token (one-time display)
 */
function showDispatchTokenModal(token, expiresAt) {
  const bodyHtml = dispatchTokenModalBody(token, expiresAt)

  const { modal } = showModal({ className: 'token-modal', title: 'Token Created', bodyHtml })

  const copyBtn = modal.querySelector('.token-copy-btn')
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(token)
      copyBtn.textContent = 'copied!'
      setTimeout(() => { copyBtn.textContent = 'copy' }, 1500)
    } catch (e) {
      console.error('Failed to copy:', e)
      copyBtn.textContent = 'failed'
      setTimeout(() => { copyBtn.textContent = 'copy' }, 1500)
    }
  })
}

/**
 * Initialize token management on dispatch page
 */
function initDispatchTokenManagement() {
  const createForm = document.getElementById('create-token-form')
  if (!createForm) return

  const urlKey = createForm.dataset.urlKey

  // Handle create form submission
  createForm.addEventListener('submit', async (e) => {
    e.preventDefault()
    const label = createForm.label.value.trim() || 'default'
    await createDispatchToken(urlKey, label)
    createForm.reset()
  })
}

// =============================================================================
// Dispatch History
// =============================================================================

/**
 * Format a relative time string for dispatch history.
 * Repointed onto the canonical window.relativeTime (LIN-539); the old 30-day
 * cap converged to canon — no UX reason to retain it on this surface.
 */
function formatDispatchTime(dateStr) {
  return window.relativeTime(dateStr)
}

/**
 * Load and display dispatch history
 */
async function loadDispatchHistory(urlKey, offset) {
  const historyEl = document.querySelector('.history-list')
  if (!historyEl) return

  try {
    // on401:false — best-effort list load; failure surfaces on the inline empty
    // state below rather than redirecting.
    const { items, total } = await api(`/workspace/${encodeURIComponent(urlKey)}/api/dispatch/history?offset=${offset}`, { on401: false })
    renderDispatchHistoryList(historyEl, items, total, offset, urlKey)
    // LIN-4560: follow the rows still running (one shared follower; a later load only nudges it).
    if (liveHistoryIds().length) followLiveHistory(urlKey)
  } catch (e) {
    console.error('Failed to load history:', e)
    historyEl.innerHTML = '<div class="history-list-empty">Failed to load history</div>'
  }
}

/**
 * A history row's transcript (LIN-4560): the row's feedback, which the history read sends as the server's transcript
 * entries (lib/dispatch-transcript.js: masked, with blocked/waiting/quiet decided there), drawn by the one transcript
 * look (lib/transcript.js), the same the run page draws. It retired `renderFeedbackEntries`, this page's own tree of
 * escaped lines. Kept from it: the stored order, a decision-lifecycle stamp never drawn (the server marks it quiet,
 * LIN-2205/LIN-3037), a link only for an http(s) URL with its label or "link", nothing drawn when nothing is said. A
 * child agent's words are now its own thread, never the run's lines (finding-6ea68b77). `live` is the row still running
 * (outcome `taken`), so only then does its newest own bubble carry the in-progress pill. '' when nothing is drawn.
 */
function historyTranscriptHtml(feedback, live) {
  const items = transcriptItemsHtml(feedback, live)
  return items ? `<ul class="sess-run-tx chat-thread" data-testid="history-transcript">${items}</ul>` : ''
}

// Live history transcripts (LIN-4560): a row still running (outcome `taken`, `data-live`) is followed through the same
// shared follower the run page uses (public/transcript-live.js), keyed on its dispatch row id (`data-row-id`), so its new
// words appear without the refresh button and without losing the reader's scroll or opened threads. A row with no words
// yet gets its list on its first entry. The follower reads the rows from the page each round, so a page loaded by "show
// more" or the refresh button is followed too.
let historyFollower = null

// The history rows are the list's own children, never a look-alike inside a transcript message (a message may carry
// class and data attributes through the sanitizer; LIN-3385's rule).
function historyRows() {
  const list = document.querySelector('.history-list')
  return list ? [...list.children].filter((el) => el.classList.contains('history-item') && el.hasAttribute('data-row-id')) : []
}

function liveHistoryIds() {
  return historyRows().filter((el) => el.getAttribute('data-live') === 'true').map((el) => el.getAttribute('data-row-id'))
}

/**
 * The outcome pill's markup for one row (the one place the history list draws it, LIN-2122). With the step view
 * (LIN-4620: `stepState`, the step as shown in its run, and `stepWords`, its STATE_WORDS word sent by the server) the
 * look and the label are the step's; a server that predates it answers only the outcome word, which draws as before.
 * `status-<outcome>` and the row's `data-status` stay the outcome word (the E2E and semantic hooks).
 */
function historyStatusPillHtml(outcome, view = {}) {
  const pill = view.stepState ? historyStatePill(view.stepState, outcome) : historyOutcomePill(outcome)
  const label = view.stepState && view.stepWords ? view.stepWords : outcome
  const stateClass = pill.state ? ` status-pill--${pill.state}` : ''
  const charHtml = pill.char ? `<span class="status-pill__char">${pill.char}</span>` : ''
  return `<span class="history-status status-pill${stateClass} status-${escapeHtml(outcome)}" data-step-state="${escapeHtml(view.stepState || '')}">`
    + `${charHtml}<span class="status-pill__label">${escapeHtml(label)}</span></span>`
}

/**
 * The pill for a step state (LIN-4620). A stopped step keeps its outcome's look (aborted and cancelled red, closed
 * slate, expired dim); a step shown stopped while its own word still reads running (a quiet worker under a finished
 * run) takes the closed look, so a finished run shows nothing as working.
 */
function historyStatePill(stepState, outcome) {
  const STATES = {
    queued: { state: 'todo', char: '\u25cb' },
    working: { state: 'in-progress', char: '\u25d0' },
    parked: { state: 'in-progress', char: '\u25d0' },
    waiting: { state: 'in-progress', char: '\u2298' },
    done: historyOutcomePill('done'),
    failed: historyOutcomePill('failed')
  }
  if (stepState === 'stopped') return historyOutcomePill(outcome === 'taken' || outcome === 'blocked' ? 'closed' : outcome)
  return Object.hasOwn(STATES, stepState) ? STATES[stepState] : historyOutcomePill(outcome)
}

/** Is this row still running? Its step state when the server sent one (LIN-4620), else its outcome word. */
function historyRowLive(outcome, stepState) {
  return stepState ? (stepState === 'working' || stepState === 'parked') : outcome === 'taken'
}

// A row that finished while the page was open settles whole (LIN-2546): its outcome pill becomes the finished run's
// word (`row.status`, the wire status) and it stops reading as live, so no in-progress marker is left on it.
function settleHistoryRow(item, status, view = {}) {
  item.setAttribute('data-live', 'false')
  item.setAttribute('data-status', status)
  const pill = [...item.children].find((el) => el.classList.contains('history-status'))
  if (!pill) return
  const holder = document.createElement('span')
  holder.innerHTML = historyStatusPillHtml(status, view)
  if (holder.firstChild) item.replaceChild(holder.firstChild, pill)
}

function applyLiveHistoryRow(row) {
  const item = historyRows().find((el) => el.getAttribute('data-row-id') === row.id)
  if (!item) return
  if (!row.live && row.status && item.getAttribute('data-live') === 'true') settleHistoryRow(item, row.status, { stepState: row.stepState, stepWords: row.stepWords })
  const info = [...item.children].find((el) => el.classList.contains('history-info')) || item
  let list = [...info.children].find((el) => el.getAttribute('data-testid') === 'history-transcript')
  // A row with no words yet gets no list: an empty transcript is not drawn.
  if (!list && !(row.entries && row.entries.length)) return
  if (!list) {
    list = document.createElement('ul')
    list.className = 'sess-run-tx chat-thread'
    list.setAttribute('data-testid', 'history-transcript')
    list.hidden = true
    info.appendChild(list)
  }
  redrawTranscript(list, row.entries, row.live)
}

function followLiveHistory(urlKey) {
  if (!historyFollower) {
    historyFollower = createTranscriptFollower({
      urlKey,
      liveIds: liveHistoryIds,
      drawnCount: (id) => {
        const item = historyRows().find((el) => el.getAttribute('data-row-id') === id)
        return item ? Number(item.getAttribute('data-drawn')) : -1
      },
      apply: applyLiveHistoryRow,
      fetchJson: (url) => api(url, { on401: false })
    })
    historyFollower.start()
  } else {
    historyFollower.poke()
  }
}

/**
 * The pill for one history row's outcome word (LIN-2122). `outcome` is the word the proxy
 * list reports for the same dispatch. Only `done` is the green success state; `taken` is
 * still running or unresolved, so it is in-progress and never green; a failed, aborted or
 * cancelled run is red. The other words each get their own non-green look and show their
 * own word. An unknown word is neutral (no state colour, no glyph) and shows its word,
 * never the `expired` look. Pure: the caller escapes the label.
 *
 * @param {string} outcome
 * @returns {{state: string, char: string}}  `state` '' means the neutral pill
 */
function historyOutcomePill(outcome) {
  const PILLS = {
    done: { state: 'done', char: '\u2713' }, //        \u2713 green: the only success state
    taken: { state: 'in-progress', char: '\u25d0' }, // \u25d0 amber: running or unresolved
    failed: { state: 'failed', char: '\u2715' }, //    \u2715 red
    aborted: { state: 'failed', char: '\u2715' }, //   \u2715 red
    cancelled: { state: 'failed', char: '\u2715' }, // \u2715 red
    blocked: { state: 'in-progress', char: '\u2298' }, // \u2298 amber, held rather than running
    skipped: { state: 'todo', char: '\u25cb' }, //     \u25cb dim
    closed: { state: 'backlog', char: '\u25cc' }, //   \u25cc slate
    expired: { state: 'todo', char: '\u2298' } //      \u2298 dim
  }
  // An own-property check, so a word like `constructor` is unknown, not a prototype member.
  return Object.hasOwn(PILLS, outcome) ? PILLS[outcome] : { state: '', char: '' }
}

function renderDispatchHistoryList(container, items, total, offset, urlKey) {
  if (items.length === 0 && offset === 0) {
    container.innerHTML = '<div class="history-list-empty">No dispatch history yet</div>'
    return
  }

  const itemsHtml = items.map(item => {
    // LIN-2122: the page shows the outcome word, not the stored `status` (always `taken`
    // for an archived row). A server that predates `outcome` answers only `status`.
    const outcome = item.outcome || item.status
    // Canonical `.status-pill` markup, hand-mirrored from the server helper
    // lib/components/status-pill.js \u2014 the shared contract is the global CSS
    // class API, which cards can't reach client-side. `history-status` and
    // `status-<outcome>` ride alongside as the existing E2E + semantic hooks.
    // LIN-4620: the step view (`stepState`, `stepWords`) decides the pill and whether the row is live.
    const view = { stepState: item.stepState, stepWords: item.stepWords }
    const live = historyRowLive(outcome, item.stepState)
    const statusPillHtml = historyStatusPillHtml(outcome, view)
    const issueHtml = item.issueIdentifier
      ? (item.issueUrl
        ? ` <a class="history-issue" href="${escapeHtml(item.issueUrl)}" target="_blank">${escapeHtml(item.issueIdentifier)}</a>`
        : ` <span class="history-issue">${escapeHtml(item.issueIdentifier)}</span>`)
      : ''
    // LIN-3331: an adjacent in-Harbour link to the task page, with the issue's
    // source (projected by lib/dispatch-store.js `_formatHistoryItem`).
    const taskHref = window.taskPageHref({
      urlKey,
      identifier: item.issueIdentifier,
      source: item.issueSource
    })
    const taskPageHtml = taskHref
      ? ` <a class="history-task-page task-page-link" data-testid="history-task-page-link" href="${escapeHtml(taskHref)}">task page ↗</a>`
      : ''

    const dispatched = formatDispatchTime(item.dispatchedAt)
    const resolved = formatDispatchTime(item.resolvedAt)
    const tokenInfo = item.takenByTokenLabel ? ` \u00b7 by ${escapeHtml(item.takenByTokenLabel)}` : ''
    const repoInfo = item.repo ? ` \u00b7 ${escapeHtml(item.repo)}` : ''
    // Display 'local' API value as user-facing 'harbour' label
    const targetDisplay = item.target === 'local' ? 'harbour' : item.target
    const targetInfo = targetDisplay ? ` \u00b7 ${escapeHtml(targetDisplay)}` : ''
    const hasPrompt = item.prompt && item.prompt.trim()
    const hasFeedback = item.feedback && item.feedback.length > 0
    const expandableClass = hasPrompt ? ' expandable' : ''
    const promptHtml = hasPrompt
      ? `<div class="history-prompt">${formatPromptHtml(item.prompt)}</div>`
      : ''
    const feedbackHtml = hasFeedback ? historyTranscriptHtml(item.feedback, live) : ''

    return `
      <div class="history-item${expandableClass}" data-status="${escapeHtml(outcome)}" data-row-id="${escapeHtml(item.id || '')}" data-live="${live}" data-drawn="${(item.feedback || []).length}">
        ${statusPillHtml}
        <div class="history-info">
          <span class="history-name">${escapeHtml(item.promptName || 'Prompt')}</span>${issueHtml}${taskPageHtml}
          <div class="history-meta">dispatched ${dispatched} \u00b7 resolved ${resolved}${tokenInfo}${repoInfo}${targetInfo}</div>${promptHtml}${feedbackHtml}
        </div>
      </div>`
  }).join('')

  // If appending (offset > 0), insert before the show-more button
  if (offset > 0) {
    const btn = container.querySelector('.history-show-more')
    if (btn) btn.remove()
    container.insertAdjacentHTML('beforeend', itemsHtml)
  } else {
    container.innerHTML = itemsHtml
  }

  // Show "show more" button if there are more items
  const loaded = offset + items.length
  if (loaded < total) {
    const showMoreBtn = document.createElement('button')
    showMoreBtn.className = 'history-show-more'
    showMoreBtn.textContent = `show more (${loaded}/${total})`
    showMoreBtn.addEventListener('click', () => loadDispatchHistory(urlKey, loaded))
    container.appendChild(showMoreBtn)
  }
}

/**
 * Initialize dispatch history on dispatch page
 */
function initDispatchHistory() {
  const historyEl = document.querySelector('.history-list')
  if (!historyEl) return

  const urlKey = historyEl.dataset.urlKey
  loadDispatchHistory(urlKey, 0)

  // Set up refresh button
  const refreshBtn = document.querySelector('.history-refresh')
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => {
      refreshBtn.textContent = 'refreshing...'
      refreshBtn.disabled = true
      loadDispatchHistory(urlKey, 0).finally(() => {
        refreshBtn.textContent = 'refresh'
        refreshBtn.disabled = false
      })
    })
  }

  // Delegated click handler for expanding history items
  historyEl.addEventListener('click', (e) => {
    // Don't toggle when clicking links, or a child agent's thread (its <summary> opens it; LIN-4560)
    if (e.target.closest('a, .sess-agent-thread')) return

    const item = e.target.closest('.history-item.expandable')
    if (item) {
      item.classList.toggle('expanded')
    }
  })
}

// =============================================================================
// Cleanup
// =============================================================================

window.addEventListener('beforeunload', () => {
  if (queueListPollId) {
    clearInterval(queueListPollId)
    queueListPollId = null
  }
  if (haltPollId) {
    clearInterval(haltPollId)
    haltPollId = null
  }
})

// =============================================================================
// Initialization
// =============================================================================

document.addEventListener('DOMContentLoaded', () => {
  initDispatchPagePrompt()
  initDispatchToggle()
  initWorkspaceHalt()
  initQueueList()
  initDispatchTokenManagement()
  initDispatchHistory()
})

// Test seams (LIN-4560): the functions the suites drive. Nothing in the page reads these.
export {
  HALT_MODE_LABELS, formatHaltStatusHtml, formatDispatchTokenExpiry, dispatchTokenModalBody,
  historyTranscriptHtml, historyOutcomePill, historyStatePill, historyRowLive, renderDispatchHistoryList, applyLiveHistoryRow, liveHistoryIds
}
