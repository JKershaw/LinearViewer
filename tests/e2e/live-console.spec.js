// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js';
import { SELECTORS } from '../helpers.js';
import { sweepFixedOverlaps, describeHits, expectSweepNotVacuous } from '../fixed-overlay-sweep.js';
import { seedWorkspaceOwnership } from '../fixtures/workspace-ownership.js';

// Experimental Live Console — an ambient, generation-free feed of the whole
// swarm working (LIN-1436). Seeds via /test/set-session (the test-token
// workspace); the page fetches no provider data and the events endpoint reads
// the agent-status store (empty in a fresh test workspace → the empty feed).

let URL_KEY;
let PAGE_URL;
let SETTINGS_URL;
let EVENTS_API;

const featuresParam = (obj) => `features=${encodeURIComponent(JSON.stringify(obj))}`;

// Lanes now derive from RUNNING dispatch loops too, and those persist in the dev
// store across tests/runs — so a clean slate must clear dispatch state as well as
// the agent-status log (clearing agent-status alone leaves running loops behind).
async function clearFeed(page, key) {
  await page.request.get(`/test/clear-agent-status?urlKey=${key}`);
  await page.request.get(`/test/clear-dispatch-queue?urlKey=${key}`);
  await page.request.get(`/test/clear-dispatch-history?urlKey=${key}`);
  // LIN-1588: lane credential state reads the proxy-event audit rows, which
  // persist in the dev store the same way dispatch state does.
  await page.request.get(`/test/clear-proxy-events?urlKey=${key}`);
}

// LIN-4035: the activity section starts collapsed. A spec that reads the stream opens it
// through the same remembered choice a viewer's browser would hold. Call it before the
// first navigation to the page; the init script applies to every page load after it.
async function openActivity(page) {
  await page.addInitScript(() => { try { window.localStorage.setItem('live-console-activity', 'open'); } catch (_) {} });
}

// LIN-1588: drive a RUNNING loop that carries a credential identity.
// `/test/seed-agent-status` forwards tokenId/tokenLabel (widened for this
// ticket), and the loop reconstruction lifts them onto the loop as
// agentTokenId/agentTokenLabel — the only way an E2E can produce a non-null
// agentTokenId, since NODE_ENV=test short-circuits the real 503 path.
async function seedRunningLoopWithToken(page, key, { task, tokenId = null, tokenLabel = null, issueTitle = `${task} worker` }) {
  const worker = await page.request.post(`/workspace/${key}/api/dispatch`, {
    data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: task, issueTitle, target: 'cli' },
  });
  expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
  const workerId = (await worker.json()).item.id;
  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${key}`)).json();
  await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
  // `dispatchId` is load-bearing, not decoration: claiming the item stamps
  // `resolvedAt`, which closes the loop's window — so a status row seeded after
  // the take can only attach via the matcher's EXACT dispatchId branch.
  await page.request.post('/test/seed-agent-status', {
    data: { urlKey: key, taskIdentifier: task, action: 'implementation', status: 'in_progress', summary: `working ${task}`, tokenId, tokenLabel, dispatchId: workerId },
  });
  return workerId;
}

// Dispatch a worker, claim it, then post a terminal feedback marker so the
// loop reconstructs with a `terminalStatus`/`terminalCompletedAt` — a DONE or
// FAILED timeline run. `dispatchedAt` is always "now" (no test seam backdates
// it), so this can only produce runs well inside the live 24h window; the
// clipped-start (dispatch predates the window) and truncation-cap paths are
// unit-tested instead (tests/unit/live-console-timeline.test.js), where `now`
// is injected and arbitrary timestamps are cheap.
async function seedTerminalWorker(page, key, { task, message }) {
  const worker = await page.request.post(`/workspace/${key}/api/dispatch`, {
    data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: task, issueTitle: `${task} worker`, target: 'cli' },
  });
  expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
  const workerId = (await worker.json()).item.id;
  const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner-${task}&urlKey=${key}`)).json();
  await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
  await page.request.post(`/api/dispatch/feedback/${workerId}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    data: { message },
  });
  return workerId;
}

// A CSS color token (e.g. `--red`) resolved to the browser's computed rgb()
// form, so it can be compared against an element's computed background-color
// without hardcoding either side's exact string format.
async function resolveColorToken(page, token) {
  return page.evaluate((varName) => {
    const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    const probe = document.createElement('div');
    probe.style.color = value;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    return rgb;
  }, token);
}

// LIN-1743 (Phase 2) gesture helpers — real DOM events dispatched on the
// timeline viewport, not reaching into module-private state. Touch/TouchEvent
// constructors work in this project's bundled Chromium regardless of a
// `hasTouch` context, so pinch/pan are exercised as genuine touch sequences.
async function wheelZoom(page, selector, { deltaY, ctrlKey = true }) {
  await page.locator(selector).evaluate((el, opts) => {
    const rect = el.getBoundingClientRect();
    el.dispatchEvent(new WheelEvent('wheel', {
      deltaY: opts.deltaY, ctrlKey: opts.ctrlKey, bubbles: true, cancelable: true,
      clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    }));
  }, { deltaY, ctrlKey });
}

async function pinch(page, selector, { startSpread, endSpread }) {
  await page.locator(selector).evaluate((el, opts) => {
    const rect = el.getBoundingClientRect();
    const midX = rect.left + rect.width / 2;
    const midY = rect.top + rect.height / 2;
    const touchesAt = (spread) => [
      new Touch({ identifier: 1, target: el, clientX: midX - spread / 2, clientY: midY }),
      new Touch({ identifier: 2, target: el, clientX: midX + spread / 2, clientY: midY }),
    ];
    el.dispatchEvent(new TouchEvent('touchstart', { touches: touchesAt(opts.startSpread), bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchmove', { touches: touchesAt(opts.endSpread), bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], bubbles: true, cancelable: true }));
  }, { startSpread, endSpread });
}

async function dragPan(page, selector, { startX, dx }) {
  await page.locator(selector).evaluate((el, opts) => {
    const rect = el.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    const touchAt = (x) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
    el.dispatchEvent(new TouchEvent('touchstart', { touches: [touchAt(opts.startX)], bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchmove', { touches: [touchAt(opts.startX + opts.dx)], bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], bubbles: true, cancelable: true }));
  }, { startX, dx });
}

// A vertical-dominant one-finger drag (F3): unlike native touch input, a
// synthetic TouchEvent never drives the browser's own scrolling regardless of
// `touch-action` — but that's exactly why it still proves this fix. F3's fix
// is plain JS (`els.timeline.scrollTop` / `window.scrollBy`) reacting to the
// touchmove handler's OWN axis-lock + delta math, not native touch-scroll, so
// a synthetic event exercises the real code path end to end.
async function dragPanVertical(page, selector, { startY, dy }) {
  await page.locator(selector).evaluate((el, opts) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const touchAt = (y) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
    el.dispatchEvent(new TouchEvent('touchstart', { touches: [touchAt(opts.startY)], bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchmove', { touches: [touchAt(opts.startY + opts.dy)], bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], bubbles: true, cancelable: true }));
  }, { startY, dy });
}

// The viewport's own current { start, end } window (public/live-console.js's
// syncTimelineWindowAttrs), in epoch ms. A seeded run in these specs is only
// ever a second or two old, which sits under updateTimelineBarNode's MIN_W
// visibility floor at EVERY span the presets/gestures can reach — its bar's
// own rendered geometry is therefore useless for telling spans apart. The
// window bounds are the real, floor-free signal these tests need.
async function timelineWindow(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="live-console-timeline"]');
    return { start: Number(el.dataset.windowStart), end: Number(el.dataset.windowEnd) };
  });
}

// Seed the audit rows Beat 1's predicate folds into `credential_dead`: within
// the window, a token needs BOTH an exactly-`token_ownerless` note AND a
// success (<400). Anything less is not a death, by design.
async function seedDeadCredential(page, key, tokenId) {
  await page.request.get(`/test/seed-proxy-event?urlKey=${key}&tokenId=${tokenId}&status=503&note=token_ownerless&endpoint=/api/proxy/issues`);
  await page.request.get(`/test/seed-proxy-event?urlKey=${key}&tokenId=${tokenId}&status=201&endpoint=/api/proxy/agent/status`);
}

test.beforeEach(({ workerUrlKey }) => {
  URL_KEY = workerUrlKey;
  PAGE_URL = `/workspace/${URL_KEY}/live-console`;
  SETTINGS_URL = `/workspace/${URL_KEY}/settings/features`;
  EVENTS_API = `/workspace/${URL_KEY}/api/live-console/events`;
});

test.describe('Live Console (experimental)', () => {
  test.describe('Feature Flag Gating', () => {
    // LIN-3977: an opt-out (a stored `false`) is explicit, so the test does not depend on
    // whether the worker's workspace has a runner from another spec (promotion turns the
    // flag on for an owner with a runner and no stored flag).
    test('redirects to the features settings when the flag is opted out', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: false })}&urlKey=${URL_KEY}`);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      expect(page.url()).toContain('/settings/features');
    });

    test.describe('promotion: an owner with a runner and no stored flag', () => {
      test.afterEach(async ({ page }) => {
        // Put the worker's workspace back to "no runner key" for the specs after this one.
        await page.request.post(`/test/create-runner-key?urlKey=${URL_KEY}&state=none`);
      });

      test('opens the page and the events feed without a stored flag', async ({ page }) => {
        await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
        await page.request.post(`/test/create-runner-key?urlKey=${URL_KEY}`);
        await page.goto(PAGE_URL);
        await page.waitForLoadState('networkidle');
        await expect(page.locator(SELECTORS.nav.heading)).toHaveText('Live');
        const res = await page.request.get(EVENTS_API);
        expect(res.status()).toBe(200);
      });
    });

    test('loads when the flag is on', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.heading)).toHaveText('Live');
    });

    // LIN-4735: Live's default follows the owner, not a key, so the rail's Live does not come and go with a key.
    test('toggle lives in the Views section and defaults on for the owner without a runner', async ({ page }) => {
      await page.goto(`/test/set-session?urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.settings.groupTitles, { hasText: 'Views' })).toBeVisible();
      const toggle = page.locator('[data-feature="liveConsole"]');
      await expect(toggle).toBeVisible();
      await expect(page.locator(SELECTORS.settings.switch('liveConsole'))).toContainText('on');
    });

    test('settings link to the page appears only when the flag is on', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: false })}&urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.place('live'))).toHaveCount(0);

      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await page.goto(SETTINGS_URL);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(SELECTORS.nav.place('live'))).toBeVisible();
    });
  });

  test.describe('Page Structure', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      // The dev store persists across runs; start these structure tests clean.
      await clearFeed(page, URL_KEY);
      await page.goto(PAGE_URL);
      await page.waitForLoadState('networkidle');
    });

    test('renders the banner, lanes rail, and stream mount points', async ({ page }) => {
      await expect(page.locator('[data-testid="live-console-banner"]')).toBeVisible();
      await expect(page.locator('[data-testid="live-console-lanes"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="live-console-stream"]')).toHaveCount(1);
      await expect(page.locator('#live-console-tempo')).toHaveCount(1);
    });

    test('shows the empty states with no activity in a fresh workspace', async ({ page }) => {
      // The poll runs on load; with no agent-status entries both empty states show.
      // The activity section starts collapsed (LIN-4035), so open it to reach its empty state.
      await page.getByTestId('live-console-activity-toggle').click();
      await expect(page.locator('#live-console-lanes-empty')).toBeVisible();
      await expect(page.locator('#live-console-stream-empty')).toBeVisible();
    });

    test('filter chips stay hidden for a single-workspace session', async ({ page }) => {
      // Chips only earn their place when there is more than one workspace to filter.
      await expect(page.locator('#live-console-chips')).toBeHidden();
    });

    test('the activity-strip canvas keeps a stable backing size across polls (no growth)', async ({ page }) => {
      const canvas = page.locator('#live-console-tempo');
      // Let the strip render at its full-width backing size (past the HTML default).
      await page.waitForFunction(() => {
        const c = document.getElementById('live-console-tempo');
        return c && c.clientWidth > 0 && c.width === Math.round(c.clientWidth * (window.devicePixelRatio || 1));
      });
      const first = await canvas.evaluate(c => c.width);
      await page.waitForTimeout(11000); // ~2 poll cycles + continuous animation frames
      const later = await canvas.evaluate(c => c.width);
      expect(later).toBe(first); // the old bug compounded width by devicePixelRatio each poll
    });

    // Route-A regression assertion (LIN-1741, Phase 0 of LIN-1720). Pins the
    // pre-panel geometry of the strip and its page container so a later phase's
    // render/CSS change fails this test if it disturbs either — the recorded,
    // non-image substitute for a pixel-diff gate this repo has no harness for.
    // Values captured fresh against current markup, not assumed from prose:
    // .lc-page's 1rem side padding plus the root's `scrollbar-gutter: stable`
    // reservation narrow the mobile strip well below a naive viewport-minus-padding
    // guess, so 319 (not 358) is the real pinned width at 390px.
    // LIN-4564: the page sits in the frame, which owns the gutter; .lc-page has no side padding of its own, so the strip
    // is the column's full 900px at 1280 and fills the frame main's content box at 390.
    test('route A: .lc-pulse geometry and .lc-page max-width stay pinned (LIN-1741)', async ({ page }) => {
      const pulse = page.locator('.lc-pulse');

      const desktop = await pulse.evaluate(el => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { width: r.width, height: r.height, display: cs.display, position: cs.position };
      });
      expect(desktop).toEqual({ width: 900, height: 46, display: 'block', position: 'static' });

      const maxWidth = await page.locator('.lc-page').evaluate(el => getComputedStyle(el).maxWidth);
      expect(maxWidth).toBe('900px');

      await page.setViewportSize({ width: 390, height: 844 });
      // At 390 the strip fills the frame's column: the main's content box, which is the viewport less the root's scrollbar
      // gutter (15px on CI's Chromium, 0 with overlay scrollbars) and the frame's phone gutter. Read, not a literal, so the
      // pin holds on both (CI measured 351, a Mac 366).
      const mobile = await pulse.evaluate(el => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const main = document.getElementById('main');
        const ms = getComputedStyle(main);
        const column = main.clientWidth - parseFloat(ms.paddingLeft) - parseFloat(ms.paddingRight);
        return { fillsColumn: Math.abs(r.width - column) <= 1, height: r.height, display: cs.display, position: cs.position };
      });
      expect(mobile).toEqual({ fillsColumn: true, height: 46, display: 'block', position: 'static' });
    });
  });

  test.describe('Live data', () => {
    test('renders seeded events with click-through to the task page (no run behind them)', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: 'LIN-777', action: 'implementation', status: 'in_progress', summary: 'wiring the thing' },
      });
      await page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: 'LIN-778', action: 'review', status: 'completed', summary: 'approved and merged' },
      });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-event"]');

      // A working task becomes a pulse-lane; a completed one is a done event.
      await expect(page.locator('[data-testid="live-console-lane"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="live-console-event"]').first()).toBeVisible();

      // A row with no run behind it links to its task page (LIN-3977).
      const link = page.locator('.lc-event-task', { hasText: 'LIN-778' });
      await expect(link).toHaveAttribute('href', `/workspace/${URL_KEY}/task/LIN-778`);
    });

    test('a running worker becomes a heartbeat lane and its [evidence] a stream event', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);

      // Dispatch a worker, claim it (→ agentState 'running'), then post a rich
      // heartbeat + an [evidence] marker through the real consumer flow.
      const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
        data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LIN-950', issueTitle: 'Heartbeat worker', target: 'cli' },
      });
      expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
      const workerId = (await worker.json()).item.id;
      const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner&urlKey=${URL_KEY}`)).json();
      await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
      await page.request.post(`/api/dispatch/feedback/${workerId}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { message: '[working] 12 tools in 8m 11s: Bash×7, Read×5 · 15 total' },
      });
      await page.request.post(`/api/dispatch/feedback/${workerId}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { message: '[evidence] PR opened', url: 'https://github.com/x/y/pull/9', urlLabel: 'PR #9' },
      });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');

      // The lane carries a live heartbeat metric derived from the [working] beat.
      const hb = page.locator('[data-testid="live-console-heartbeat"]').first();
      await expect(hb).toContainText('tools');
      await expect(hb).toContainText('Bash×7');

      // The [evidence] marker surfaces as an evidence event linking to the artifact.
      const evidence = page.locator('[data-testid="live-console-event"][data-kind="evidence"]').first();
      await expect(evidence).toBeVisible();
      await expect(evidence.locator('a.lc-event-summary-link')).toHaveAttribute('href', 'https://github.com/x/y/pull/9');
    });

    // LIN-3331 F1 (review): the task-page link must NOT be its own grid cell in
    // the `auto 1fr auto` lane — it shares `.lc-lane-head` with the identifier,
    // so at desktop width the lane stays on ONE row (the workspace name keeps
    // the right edge) and the link renders at the lane's structural size, never
    // the body size. (The regression the review found by render is exactly the
    // unwrapped `<a>` taking the `1fr` cell and wrapping `.lc-lane-ws`.)
    test('the lane identifier sits on the same row as the workspace name (one-row layout)', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);

      const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
        data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LIN-3331L', issueTitle: 'Layout worker', target: 'cli' },
      });
      expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
      const workerId = (await worker.json()).item.id;
      const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner-layout&urlKey=${URL_KEY}`)).json();
      await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
      await page.request.post(`/api/dispatch/feedback/${workerId}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { message: '[working] 3 tools in 1m: Bash×3 · 3 total' },
      });

      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"]', { hasText: 'LIN-3331L' }).first();
      await expect(lane).toBeVisible();

      // LIN-3977: the identifier is the one task link, to the task page.
      const link = lane.locator('[data-testid="live-console-lane-task"]');
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute('href', `/workspace/${URL_KEY}/task/LIN-3331L`);

      const geometry = await lane.evaluate((li) => {
        const top = (sel) => Math.round(li.querySelector(sel).getBoundingClientRect().top);
        return {
          taskTop: top('.lc-lane-task'),
          wsTop: top('.lc-lane-ws'),
        };
      });
      // One row: the workspace name sits on the same row as the task id.
      expect(Math.abs(geometry.wsTop - geometry.taskTop)).toBeLessThanOrEqual(4);
    });

    // LIN-1929 (Phase C of LIN-1908): a beat with no tool calls parses to
    // heartbeat.state:'idle' (lib/session-telemetry.js's parseHeartbeat), which
    // the lane tick now surfaces as Observation's own idle chip instead of a
    // "0 tools" number — reusing `.obs-act-chip.obs-act-idle` rather than
    // inventing a parallel vocabulary.
    test('an idle heartbeat ("no tool calls") shows Observation\'s idle chip, not "0 tools"', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);

      const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
        data: { prompt: 'implement', promptName: 'implementation', kind: 'implementation', issueIdentifier: 'LIN-951', issueTitle: 'Idle heartbeat worker', target: 'cli' },
      });
      expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
      const workerId = (await worker.json()).item.id;
      const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner-idle&urlKey=${URL_KEY}`)).json();
      await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
      await page.request.post(`/api/dispatch/feedback/${workerId}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { message: '[working] no tool calls in 20s · 0 total · next heartbeat in ≤30s' },
      });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');

      const hb = page.locator('[data-testid="live-console-heartbeat"]').first();
      await expect(hb.locator('.obs-act-idle')).toHaveText('no tools');
      await expect(hb).not.toContainText('0 tools');
    });

    test('a stale "working" entry drops off the lanes but still shows in the stream', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      const now = Date.now(), min = 60 * 1000;
      const seedWorking = (id, agoMin) => page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: id, action: 'implementation', status: 'in_progress', summary: `on ${id}`, timestamp: new Date(now - agoMin * min).toISOString() },
      });
      await seedWorking('LIN-STALE', 120); // 2h idle → not a lane
      await seedWorking('LIN-FRESH', 3);   // 3m ago → a live lane

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');

      // Exactly one lane — the fresh one; the stale session fell off the radar.
      await expect(page.locator('[data-testid="live-console-lane"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="live-console-lane"]')).toContainText('LIN-FRESH');
      // But the stale session's step is still legitimate history in the stream.
      await expect(page.locator('[data-testid="live-console-event"]', { hasText: 'LIN-STALE' })).toBeVisible();
    });

    test('"view earlier activity" pages older events into the history region', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);

      // Two RECENT events (live window) + two OLD ones (hours ago) that only the
      // history pager should reach. Deterministic timestamps via the test seam.
      const now = Date.now();
      const min = 60 * 1000;
      const seed = (id, agoMin) => page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: id, action: 'implementation', status: 'completed', summary: `work on ${id}`, timestamp: new Date(now - agoMin * min).toISOString() },
      });
      await seed('LIN-100', 1);
      await seed('LIN-101', 2);
      await seed('LIN-200', 30 * 60); // 30h ago — beyond the 24h live window
      await seed('LIN-201', 40 * 60); // 40h ago — history-only

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-event"]');

      // History endpoint returns the OLDER events strictly before a cursor.
      const res = await page.request.get(`${EVENTS_API}?before=${now - 60 * min}&limit=10`);
      const body = await res.json();
      const ids = body.events.map(e => e.task);
      expect(ids).toContain('LIN-200');
      expect(ids).toContain('LIN-201');

      // And the client's "view earlier activity" control drives the same path.
      const moreBtn = page.locator('[data-testid="live-console-more"]');
      await expect(moreBtn).toBeVisible();
      await moreBtn.click();
      await expect(page.locator('#live-console-history [data-testid="live-console-event"]').first()).toBeVisible();
    });
  });

  // LIN-1929 (Phase C of LIN-1908): the flow bar's magnitude overlay
  // (`pulse.load`, rendered nested inside the hum) and the heartbeat lane's
  // idle-chip escaping. `pulse`/`lanes` are mocked directly on the events
  // response — a `heartbeat.breakdown` key can only ever contain
  // `[A-Za-z0-9_+#-]` when parsed from a real feedback message
  // (lib/session-telemetry.js's BREAKDOWN_RE), so these tests go around that
  // parser to exercise the client's OWN escaping/rendering contract for
  // whatever shape actually arrives over the wire.
  test.describe('Pulse magnitude + heartbeat state (LIN-1929)', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('a lane heartbeat with an unsafe breakdown key renders it literally, not as markup', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow || Date.now();
          body.lanes = [{
            workspaceUrlKey: URL_KEY, workspaceName: 'Test workspace', task: 'LIN-9300',
            action: 'implementation', summary: 'xss probe', sinceMs: now, lastActivityMs: now,
            heartbeat: {
              toolCount: 3, elapsedSeconds: 10,
              breakdown: { '<img src=x onerror=alert(1)>': 3 },
              total: 3, state: null,
            },
            credential: { state: 'unknown', label: null },
          }];
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"]', { hasText: 'LIN-9300' });
      await expect(lane).toBeVisible();
      const hb = lane.locator('[data-testid="live-console-heartbeat"]');
      await expect(hb).toContainText('<img src=x onerror=alert(1)>×3');
      await expect(hb.locator('img')).toHaveCount(0);
    });

    // A global topY-across-the-whole-canvas scan can't discriminate "nested
    // per-bucket" from "scaled to the global hum height": with a single spike
    // bucket, that bucket IS the hum maximum, so the two scalings coincide —
    // proven by mutation (implementation review f6eee867, finding F2): scaling
    // the overlay to the page's global `humH` instead of that bucket's own
    // `(base - y)` still passes the single-spike version of this test. The
    // per-COLUMN scan below uses two separated buckets — a tall one with no
    // load, and a short one with an enormous load — so a global-height mutant
    // is caught: it would paint the short column's load at the TALL column's
    // height instead of its own.
    test('load nested inside the hum never grows taller than that bucket\'s OWN hum height (per-column scan, catches a global-height mutant)', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' }); // one deterministic repaint per poll, no rAF drift
      const canvasSel = '#live-console-tempo';
      const bucketMs = 5000;
      const bucketCount = 36; // matches the production 3min/5s pulse window (DEFAULT_PULSE_WINDOW_MS/BUCKET_MS)
      const tallIdx = 10;  // tall hum, no load
      const shortIdx = 30; // short hum, enormous load — the discriminating column

      async function scanBucketColumn(page, bucketIndex) {
        return page.locator(canvasSel).evaluate((canvas, { bucketIndex, bucketCount, bucketMs }) => {
          const PULSE_WINDOW_MS = 3 * 60 * 1000; // public/live-console.js's fixed strip span
          const dpr = window.devicePixelRatio || 1;
          const cssW = canvas.clientWidth || canvas.offsetWidth || 0;
          const tsOffsetFromNow = (bucketCount - 1 - bucketIndex) * bucketMs + bucketMs / 2;
          const xCss = cssW * (1 - tsOffsetFromNow / PULSE_WINDOW_MS);
          const xDev = Math.max(0, Math.min(canvas.width - 1, Math.round(xCss * dpr)));
          const ctx = canvas.getContext('2d');
          const data = ctx.getImageData(xDev, 0, 1, canvas.height).data;
          let topY = null;
          for (let y = 0; y < canvas.height; y++) {
            if (data[y * 4 + 3] > 0) { topY = y; break; }
          }
          return { topY, height: canvas.height };
        }, { bucketIndex, bucketCount, bucketMs });
      }

      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const now = body.serverNow || Date.now();
        const buckets = new Array(bucketCount).fill(0);
        const load = new Array(bucketCount).fill(0);
        buckets[tallIdx] = 6;                  // tall hum column, no load
        buckets[shortIdx] = 1; load[shortIdx] = 500; // short hum column, wildly out-of-proportion load
        body.pulse = { bucketMs, endTs: now, buckets, load };
        body.events = []; // no blips competing for canvas pixels
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      // Poll the canvas itself rather than assume a fixed poll interval elapsed
      // — the module's very first paint (startPulse's synchronous renderPulse,
      // fired before the mocked fetch resolves) is an empty frame that would
      // otherwise satisfy a backing-size-only wait and race the real data.
      await expect.poll(() => scanBucketColumn(page, tallIdx).then(s => s.topY), { timeout: 15000 }).not.toBeNull();

      const tall = await scanBucketColumn(page, tallIdx);
      const short = await scanBucketColumn(page, shortIdx);
      const tallHeight = tall.height - tall.topY;
      const shortHeight = short.height - short.topY;

      // The short bucket's enormous `load` value must not paint it as tall as
      // the (unrelated) tall bucket — nested to ITS OWN hum height, not the
      // strip's global maximum. A mutant that scales the load overlay against
      // the global hum height instead of the bucket's own would fail this.
      expect(shortHeight).toBeLessThan(tallHeight * 0.5);
    });
  });

  // LIN-1588 (Beat 2 of LIN-1577): per-session credential state on the lane, so
  // "which of my four trees is dead?" is answerable from the rail rather than by
  // opening the BLOCKED park a stranded worker wrote.
  test.describe('Lane credential state', () => {
    // Same discipline as the session-page credential specs: these seed a live
    // (non-terminal) run plus proxy-event rows, both of which persist in the dev
    // store, so the block clears on the way OUT as well as in — otherwise its
    // leftovers become the next spec file's starting condition.
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('a lane whose session has no credential identity reads `unknown`', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      // No tokenId — the ORDINARY case (~99.86% of dispatches, LIN-1585).
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-1588A' });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');
      const badge = page.locator('[data-testid="live-console-lane-credential"]').first();
      // LIN-3977: an unknown credential is the ordinary case and does not show.
      await expect(badge).toHaveAttribute('data-state', 'unknown');
      await expect(badge).toBeHidden();
    });

    test('a lane whose credential is dead is badged `dead`', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-1588B', tokenId: 'tok-dead-e2e', tokenLabel: 'dispatch-bootstrap' });
      await seedDeadCredential(page, URL_KEY, 'tok-dead-e2e');

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');
      const badge = page.locator('[data-testid="live-console-lane-credential"]').first();
      await expect(badge).toHaveAttribute('data-state', 'dead');
      await expect(badge).toContainText('credential dead');
    });

    test('a token with recent successes but NO ownerless breadcrumb is not dead', async ({ page }) => {
      // Negative control: this isolates the badge from a hardcoded "any token is
      // dead" — the ownerless note is half of Beat 1's conjunction.
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-1588C', tokenId: 'tok-live-e2e', tokenLabel: 'dispatch-bootstrap' });
      await page.request.get(`/test/seed-proxy-event?urlKey=${URL_KEY}&tokenId=tok-live-e2e&status=200&endpoint=/api/proxy/me`);

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');
      const badge = page.locator('[data-testid="live-console-lane-credential"]').first();
      await expect(badge).toHaveAttribute('data-state', 'ok');
    });
  });

  test.describe('Events endpoint', () => {
    test('returns the feed shape when enabled', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      const res = await page.request.get(EVENTS_API);
      expect(res.ok()).toBeTruthy();
      const body = await res.json();
      expect(Array.isArray(body.events)).toBeTruthy();
      expect(Array.isArray(body.lanes)).toBeTruthy();
      expect(Array.isArray(body.tempo)).toBeTruthy();
      expect(body.summary).toMatchObject({ active: expect.any(Number), total: expect.any(Number) });
    });

    test('is gated (403) when the flag is opted out', async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: false })}&urlKey=${URL_KEY}`);
      const res = await page.request.get(EVENTS_API);
      expect(res.status()).toBe(403);
    });
  });

  // Timeline (LIN-1742, Phase 1 of LIN-1720): static, non-zoomable last-24h
  // swimlane panel between the filter chips and the "working now" lanes rail.
  test.describe('Timeline (LIN-1742)', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('one bar renders per seeded run, and the bars viewport never overflows horizontally', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8001', message: '[done] shipped it' });
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8002', message: '[failed] broke on step 3' });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-8003' });

      await page.goto(PAGE_URL);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="live-console-timeline-bar"]').length >= 3);
      await expect(page.locator('[data-testid="live-console-timeline-bar"]')).toHaveCount(3);

      // Route-A-style invariant (LIN-1741 honesty note extended to this new
      // element): the bars viewport is never meant to natively overflow —
      // re-layout, not zoom-via-CSS-transform, is the design for Phase 2+.
      const viewport = page.locator('[data-testid="live-console-timeline"]');
      const overflow = await viewport.evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    });

    test('the bars viewport never overflows horizontally at a 390×844 mobile viewport either', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8005', message: '[done] shipped it' });
      await page.goto(PAGE_URL);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const viewport = page.locator('[data-testid="live-console-timeline"]');
      const overflow = await viewport.evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    });

    test('a terminal-failed run renders data-kind="failed" with the --red background', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8010', message: '[failed] broke on step 3' });
      await page.goto(PAGE_URL);
      // waitForSelector first (generous default timeout) — the poll+paint cycle
      // can occasionally still be in flight right after goto, and expect()'s
      // own default timeout (5s) is tighter than that first-paint race allows.
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="failed"]');
      const bar = page.locator('[data-testid="live-console-timeline-bar"][data-kind="failed"]').first();
      await expect(bar).toBeVisible();
      // The attribute alone would also pass on an uncoloured bar — the computed
      // background-color read is the assertion that actually exercises the fix.
      const bg = await bar.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(bg).toBe(await resolveColorToken(page, '--red'));
    });

    test('a still-running run renders data-kind="working" with the --amber background', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-8020' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="working"]');
      const bar = page.locator('[data-testid="live-console-timeline-bar"][data-kind="working"]').first();
      await expect(bar).toBeVisible();
      const bg = await bar.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(bg).toBe(await resolveColorToken(page, '--amber'));
    });

    test('a just-seeded, still-running run renders with a measurable width (min-width sliver survives for a fresh/near-now run)', async ({ page }) => {
      // Regression for the review's blocking finding: `100 - startPct` degenerates
      // to the run's own duration-percentage for anything ending at/near "now", so
      // the 0.6% MIN_W floor was silently defeated for exactly the newest work —
      // the bar landed in the DOM with the right data-kind but at sub-pixel width
      // (measured ~0.28px on the review's own repro), so the panel read as visually
      // empty even with live runs seeded. `toBeVisible()` alone can't catch this —
      // it passes on a 0.0025px-wide box — so this asserts a measured px width.
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-8022' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="working"]');
      // LIN-1928: the default-on-load window is now a `fit` latch, not a fixed
      // 24h span — pin `24h` explicitly first so this asserts the floor at
      // the long window the 0.6% figure below is actually derived from,
      // regardless of what the now-shorter fit default happens to be.
      await page.locator('[data-testid="live-console-timeline-preset-24h"]').click();
      const { barWidth, viewportWidth } = await page.evaluate(() => {
        const viewport = document.querySelector('[data-testid="live-console-timeline"]');
        const bar = document.querySelector('[data-testid="live-console-timeline-bar"][data-kind="working"]');
        return { barWidth: bar.getBoundingClientRect().width, viewportWidth: viewport.clientWidth };
      });
      // The 0.6% MIN_W floor in px for this viewport, with a small tolerance for
      // sub-pixel rounding — well above the sub-1px width a defeated floor renders.
      const expectedFloorPx = viewportWidth * 0.006;
      expect(barWidth).toBeGreaterThanOrEqual(expectedFloorPx - 0.5);
    });

    test('a fresh/still-running bar is actually painted at a desktop (1280px) viewport, not just present in the DOM', async ({ page }) => {
      // General paint-identity smoke test, not tied to any particular layout:
      // `toBeVisible()` and a `getBoundingClientRect().width` check (the prior
      // test) both describe the bar's OWN box and are blind to an ancestor's
      // overflow clip. `elementFromPoint` at the bar's own centre resolves to
      // the bar itself when painted, and to some clipping ancestor when not —
      // this caught real bugs across review cycles 1-3 (a defeated min-width
      // floor, then two generations of a full-bleed breakout overshooting its
      // container; see the CSS comment on `.lc-timeline-section` in
      // public/live-console.css). The breakout is gone now — the timeline
      // lays out in `.lc-page`'s ordinary column — but this stays as a cheap,
      // durable guarantee that a bar is genuinely rendered to the user.
      await page.setViewportSize({ width: 1280, height: 720 });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-8023' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="working"]');
      const paintedTestid = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="live-console-timeline-bar"][data-kind="working"]');
        const rect = bar.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        // The label link is the bar's own child (LIN-3977: it takes the pointer, so a
        // click opens the run), so a hit on it is a hit on the bar.
        const owner = hit ? hit.closest('[data-testid="live-console-timeline-bar"]') : null;
        return owner ? owner.getAttribute('data-testid') : null;
      });
      expect(paintedTestid).toBe('live-console-timeline-bar');
    });

    test('the bars viewport is exactly as wide as the page column (no breakout, no inset) at both mobile and desktop widths', async ({ page }) => {
      // Cycle-3 review's suggested durable check, generalized: the existing
      // mobile overflow test (`scrollWidth <= clientWidth`) is one-directional
      // and passes on a box that is too NARROW, which is exactly the bug a
      // prior full-bleed-breakout attempt introduced below 640px (measured
      // 294px vs. the page column's 319px at 390px). Comparing the bars
      // viewport's width directly against `.lc-lanes-section` — a sibling
      // section that has never had a breakout — catches both an overshoot and
      // an inset, at any viewport, and fails on either regression.
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8024', message: '[done] shipped it' });
      for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 720 }]) {
        await page.setViewportSize(size);
        await page.goto(PAGE_URL);
        await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
        const widths = await page.evaluate(() => ({
          timeline: document.querySelector('[data-testid="live-console-timeline"]').getBoundingClientRect().width,
          lanes: document.querySelector('[data-testid="live-console-lanes"]').getBoundingClientRect().width,
        }));
        expect(widths.timeline).toBeCloseTo(widths.lanes, 0);
      }
    });

    test('a done run renders data-kind="done" with the --green background', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8025', message: '[done] shipped it' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="done"]');
      const bar = page.locator('[data-testid="live-console-timeline-bar"][data-kind="done"]').first();
      await expect(bar).toBeVisible();
      const bg = await bar.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(bg).toBe(await resolveColorToken(page, '--green'));
    });

    test('chip-filter parity: a bar carries the seeding workspace on data-ws', async ({ page }) => {
      // A single-workspace test session keeps the chip row itself hidden
      // (LIN-1436 house rule), but `isVisibleWs` filtering is wired from the
      // SAME `data-ws` attribute a multi-workspace session's chips toggle —
      // this pins that the bar carries the right key for that filter to act on.
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8030', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const bar = page.locator('[data-testid="live-console-timeline-bar"]').first();
      await expect(bar).toHaveAttribute('data-ws', URL_KEY);
    });

    test('empty state shows with no runs in the window, and hides once one is seeded', async ({ page }) => {
      await page.goto(PAGE_URL);
      await expect(page.locator('#live-console-timeline-empty')).toBeVisible();

      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8040', message: '[done] ok' });
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      await expect(page.locator('#live-console-timeline-empty')).toBeHidden();
    });

    test('a bar keeps the SAME DOM node across a poll tick (keyed reconcile, never innerHTML-replaced)', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-8050', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const bar = page.locator('[data-testid="live-console-timeline-bar"]').first();
      await expect(bar).toBeVisible();
      // Tag the live node directly; if the next poll rebuilt it via innerHTML
      // instead of updating in place, this custom attribute would be gone.
      await bar.evaluate(el => { el.dataset.probe = 'still-here'; });
      await page.waitForTimeout(5500); // one more 5s poll tick
      await expect(bar).toHaveAttribute('data-probe', 'still-here');
    });
  });

  // Final cross-surface polish (LIN-1744, Phase 3 of LIN-1720). F1/F3: a
  // stale-tail bar (stillRunning: 'unknown' — its own last activity, freshness
  // unconfirmed) and a genuinely still-running bar (stillRunning: true) both
  // render data-kind="working" under outcome-based colouring, so colour alone
  // can no longer distinguish them — these tests pin the end-treatment DOM
  // signal (data-still-running) that carries the distinction instead, plus
  // the label-fallback and malformed-data behaviours step 8 asks to confirm.
  test.describe('Timeline polish (LIN-1744)', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('a stale-tail bar and a genuinely still-running bar share data-kind="working" but carry distinct data-still-running values', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const live = {
            id: 'f13-live-run', issueIdentifier: 'LIN-9200', kind: 'implementation', promptName: null,
            outcomeKind: 'working', start: now - 5 * 60000, end: null,
            stillRunning: true, clippedStart: false, groupKey: 'f13-live-run', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          const staleTail = {
            id: 'f13-stale-tail-run', issueIdentifier: 'LIN-9201', kind: 'implementation', promptName: null,
            outcomeKind: 'working', start: now - 3 * 60 * 60000, end: now - 90 * 60000,
            stillRunning: 'unknown', clippedStart: false, groupKey: 'f13-stale-tail-run', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = { rows: [[live], [staleTail]], connectors: [], truncated: false, totalInWindow: 2 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const liveBar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9200"]');
      const staleBar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9201"]');
      await expect(liveBar).toBeVisible();
      await expect(staleBar).toBeVisible();

      // Same colour-carrying attribute (both "working")...
      await expect(liveBar).toHaveAttribute('data-kind', 'working');
      await expect(staleBar).toHaveAttribute('data-kind', 'working');
      // ...but the end treatment distinguishes them in the DOM.
      await expect(liveBar).toHaveAttribute('data-still-running', 'true');
      await expect(staleBar).toHaveAttribute('data-still-running', 'unknown');

      // The live bar breathes (reusing the pulse-lane rail's own animation);
      // the stale-tail bar never asserts work that isn't happening.
      const [liveAnim, staleAnim] = await Promise.all([
        liveBar.evaluate(el => getComputedStyle(el).animationName),
        staleBar.evaluate(el => getComputedStyle(el).animationName),
      ]);
      expect(liveAnim).not.toBe('none');
      expect(staleAnim).toBe('none');
    });

    test('LIN-2905: folded wakeMarkers render as ticks inside the target bar with a " · N check-ins" label suffix', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const target = {
            id: 'f2905-target', issueIdentifier: 'LIN-9300', kind: 'implementation', promptName: null,
            outcomeKind: 'done', start: now - 3 * 60 * 60000, end: now - 60 * 60000,
            stillRunning: false, clippedStart: false, groupKey: 'f2905-target', followUpTo: null,
            workspaceUrlKey: URL_KEY,
            // A wake fires AFTER its target's own bar ends — this is the
            // ticket's own primary scenario, and the reason the client MUST
            // clamp a marker's local position rather than trust pct() as-is.
            wakeMarkers: [
              { id: 'f2905-wake-done', at: now - 30 * 60000, issueIdentifier: 'LIN-9301', outcomeKind: 'done', stillRunning: false },
              { id: 'f2905-wake-running', at: now - 5 * 60000, issueIdentifier: 'LIN-9302', outcomeKind: 'working', stillRunning: true },
            ],
            wakeCount: 2,
          };
          body.timeline = { rows: [[target]], connectors: [], truncated: false, totalInWindow: 1 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9300"]');
      await expect(bar).toBeVisible();
      await expect(bar).toHaveAttribute('aria-label', /· 2 check-ins$/);

      const markers = bar.locator('[data-testid="live-console-timeline-wake-marker"]');
      await expect(markers).toHaveCount(2);

      const doneMarker = bar.locator('[data-testid="live-console-timeline-wake-marker"][aria-label*="LIN-9301"]');
      const runningMarker = bar.locator('[data-testid="live-console-timeline-wake-marker"][aria-label*="LIN-9302"]');
      await expect(doneMarker).toHaveAttribute('data-still-running', 'false');
      await expect(runningMarker).toHaveAttribute('data-still-running', 'true');
      await expect(runningMarker).toHaveAttribute('aria-label', 'check-in: woken by LIN-9302');

      // The marker's LOCAL left% must stay clamped inside the bar's own box
      // (never < 0, never > 100) even though the wake fired after the bar's
      // own rendered end — the routine case for a terminal target's wake.
      const lefts = await markers.evaluateAll(nodes => nodes.map(n => parseFloat(n.style.left)));
      for (const left of lefts) {
        expect(left).toBeGreaterThanOrEqual(0);
        expect(left).toBeLessThanOrEqual(100);
      }

      // A tick's rendered box must land WITHIN the bar's own rendered box —
      // `left: 100%` alone places a fixed-width element entirely past the
      // bar's right edge (onto the page background, invisible against white),
      // which the percent-only clamp above does not catch by itself.
      const boxes = await markers.evaluateAll(nodes => nodes.map(n => {
        const barRect = n.parentElement.getBoundingClientRect();
        const tickRect = n.getBoundingClientRect();
        return { barLeft: barRect.left, barRight: barRect.right, tickLeft: tickRect.left, tickRight: tickRect.right };
      }));
      for (const box of boxes) {
        expect(box.tickRight).toBeGreaterThan(box.barLeft);
        expect(box.tickLeft).toBeLessThan(box.barRight);
      }
    });

    test('LIN-2905 (review finding B2a): a live/non-done wake marker stays the TOPMOST visible element when it clamps to the same point as a later, quiet DONE marker', async ({ page }) => {
      // A wake fires after its target goes terminal, so `localPct` clamps to
      // 100 for essentially every wake on a finished bar — multiple markers
      // routinely land at the exact same point. The still-running marker is
      // deliberately placed FIRST in the array (paints first / underneath in
      // plain DOM order) and the quiet done marker SECOND (paints last / on
      // top in plain DOM order), so this only passes if the live tick wins
      // on something other than array/paint order — the z-index rule, not a
      // lucky ordering. Asserting via `elementFromPoint`, not attributes:
      // the prior e2e coverage asserted marker attributes existed, which
      // cannot see which one a viewer actually sees painted on top.
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const target = {
            id: 'f2905b2a-target', issueIdentifier: 'LIN-9500', kind: 'implementation', promptName: null,
            outcomeKind: 'done', start: now - 3 * 60 * 60000, end: now - 60 * 60000,
            stillRunning: false, clippedStart: false, groupKey: 'f2905b2a-target', followUpTo: null,
            workspaceUrlKey: URL_KEY,
            wakeMarkers: [
              { id: 'f2905b2a-wake-running', at: now - 5 * 60000, issueIdentifier: 'LIN-9501', outcomeKind: 'working', stillRunning: true },
              { id: 'f2905b2a-wake-done', at: now - 2 * 60000, issueIdentifier: 'LIN-9502', outcomeKind: 'done', stillRunning: false },
            ],
            wakeCount: 2,
          };
          body.timeline = { rows: [[target]], connectors: [], truncated: false, totalInWindow: 1 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9500"]');
      await expect(bar).toBeVisible();
      const markers = bar.locator('[data-testid="live-console-timeline-wake-marker"]');
      await expect(markers).toHaveCount(2);

      // Both markers clamp to the bar's own right edge (localPct === 100).
      const lefts = await markers.evaluateAll(nodes => nodes.map(n => parseFloat(n.style.left)));
      for (const left of lefts) expect(left).toBe(100);

      const runningMarker = bar.locator('[data-testid="live-console-timeline-wake-marker"][aria-label*="LIN-9501"]');
      const topmostLabel = await runningMarker.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        return hit ? hit.getAttribute('aria-label') : null;
      });
      expect(topmostLabel).toBe('check-in: woken by LIN-9501');
    });

    test('the still-running bar animation is suppressed under prefers-reduced-motion', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9210' });
      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][data-still-running="true"]').first();
      await expect(bar).toBeVisible();
      const animation = await bar.evaluate(el => getComputedStyle(el).animationName);
      expect(animation).toBe('none');
    });

    test('malformed/partial run data (missing end, missing groupKey) renders without error, falling back to a sane single bar', async ({ page }) => {
      const pageErrors = [];
      const consoleErrors = [];
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          // Deliberately missing `end` and `groupKey` — a run shape the client
          // must tolerate without throwing (success criterion 6).
          const malformed = {
            id: 'f13-malformed-run', issueIdentifier: 'LIN-9220', kind: null, promptName: null,
            outcomeKind: 'working', start: now - 60000,
            stillRunning: true, clippedStart: false, followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = { rows: [[malformed]], connectors: [], truncated: false, totalInWindow: 1 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      page.on('pageerror', (err) => pageErrors.push(err));
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9220"]');
      await expect(bar).toBeVisible();
      await expect(bar).toHaveAttribute('data-still-running', 'true');
      await page.waitForTimeout(5500); // one more 5s poll tick — still no throw
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });

    test('label fallback renders the literal kind/promptName defaults ("custom"/"Prompt") sanely, not as absent data', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          // lib/dispatch-store.js's real literal defaults (kind: 'custom',
          // promptName: 'Prompt') — not absent/undefined data.
          const defaultLabelled = {
            id: 'f13-default-label-run', issueIdentifier: 'LIN-9230', kind: 'custom', promptName: 'Prompt',
            outcomeKind: 'working', start: now - 60000, end: null,
            stillRunning: true, clippedStart: false, groupKey: 'f13-default-label-run', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = { rows: [[defaultLabelled]], connectors: [], truncated: false, totalInWindow: 1 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9230"]');
      await expect(bar).toBeVisible();
      // `kind` wins over `promptName` in the label fallback (timelineLabel),
      // and the literal default reads as a real word, not blank/"undefined".
      await expect(bar).toHaveAttribute('aria-label', 'LIN-9230 — custom');
    });
  });

  // LIN-1720 close-out: the two scope items D3/the success criteria named
  // ("labelled with ticket ID and prompt type", "swim lines… some lines
  // connecting them") that title/aria-label and the server-computed
  // `timeline.connectors` edges alone did not satisfy — a label is only
  // in-scope once it is VISIBLE, not merely accessible-on-hover/to a screen
  // reader, and a connector edge computed server-side (packTimelineRows) but
  // never painted client-side does not answer "where did a fan-out happen".
  test.describe('Timeline labels + connectors (LIN-1720 close-out)', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('a bar carries a VISIBLE label (ticket identifier + prompt type), not just title/aria-label', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9300' });
      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9300"]');
      await expect(bar).toBeVisible();
      const label = bar.locator('.lc-timeline-bar-label');
      await expect(label).toBeAttached();
      await expect(label).toHaveText('LIN-9300 — Build');
      // Visible means rendered pixels, not display:none/visibility:hidden —
      // the same bar-box a hover-only title attribute would NOT provide.
      const box = await label.boundingBox();
      expect(box).not.toBeNull();
      expect(box.width).toBeGreaterThan(0);
      expect(box.height).toBeGreaterThan(0);
    });

    test('a still-running (amber) bar\'s label uses dark text for contrast, unlike every other outcome colour', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9301' });
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9302', message: '[done] shipped it' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"][data-kind="working"] .lc-timeline-bar-label');
      const amberLabel = page.locator('[data-testid="live-console-timeline-bar"][data-kind="working"] .lc-timeline-bar-label').first();
      const doneLabel = page.locator('[data-testid="live-console-timeline-bar"][data-kind="done"] .lc-timeline-bar-label').first();
      const [amberColor, doneColor] = await Promise.all([
        amberLabel.evaluate(el => getComputedStyle(el).color),
        doneLabel.evaluate(el => getComputedStyle(el).color),
      ]);
      expect(amberColor).not.toBe(doneColor);
      expect(doneColor).toBe('rgb(255, 255, 255)');
    });

    test('a followUpTo edge renders a connector path from the predecessor bar to the successor bar', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const parent = {
            id: 'f20-parent', issueIdentifier: 'LIN-9310', kind: 'research', promptName: null,
            outcomeKind: 'done', start: now - 20 * 60000, end: now - 15 * 60000,
            stillRunning: false, clippedStart: false, groupKey: 'f20-session', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          const child = {
            id: 'f20-child', issueIdentifier: 'LIN-9310', kind: 'implementation', promptName: null,
            outcomeKind: 'working', start: now - 10 * 60000, end: null,
            stillRunning: true, clippedStart: false, groupKey: 'f20-session', followUpTo: 'f20-parent',
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = {
            rows: [[parent, child]],
            connectors: [{ fromId: 'f20-parent', toId: 'f20-child' }],
            truncated: false,
            totalInWindow: 2,
          };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      await expect(page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9310"]')).toHaveCount(2);
      const connector = page.locator('[data-testid="live-console-timeline-connector"]');
      await expect(connector).toHaveCount(1);
      const d = await connector.getAttribute('d');
      expect(d).toMatch(/^M[\d.]+,[\d.]+ C/);
    });

    test('a connector whose predecessor aged out of the run list (unknown fromId) renders no path and throws no error', async ({ page }) => {
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err));
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const child = {
            id: 'f20-orphan-child', issueIdentifier: 'LIN-9320', kind: 'implementation', promptName: null,
            outcomeKind: 'working', start: now - 60000, end: null,
            stillRunning: true, clippedStart: false, groupKey: 'f20-orphan-session', followUpTo: 'aged-out-of-window',
            workspaceUrlKey: URL_KEY,
          };
          // Server sets connectorTruncated (no matching connector edge) rather
          // than a dangling {fromId,toId} whose from-node cannot resolve — but
          // the client must still tolerate a malformed edge referencing a
          // non-existent id gracefully (success criterion 6).
          body.timeline = {
            rows: [[child]],
            connectors: [{ fromId: 'aged-out-of-window', toId: 'f20-orphan-child' }],
            truncated: false,
            totalInWindow: 1,
          };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      await expect(page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9320"]')).toBeVisible();
      await expect(page.locator('[data-testid="live-console-timeline-connector"]')).toHaveCount(0);
      expect(pageErrors).toEqual([]);
    });

    // Review finding on PR #1043 (2026-07-31): `.lc-timeline-connectors` was
    // `height: 100%` in CSS, which resolves against `.lc-timeline-viewport`'s
    // CLAMPED `max-height: 320px`, not its scrollHeight. With `preserveAspectRatio
    // ="none"` every y coordinate is scaled by `320 / rowsHeightPx`, so the two
    // above tests (1-2 rows, well under the cap) could not fail on it — row
    // pitch is 22px (18 bar + 4 gap), exact through 14 rows, wrong from 15 on.
    // This seeds 20 rows (past the cap) and measures rendered pixels, not just
    // presence, so a reintroduced `height: 100%` fails it again.
    test('a connector stays pinned to its bar once the row count pushes the viewport past its 320px cap', async ({ page }) => {
      const ROWS = 20;
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const rows = [];
          for (let i = 0; i < ROWS; i++) {
            rows.push([{
              id: `f2i-run-${i}`,
              issueIdentifier: `LIN-936${String(i).padStart(2, '0')}`,
              kind: 'implementation',
              promptName: null,
              outcomeKind: 'done',
              start: now - (ROWS - i) * 60000,
              end: now - (ROWS - i - 1) * 60000,
              stillRunning: false,
              clippedStart: false,
              groupKey: `f2i-session-${i}`,
              followUpTo: null,
              workspaceUrlKey: URL_KEY,
            }]);
          }
          body.timeline = {
            rows,
            connectors: [{ fromId: 'f2i-run-0', toId: `f2i-run-${ROWS - 1}` }],
            truncated: false,
            totalInWindow: ROWS,
          };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      const connector = page.locator('[data-testid="live-console-timeline-connector"]');
      await expect(connector).toHaveCount(1);

      // Sanity check: this scenario must actually exceed the 320px cap, or the
      // test would pass vacuously the same way the two smaller tests above do.
      const viewport = page.locator('[data-testid="live-console-timeline"]');
      const { scrollHeight, clientHeight } = await viewport.evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scrollHeight).toBeGreaterThan(clientHeight);

      const { barCenterY, connectorEndY } = await page.evaluate((rows) => {
        const bar = document.querySelector(`[data-testid="live-console-timeline-bar"][aria-label*="LIN-936${String(rows - 1).padStart(2, '0')}"]`);
        const path = document.querySelector('[data-testid="live-console-timeline-connector"]');
        const barRect = bar.getBoundingClientRect();
        const pathRect = path.getBoundingClientRect();
        return { barCenterY: barRect.top + barRect.height / 2, connectorEndY: pathRect.bottom };
      }, ROWS);
      // Pre-fix this drifted 116px at 20 rows (measured in the review); a
      // few px of tolerance covers stroke width / antialiasing only.
      expect(Math.abs(connectorEndY - barCenterY)).toBeLessThan(3);
    });
  });

  // Zoom/pan/gestures (LIN-1743, Phase 2 of LIN-1720): the 1h/24h presets,
  // ctrl/meta+wheel desktop zoom, and touch pinch+drag on the timeline
  // viewport built in Phase 1. `timelineWindow` reads the window bounds off
  // the viewport element rather than a bar's rendered geometry, because a
  // freshly-seeded run's actual duration (a second or two) sits under
  // updateTimelineBarNode's MIN_W visibility floor at every span these tests
  // reach, which would make its rendered width identical regardless of zoom.
  test.describe('Zoom & pan gestures (LIN-1743)', () => {
    const TIMELINE = '[data-testid="live-console-timeline"]';
    const PRESET_FIT = '[data-testid="live-console-timeline-preset-fit"]';
    const PRESET_1H = '[data-testid="live-console-timeline-preset-1h"]';
    const PRESET_24H = '[data-testid="live-console-timeline-preset-24h"]';
    const DAY_MS = 24 * 60 * 60 * 1000;
    const HOUR_MS = 60 * 60 * 1000;

    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    // LIN-1928: the default-on-load window is now a `fit` latch, not a fixed
    // 24h span. The e2e seed seam always dispatches at "now" (see
    // seedTerminalWorker's comment), so the fit computation's
    // `earliestVisibleRunStart` is ~seconds old and the clamp lands on
    // TIMELINE_FIT_MIN_SPAN_MS — exactly 1h — in every one of these fixtures.
    test('the default-on-load window is a fit latch (clamps to 1h here) with only `fit` pressed', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9000', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const initial = await timelineWindow(page);

      expect(initial.end - initial.start).toBe(HOUR_MS);
      // The core LIN-1928 regression: a fit window clamped to 1h is
      // span-identical to the `1h` preset, so pressed state must come from
      // retained identity, not span equality — only `fit` reports pressed.
      await expect(page.locator(PRESET_FIT)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_24H)).toHaveAttribute('aria-pressed', 'false');
    });

    test('a poll tick right after first paint does not recompute the fit latch\'s span (it stays live-anchored, like every preset)', async ({ page }) => {
      // `fit`, like `1h`/`24h`, is a LIVE preset (endMs: null) — its absolute
      // bounds are expected to keep tracking "now" every poll, same as any
      // other preset. What must NOT happen is a fresh `computeTimelineFit`
      // call re-deriving a DIFFERENT span from the (by-then-changed) run
      // list — so this asserts the span is unchanged and still live (the end
      // keeps advancing with the clock), not that the window is frozen.
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9000b', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const latched = await timelineWindow(page);

      await page.waitForTimeout(5500); // one more 5s poll tick
      const after = await timelineWindow(page);
      expect(after.end - after.start).toBe(latched.end - latched.start);
      expect(after.end).toBeGreaterThan(latched.end);
      await expect(page.locator(PRESET_FIT)).toHaveAttribute('aria-pressed', 'true');
    });

    test('the 1h preset narrows the window to exactly 1h and marks itself (not fit) pressed', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9001', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');

      await page.locator(PRESET_1H).click();
      const after = await timelineWindow(page);

      expect(after.end - after.start).toBe(HOUR_MS);
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_FIT)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_24H)).toHaveAttribute('aria-pressed', 'false');
    });

    test('the 24h preset returns to the default live window after a 1h detour', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9002', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');

      await page.locator(PRESET_1H).click();
      await page.locator(PRESET_24H).click();
      const restored = await timelineWindow(page);

      expect(restored.end - restored.start).toBe(DAY_MS);
      await expect(page.locator(PRESET_24H)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'false');
    });

    // LIN-1928 close-out F1: the section label, aria-label, and empty-state
    // text are supposed to derive from the ACTIVE window (describeTimelineSpan),
    // not a literal "24 hours" — nothing asserted this. Checking both the
    // fit-latched default (1h here, no runs seeded) and an explicit 24h click
    // proves the text tracks the window rather than being a fixed string.
    test('the section label, aria-label, and empty-state text derive from the active window, not a literal "24 hours"', async ({ page }) => {
      await page.goto(PAGE_URL);
      await expect(page.locator('#live-console-timeline-empty')).toBeVisible();

      await expect(page.locator('#live-console-timeline-label-text')).toHaveText('last 1 hour');
      await expect(page.locator('#live-console-timeline-section')).toHaveAttribute('aria-label', 'Last 1 hour');
      await expect(page.locator('#live-console-timeline-empty')).toHaveText('○ no runs in the last 1 hour');

      await page.locator(PRESET_24H).click();

      await expect(page.locator('#live-console-timeline-label-text')).toHaveText('last 24 hours');
      await expect(page.locator('#live-console-timeline-section')).toHaveAttribute('aria-label', 'Last 24 hours');
      await expect(page.locator('#live-console-timeline-empty')).toHaveText('○ no runs in the last 24 hours');
    });

    test('ctrl+wheel zooms in smoothly; a plain wheel (no ctrl/meta) leaves the window untouched', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9003', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const baseline = await timelineWindow(page);

      await wheelZoom(page, TIMELINE, { deltaY: -200, ctrlKey: false });
      expect(await timelineWindow(page)).toEqual(baseline); // native page scroll instead

      await wheelZoom(page, TIMELINE, { deltaY: -800, ctrlKey: true }); // negative deltaY: zoom in
      const zoomed = await timelineWindow(page);
      expect(zoomed.end - zoomed.start).toBeLessThan(baseline.end - baseline.start);
      // All presets go un-pressed once the span is a custom (non-preset) value.
      await expect(page.locator(PRESET_FIT)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_24H)).toHaveAttribute('aria-pressed', 'false');
    });

    test('a poll tick mid-gesture does not reset a custom (non-preset) zoom level', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9004', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');

      await wheelZoom(page, TIMELINE, { deltaY: -1200, ctrlKey: true });
      const zoomed = await timelineWindow(page);
      expect(zoomed.end - zoomed.start).toBeLessThan(DAY_MS);
      await page.waitForTimeout(5500); // one more 5s poll tick
      expect(await timelineWindow(page)).toEqual(zoomed);
    });

    test('pinch-zoom (touch-emulated) narrows the window as the fingers spread', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9005', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const baseline = await timelineWindow(page);

      await pinch(page, TIMELINE, { startSpread: 20, endSpread: 240 });
      const zoomed = await timelineWindow(page);
      expect(zoomed.end - zoomed.start).toBeLessThan(baseline.end - baseline.start);
    });

    test('single-finger drag pans the window (bounds shift) without changing its span', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9006', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      // At the default 24h span the window already covers the FULL allowed
      // axis [now-24h, now] — there is nowhere to pan without immediately
      // hitting both edge clamps, which would snap it right back to itself.
      // Zoom in first so a pan has room to move. LIN-1928: the default-on-load
      // window is now a `fit` latch that already clamps to 1h in this fixture
      // (earliest run is seconds old), so clicking the `1h` preset here would
      // be a same-span no-op — zoom in via an explicit gesture instead, which
      // both sidesteps that and exercises the real zoom code path.
      await wheelZoom(page, TIMELINE, { deltaY: -1200, ctrlKey: true });
      const before = await timelineWindow(page);

      // Dragging right reveals EARLIER time — the window shifts back in time,
      // preserving its span exactly (no clamp in play, well inside the axis).
      await dragPan(page, TIMELINE, { startX: 300, dx: 150 });
      const after = await timelineWindow(page);

      expect(after.end - after.start).toBe(before.end - before.start);
      expect(after.start).toBeLessThan(before.start);
      expect(after.end).toBeLessThan(before.end);
    });

    test('a gesture that does not originate on the timeline leaves its window untouched (normal page scroll survives)', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9007', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const baseline = await timelineWindow(page);

      // Dispatched on a sibling section, never reaching the timeline's own
      // listeners — the gesture handlers are scoped to els.timeline only.
      await pinch(page, '[data-testid="live-console-lanes"]', { startSpread: 20, endSpread: 240 });
      await dragPan(page, '[data-testid="live-console-lanes"]', { startX: 300, dx: 150 });

      expect(await timelineWindow(page)).toEqual(baseline);
    });

    test('a run entirely outside the zoomed window is culled, not shown as a phantom edge sliver (F1)', async ({ page }) => {
      // seedTerminalWorker always dispatches "now" (see its own comment above),
      // so a genuinely stale run needs a route-intercept — the same technique
      // the LIN-1743 review used to surface this in the first place.
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9010', message: '[done] ok' });
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const staleRun = {
            id: 'f1-stale-run', issueIdentifier: 'LIN-9099', kind: 'implementation', promptName: null,
            outcomeKind: 'done', start: now - 22 * HOUR_MS, end: now - 22 * HOUR_MS + 60000,
            stillRunning: false, clippedStart: false, groupKey: 'f1-stale-run', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = body.timeline || { rows: [] };
          body.timeline.rows = [...(body.timeline.rows || []), [staleRun]];
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      const staleBar = page.locator('[data-testid="live-console-timeline-bar"][aria-label*="LIN-9099"]');
      // LIN-1928: the default window is now a fit latch, not a fixed 24h span —
      // but the fit computation sees the 22h-old run in the very first feed
      // (the route intercept above), so it clamps close to that run's own
      // age (~23h, still < the 24h ceiling) and comfortably covers it too.
      await expect(staleBar).toBeVisible();

      // Zoom to 1h: the 22h-old run no longer overlaps the window at all, so it
      // must disappear — not clamp to a 0.6%-wide sliver pinned to the left edge.
      await page.locator(PRESET_1H).click();
      await expect(staleBar).toBeHidden();
    });

    test('zooming into a span with nothing in it shows the empty state, even without a poll in between (F1)', async ({ page }) => {
      let injected = false;
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        if (!injected) {
          injected = true;
          const now = body.serverNow;
          const staleRun = {
            id: 'f1-empty-state-run', issueIdentifier: 'LIN-9098', kind: 'implementation', promptName: null,
            outcomeKind: 'done', start: now - 20 * HOUR_MS, end: now - 20 * HOUR_MS + 60000,
            stillRunning: false, clippedStart: false, groupKey: 'f1-empty-state-run', followUpTo: null,
            workspaceUrlKey: URL_KEY,
          };
          body.timeline = { rows: [[staleRun]], connectors: [], truncated: false, totalInWindow: 1 };
        }
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });

      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      await expect(page.locator('#live-console-timeline-empty')).toBeHidden();

      // Zoom to 1h — the run's 20h-old activity is fully outside this window,
      // so the panel has nothing to show and must say so immediately (F1's
      // second finding: visibleCount previously counted every run regardless
      // of window overlap, so this empty state was unreachable at any zoom).
      await page.locator(PRESET_1H).click();
      await expect(page.locator('#live-console-timeline-empty')).toBeVisible();
    });

    test('a plain mouse drag pans the window on desktop (F2)', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9011', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      // Zoom in first so a pan has room to move, same reasoning (and same
      // LIN-1928 fit-latch-already-clamps-to-1h caveat) as the touch
      // drag-pan test above.
      await wheelZoom(page, TIMELINE, { deltaY: -1200, ctrlKey: true });
      const before = await timelineWindow(page);

      const box = await page.locator(TIMELINE).boundingBox();
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + box.width * 0.3, y);
      await page.mouse.down();
      // Drag right: reveals EARLIER time, mirroring the touch drag-pan test's
      // direction convention exactly.
      await page.mouse.move(box.x + box.width * 0.7, y, { steps: 5 });
      await page.mouse.up();

      const after = await timelineWindow(page);
      expect(after.end - after.start).toBe(before.end - before.start);
      expect(after.start).toBeLessThan(before.start);
      expect(after.end).toBeLessThan(before.end);
    });

    test('a vertical-dominant one-finger swipe over the timeline scrolls the page instead of hitting a dead zone (F3)', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9012', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      // A single seeded run packs into one row — well under Q4's ~15-row
      // internal-scroll threshold, so the viewport itself has no overflow to
      // absorb the swipe and the whole delta must fall through to the page.
      const before = await page.evaluate(() => window.scrollY);

      await dragPanVertical(page, TIMELINE, { startY: 200, dy: -220 });

      const after = await page.evaluate(() => window.scrollY);
      expect(after).toBeGreaterThan(before);
    });

    test('a mostly-vertical swipe with a small horizontal wobble locks to the vertical axis and does not pan the window (F3)', async ({ page }) => {
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9013', message: '[done] ok' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-timeline-bar"]');
      await page.locator(PRESET_1H).click(); // give a pan somewhere to go, if it wrongly fires
      const baseline = await timelineWindow(page);

      await page.locator(TIMELINE).evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const touchAt = (dx, dy) => new Touch({ identifier: 1, target: el, clientX: x + dx, clientY: y + dy });
        // Small horizontal wobble (2px), large vertical travel (60px) — the
        // axis should lock to vertical on the first move past the jitter
        // threshold and stay there for the rest of the gesture.
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [touchAt(0, 0)], bubbles: true, cancelable: true }));
        el.dispatchEvent(new TouchEvent('touchmove', { touches: [touchAt(2, 60)], bubbles: true, cancelable: true }));
        el.dispatchEvent(new TouchEvent('touchend', { touches: [], bubbles: true, cancelable: true }));
      });

      expect(await timelineWindow(page)).toEqual(baseline);
    });
  });

  test.describe('Pulse strip zoom (LIN-1505 Phase C)', () => {
    const PULSE = '.lc-pulse';
    const SPAN_TEXT = '#live-console-pulse-span-text';
    const PRESET_3M = '[data-testid="live-console-pulse-preset-3m"]';
    const PRESET_15M = '[data-testid="live-console-pulse-preset-15m"]';
    const PRESET_1H = '[data-testid="live-console-pulse-preset-1h"]';
    const PRESET_6H = '[data-testid="live-console-pulse-preset-6h"]';

    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await page.goto(PAGE_URL);
      await page.waitForSelector(PULSE);
    });
    test.afterEach(async ({ page }) => {
      await clearFeed(page, URL_KEY);
    });

    test('defaults to the 3-minute span on load, with only 3m pressed', async ({ page }) => {
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 3 minutes');
      await expect(page.locator(PRESET_3M)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_15M)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'false');
      await expect(page.locator(PRESET_6H)).toHaveAttribute('aria-pressed', 'false');
    });

    test('a preset click changes the visible span label and marks itself (only) pressed', async ({ page }) => {
      await page.locator(PRESET_1H).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_3M)).toHaveAttribute('aria-pressed', 'false');

      await page.locator(PRESET_6H).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 6 hours');
      await expect(page.locator(PRESET_6H)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(PRESET_1H)).toHaveAttribute('aria-pressed', 'false');

      await page.locator(PRESET_15M).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 15 minutes');
      await expect(page.locator(PRESET_15M)).toHaveAttribute('aria-pressed', 'true');
    });

    // Real <button>s in a role="group" — the accessible/keyboard path decision
    // 1 names as primary. Tab reaches each one and Enter activates it, with no
    // custom keydown handling needed (native button semantics).
    test('preset buttons are keyboard-reachable: Tab focuses, Enter activates', async ({ page }) => {
      await page.locator(PRESET_3M).focus();
      await expect(page.locator(PRESET_3M)).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.locator(PRESET_15M)).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page.locator(PRESET_15M)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 15 minutes');
    });

    test('the preset group carries an accessible name', async ({ page }) => {
      const group = page.locator('[data-testid="live-console-pulse-presets"]');
      await expect(group).toHaveAttribute('role', 'group');
      await expect(group).toHaveAttribute('aria-label', 'Strip range');
    });

    test('ctrl+wheel zooms the strip in; a plain wheel (no ctrl/meta) leaves the span untouched', async ({ page }) => {
      // Start from 1h (not the 3m floor) so a zoom-in gesture has room to move.
      await page.locator(PRESET_1H).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour');

      await wheelZoom(page, PULSE, { deltaY: -600, ctrlKey: true }); // zoom IN
      await expect(page.locator(SPAN_TEXT)).not.toHaveText('last 1 hour');
      const zoomedInText = await page.locator(SPAN_TEXT).textContent();

      // A plain wheel (no ctrl/meta) must leave the span exactly as it was —
      // gated identically to the timeline's onTimelineWheel.
      await wheelZoom(page, PULSE, { deltaY: 900, ctrlKey: false });
      await expect(page.locator(SPAN_TEXT)).toHaveText(zoomedInText);
    });

    test('two-finger pinch narrows the span as the fingers spread (zoom in), never past the 3-minute floor', async ({ page }) => {
      await page.locator(PRESET_1H).click(); // start from a span with room to zoom in
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour');

      await pinch(page, PULSE, { startSpread: 40, endSpread: 400 }); // fingers spreading → zoom in
      const afterPinch = await page.locator(SPAN_TEXT).textContent();
      expect(afterPinch).not.toBe('last 1 hour');
    });

    test('a one-finger touch move over the strip does not zoom — decision 1: no one-finger gesture on the strip', async ({ page }) => {
      await page.locator(PRESET_1H).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour');

      await dragPan(page, PULSE, { startX: 100, dx: 150 }); // one-finger — the timeline's pan gesture, deliberately unwired here

      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour'); // unchanged
    });

    test('the strip keeps its current touch behaviour: touch-action is pan-y, not none', async ({ page }) => {
      // The concrete implementation of decision 1 — a one-finger vertical
      // swipe over the 46px-tall strip must stay native page scroll (a swipe
      // dead zone there is worse than on the tall timeline panel).
      const touchAction = await page.locator(PULSE).evaluate(el => getComputedStyle(el).touchAction);
      expect(touchAction).toBe('pan-y');
    });

    test('a span change resets the decaying hum/load scales rather than visibly re-settling over several polls', async ({ page }) => {
      // Seed an enormous single bucket at the 3-minute default, letting humMax
      // latch onto it, then switch to a very different span — the OLD scale
      // must not persist and silently flatten the new span's own data.
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const buckets = new Array(36).fill(0);
        buckets[35] = 1000; // an extreme spike, well past anything the next span will show
        body.pulse = { bucketMs: 5000, endTs: body.serverNow || Date.now(), buckets, load: new Array(36).fill(0) };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      await page.goto(PAGE_URL);
      await page.waitForSelector(PULSE);
      // Give the spike a moment to land and set humMax sky-high.
      await page.waitForTimeout(200);

      // Now switch presets — the route mock's bucketMs stays 5000 regardless
      // of the requested span in this fixture, but the CLIENT resets its
      // scales off the wire-reported bucketMs the moment it differs from what
      // was last seen, which a real span change always triggers server-side.
      // This test pins the reset TRIGGER path itself (updatePulse's
      // newBucketMs !== pulseData.bucketMs check) via a direct wire change.
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const buckets = new Array(36).fill(0);
        buckets[35] = 1; // a tiny value — would render as a sliver under the OLD (unreset) humMax
        body.pulse = { bucketMs: 100000, endTs: body.serverNow || Date.now(), buckets, load: new Array(36).fill(0) };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      await page.locator(PRESET_1H).click(); // triggers the debounced refetch → new bucketMs arrives

      // Poll the canvas for a column with meaningful height at the newest
      // bucket's x — if humMax reset, `1/1` (fresh max) paints a tall column;
      // if it didn't, `1/1000` paints an invisible sliver.
      const humAtNewestBucket = () => page.locator('#live-console-tempo').evaluate((canvas) => {
        const ctx = canvas.getContext('2d');
        const x = canvas.width - 2;
        const data = ctx.getImageData(x, 0, 1, canvas.height).data;
        let topY = null;
        for (let y = 0; y < canvas.height; y++) { if (data[y * 4 + 3] > 0) { topY = y; break; } }
        return topY === null ? 0 : canvas.height - topY;
      });
      await expect.poll(humAtNewestBucket, { timeout: 15000 }).toBeGreaterThan(4);
      // The preset click's own debounced rung refetch may still be in flight
      // via the mocked route above — let Playwright ignore it during teardown
      // rather than race the page closing against route.fetch() resolving.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });

    test('reduced motion: a preset click repaints immediately, not on the next 5s poll', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.route(`**${EVENTS_API}*`, async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const buckets = new Array(36).fill(0);
        buckets[35] = 6;
        body.pulse = { bucketMs: 5000, endTs: body.serverNow || Date.now(), buckets, load: new Array(36).fill(0) };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      });
      await page.goto(PAGE_URL);
      await page.waitForSelector(PULSE);
      await page.waitForTimeout(200);

      // Under reduced motion there is no rAF loop — renderPulse only runs on
      // a poll response or an explicit call. A preset click's synchronous
      // renderPulse() call is the ONLY thing that can move the span label +
      // repaint before the next 5s poll tick.
      const before = Date.now();
      await page.locator(PRESET_1H).click();
      await expect(page.locator(SPAN_TEXT)).toHaveText('last 1 hour');
      expect(Date.now() - before).toBeLessThan(4000); // well under one 5s poll interval
      // The click's own debounced rung refetch may still be in flight via the
      // mocked route above — let Playwright ignore it during teardown rather
      // than race the page closing against route.fetch() resolving.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    });
  });

  test.describe('Fixed-overlay clearance (LIN-2272 → LIN-2298)', () => {
    // The three-ticket history this pins, because the assertion below only
    // makes sense against it:
    //
    //   LIN-2252 wrote `.lc-more { padding-bottom: 3.5rem }` and it measured as
    //     a NO-OP — `.lc-more-btn` is normal-flow and the feedback FAB was
    //     `position: fixed`, so bottom padding on an ancestor only grew the
    //     document and the max-scroll offset, leaving the SAME overlap band at
    //     the SAME scroll positions. A computed-style assertion would have
    //     passed it; this sweep is why the file uses rects instead.
    //   LIN-2272 generalised that into the class result and replaced it with a
    //     HORIZONTAL reserve, which holds at every offset because it never
    //     depends on scrollY.
    //   LIN-2296 tuned the reserve (7rem → 4.5rem) because 7rem squeezed the
    //     centred pill under its natural width at ≤360px and wrapped the label.
    //   LIN-2298 deleted the FAB on John's ruling, and the reserve with it.
    //
    // So this sweep is RE-AIMED, not deleted. Pointed at `.feedback-fab` it
    // would now pass vacuously — you cannot intersect an element that is not
    // rendered — which is exactly the failure mode LIN-2252 demonstrated. It
    // asserts the CLASS instead: the control intersects NO visible fixed
    // overlay at any 2px scroll offset. That is what goes red if a future
    // change floats something over this button again.
    test('the "view earlier activity" control never sits under any fixed overlay, at any scroll position', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true, feedbackWidget: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: 'LIN-1', action: 'implementation', status: 'in_progress', summary: 'seed event so "view earlier" renders' },
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-event"]');

      // Preconditions, so the sweep cannot pass by sweeping nothing. The
      // feedbackWidget flag is deliberately ON: this is the configuration that
      // used to produce the overlap, so it is the one worth asserting against.
      await expect(page.locator('[data-testid="live-console-more"]')).toBeVisible();
      await expect(page.getByTestId('feedback-widget-root')).toHaveAttribute('data-enabled', 'true');

      const result = await sweepFixedOverlaps(page, '[data-testid="live-console-more"]');
      // The walk found something. The two preconditions above (button visible,
      // flag on) do not establish even that much, which is what the LIN-2298
      // review caught — the old `await expect(fab).toBeVisible()` was doing
      // this job and deleting the FAB deleted it.
      //
      // Deliberately not overstated: the only candidate on this page is the
      // top-pinned sticky nav, which cannot reach this control, so this does
      // not prove a failure was reachable. It catches an empty walk. Detection
      // capability is pinned by tests/e2e/overlay-sweep-control.spec.js.
      expectSweepNotVacuous(expect, result, 'live console "view earlier" @390px');
      // And the page must actually scroll, or the sweep runs one iteration at
      // rest and proves nothing. The Observation sweep asserts this; this one
      // did not, and with a single seeded event the page may well not scroll.
      const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
      expect(maxScroll, 'live console must scroll at 390px for the sweep to mean anything').toBeGreaterThan(0);
      expect(result.hits, describeHits(result)).toEqual([]);
    });

    // LIN-2296's ledger item L2, still asserted after LIN-2298 removed the
    // reserve it was tuning.
    //
    // L2 was "visual acceptance of the wrapped label" — a human-judgement item
    // no CI check could discharge. LIN-2296 discharged it by TUNING (7rem →
    // 4.5rem) instead, which turned it into this assertable one: the button is
    // a SINGLE LINE at 360px, measured off its own box against its own
    // line-height rather than eyeballed.
    //
    // LIN-2298 gives the reserve back entirely, which can only RELAX this
    // constraint — the pill has strictly more room than the 4.5rem regime it
    // was tuned for. Keeping the test is not redundant even so: it is the
    // witness that removing the reserve did not disturb the layout it was
    // taken out of, and it stays the guard on a future label or font change.
    //
    // The old `btnRight <= fabLeft` clause is GONE rather than relaxed: there
    // is no FAB to clear, and an assertion against a missing element's rect
    // would throw rather than measure. The clearance question it asked is now
    // the sweep's, above, and asked more generally.
    //
    // 320px is deliberately NOT asserted single-line — there the button needs
    // more width than that viewport gives it. Geometry, not tuning.
    //
    // The previous version of this comment added "the sweep still covers what
    // matters there". It does not: the sweep above runs at 390px only. That
    // sentence was carried over from origin/main and restated rather than
    // checked — a small instance of exactly the claim-without-grounding this
    // ticket family is about, so it is corrected rather than deleted quietly.
    test('the "view earlier activity" label stays on ONE line at 360px (LIN-2296, L2)', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true, feedbackWidget: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: 'LIN-1', action: 'implementation', status: 'in_progress', summary: 'seed event so "view earlier" renders' },
      });

      await page.setViewportSize({ width: 360, height: 844 });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-event"]');
      await expect(page.locator('[data-testid="live-console-more"]')).toBeVisible();

      const { lines, height, lineHeight } = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="live-console-more"]');
        const cs = getComputedStyle(btn);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
        const inner = btn.getBoundingClientRect().height
          - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
          - parseFloat(cs.borderTopWidth) - parseFloat(cs.borderBottomWidth);
        return {
          lines: Math.round(inner / lh),
          height: btn.getBoundingClientRect().height,
          lineHeight: lh,
        };
      });

      expect(lines, `button is ${height}px tall at a ${lineHeight}px line-height — expected one line`).toBe(1);
    });

    // The reserve is ABSENT, not merely inactive (LIN-2298). Asserted because
    // an earlier version of this rule shipped UNGATED and cost the button ~96px
    // on every Live Console load with the widget off — the default — for a
    // button that was not on screen. A rule left behind after its `body:has()`
    // gate can never match is dead CSS that still reads as a live width
    // constraint on this container.
    test('`.lc-more` reserves nothing, with the widget on', async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true, feedbackWidget: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
      await page.request.post('/test/seed-agent-status', {
        data: { urlKey: URL_KEY, taskIdentifier: 'LIN-1', action: 'implementation', status: 'in_progress', summary: 'seed event so "view earlier" renders' },
      });

      await page.setViewportSize({ width: 360, height: 844 });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-event"]');

      // Precondition: the widget is on, i.e. the exact state the removed rule
      // was gated on. Without this the assertion would hold trivially.
      await expect(page.getByTestId('feedback-widget-root')).toHaveAttribute('data-enabled', 'true');

      const pad = await page.evaluate(() => getComputedStyle(document.querySelector('.lc-more')).paddingRight);
      expect(pad).toBe('0px');
    });
  });

  // LIN-3977 witnesses (review findings 1-3): the run links on every surface, the
  // reduced-motion flip while the page is open, the [done] row, phone width, the
  // scope switch, the bar's keyboard path and the range controls' visible names.
  test.describe('LIN-3977: run links, motion, scope and phone', () => {
    test.beforeEach(async ({ page }) => {
      await openActivity(page);
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });

    test('a lane, a timeline bar and a stream row\'s run link each reach the run page, which returns 200', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9301' });
      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"] a.lc-lane-run').first();
      const bar = page.locator('[data-testid="live-console-timeline-bar"] a.lc-timeline-bar-label').first();
      const row = page.locator('[data-testid="live-console-stream"] [data-testid="live-console-event"] a.lc-event-run').first();
      const runPath = new RegExp(`^/workspace/${URL_KEY}/observation/run/[^/]+$`);
      for (const link of [lane, bar, row]) {
        await expect(link).toHaveAttribute('href', runPath);
        const href = await link.getAttribute('href');
        const response = await page.request.get(href);
        expect(response.status(), `${href} should open the run`).toBe(200);
      }
      // The identifier on the same row goes to the task page, not the run (LIN-4035).
      const task = page.locator('[data-testid="live-console-stream"] [data-testid="live-console-event"] a.lc-event-task').first();
      await expect(task).toHaveAttribute('href', new RegExp(`^/workspace/${URL_KEY}/task/LIN-9301`));
    });

    test('switching reduced motion on while the page is open stops the strip and the lane pulse', async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      // Count the strip's per-frame repaints: clearRect is called once per paint, and only the strip canvas paints this way.
      await page.addInitScript(() => {
        window.__lcClears = 0;
        const clear = CanvasRenderingContext2D.prototype.clearRect;
        CanvasRenderingContext2D.prototype.clearRect = function (...args) { window.__lcClears += 1; return clear.apply(this, args); };
      });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9302' });
      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"]').first();
      await expect(lane).toHaveClass(/lc-lane--pulse/);

      const paints = () => page.evaluate(() => window.__lcClears);
      const before = await paints();
      await page.waitForTimeout(800);
      expect(await paints() - before, 'the strip repaints every frame while motion is allowed').toBeGreaterThan(20);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(lane, 'the reused lane node loses its pulse').not.toHaveClass(/lc-lane--pulse/);
      await page.waitForTimeout(300);
      const frozen = await paints();
      await page.waitForTimeout(1200);
      expect(await paints() - frozen, 'with reduced motion on, the strip repaints only once per poll').toBeLessThanOrEqual(2);
    });

    test('a seeded [done] adds one "finished" stream row within one poll, and never a second', async ({ page }) => {
      await page.goto(PAGE_URL);
      await expect(page.getByTestId('live-console-banner')).toBeVisible();
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9303', message: '[done] shipped' });
      const finished = page.locator('[data-testid="live-console-stream"] [data-testid="live-console-event"]', { hasText: 'LIN-9303' }).filter({ hasText: 'finished' });
      await expect(finished).toHaveCount(1, { timeout: 12_000 });
      await page.waitForTimeout(6_000);
      await expect(finished, 'one poll later it is still one row').toHaveCount(1);
    });

    test('at 390×844 the page, the lanes and the stream fit with no sideways scroll', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9304' });
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9305', message: '[done] shipped' });
      await page.goto(PAGE_URL);
      await page.waitForSelector('[data-testid="live-console-lane"]');
      await page.waitForSelector('[data-testid="live-console-event"]');
      const overflow = await page.evaluate(() => {
        const measured = ['.lc-page', '#live-console-lanes', '#live-console-stream', '#live-console-timeline'];
        const out = measured.map(sel => {
          const el = document.querySelector(sel);
          return [sel, el ? el.scrollWidth - el.clientWidth : 0];
        });
        out.push(['document', document.documentElement.scrollWidth - window.innerWidth]);
        return out;
      });
      for (const [sel, px] of overflow) expect(px, `${sel} overflows sideways by ${px}px`).toBeLessThanOrEqual(0);
    });

    test('with two workspaces the page opens on the current one, and "all workspaces" shows both', async ({ page, secondWorkerUrlKey }) => {
      await page.goto(`/test/set-session?multiWorkspace=true&urlKey=${URL_KEY}&${featuresParam({ liveConsole: true })}`);
      await seedWorkspaceOwnership(page, URL_KEY, 'owner');
      await seedWorkspaceOwnership(page, secondWorkerUrlKey, 'owner');
      await clearFeed(page, URL_KEY);
      await clearFeed(page, secondWorkerUrlKey);
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9306' });
      await seedRunningLoopWithToken(page, secondWorkerUrlKey, { task: 'LIN-9307' });
      await page.goto(PAGE_URL);

      const lanes = page.locator('[data-testid="live-console-lane"]');
      await expect(lanes.filter({ hasText: 'LIN-9306' })).toHaveCount(1);
      await expect(lanes.filter({ hasText: 'LIN-9307' })).toHaveCount(0);
      await expect(page.getByTestId('live-console-scope-current')).toHaveAttribute('aria-pressed', 'true');

      await page.getByTestId('live-console-scope-all').click();
      await expect(lanes.filter({ hasText: 'LIN-9306' })).toHaveCount(1);
      await expect(lanes.filter({ hasText: 'LIN-9307' })).toHaveCount(1);
    });

    test('a timeline bar is reached by Tab and opened by Enter', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9308' });
      await page.goto(PAGE_URL);
      const bar = page.locator('[data-testid="live-console-timeline-bar"] a.lc-timeline-bar-label').first();
      await expect(bar).toBeVisible();
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      let reached = false;
      for (let i = 0; i < 150 && !reached; i++) {
        await page.keyboard.press('Tab');
        reached = await bar.evaluate(el => el === document.activeElement);
      }
      expect(reached, 'the bar is in the Tab order').toBe(true);
      await Promise.all([page.waitForURL(/\/observation\/run\//), page.keyboard.press('Enter')]);
    });

    // LIN-3977 (outcome 4): a bar's full label is one step away with no ellipsis: the
    // detail line under the timeline names it. The touch case dispatches a touch
    // pointerdown then a click, because Playwright's touch needs a touch context.
    test.describe('the timeline detail line', () => {
      const detail = (page) => page.getByTestId('live-console-timeline-detail');
      const barLink = (page) => page.locator('[data-testid="live-console-timeline-bar"] a.lc-timeline-bar-label').first();

      test('hovering a bar names its task and stage in the detail line, and it links to the run', async ({ page }) => {
        await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9310' });
        await page.goto(PAGE_URL);
        await barLink(page).hover();
        await expect(detail(page)).toContainText('LIN-9310 · LIN-9310 worker — Build');
        await expect(detail(page).locator('a.lc-timeline-detail-link').first()).toHaveAttribute('href', new RegExp(`/observation/run/`));
        await expect(detail(page).locator('a.lc-timeline-detail-task')).toHaveAttribute('href', new RegExp(`/workspace/${URL_KEY}/task/LIN-9310`));
      });

      test('focusing a bar by keyboard names it in the detail line', async ({ page }) => {
        await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9311' });
        await page.goto(PAGE_URL);
        await barLink(page).focus();
        await expect(detail(page)).toContainText('LIN-9311 · LIN-9311 worker — Build');
      });

      test('a mouse click on a bar opens its run', async ({ page }) => {
        await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9313' });
        await page.goto(PAGE_URL);
        await Promise.all([page.waitForURL(/\/observation\/run\//), barLink(page).click()]);
      });

      test('a touch tap reads a bar first; a second tap opens its run', async ({ page }) => {
        await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9312' });
        await page.goto(PAGE_URL);
        const link = barLink(page);
        const touchTap = () => link.evaluate(a => {
          a.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
          a.click();
        });
        await touchTap();
        await expect(detail(page)).toContainText('LIN-9312 · LIN-9312 worker — Build');
        expect(page.url(), 'the first tap only reads the bar').toContain(PAGE_URL);
        await Promise.all([page.waitForURL(/\/observation\/run\//), touchTap()]);
      });
    });

    test('a waiting lane stacks its stage and its wait across the lane, not in a narrow column beside the task', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9314', message: '[blocked] Which branch should I build on?' });
      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"]').filter({ hasText: 'LIN-9314' });
      await expect(lane.locator('.lc-lane-action')).toContainText('waiting on you');
      const laneWidth = (await lane.boundingBox()).width;
      const stageWidth = (await lane.locator('.lc-lane-stage-row').boundingBox()).width;
      // The stage row holds the stage, the wait and the ticket count. Beside the task in a narrow column it
      // wraps word by word; stacked, it takes the lane's width.
      expect(stageWidth, `the stage row is ${Math.round(stageWidth)}px of a ${Math.round(laneWidth)}px lane`).toBeGreaterThan(laneWidth * 0.8);
    });

    test('at 390×844 a waiting lane keeps its identifier on one line and its stage row takes the lane\'s width', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      // A long title, so the lane's head has to shorten it: the identifier must still stay whole.
      const worker = await page.request.post(`/workspace/${URL_KEY}/api/dispatch`, {
        data: { prompt: 'implement', promptName: 'plan', kind: 'plan', issueIdentifier: 'LIN-9315', issueTitle: 'Pick the sign-in method and write the migration notes for the team', target: 'cli' },
      });
      expect(worker.status(), `worker seed failed: ${await worker.text()}`).toBe(201);
      const workerId = (await worker.json()).item.id;
      const { token } = await (await page.request.get(`/test/create-dispatch-token?label=runner-LIN-9315&urlKey=${URL_KEY}`)).json();
      await page.request.post(`/api/dispatch/take/${workerId}`, { headers: { Authorization: `Bearer ${token}` } });
      await page.request.post(`/api/dispatch/feedback/${workerId}`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { message: '[blocked] Which sign-in method should I build: email or Linear?' },
      });
      await page.goto(PAGE_URL);
      const lane = page.locator('[data-testid="live-console-lane"]').filter({ hasText: 'LIN-9315' });
      await expect(lane.locator('.lc-lane-action')).toContainText('waiting on you');
      const laneWidth = (await lane.boundingBox()).width;
      const stage = await lane.locator('.lc-lane-stage-row').boundingBox();
      const task = await lane.locator('.lc-lane-task').boundingBox();
      expect(stage.width, `the stage row is ${Math.round(stage.width)}px of a ${Math.round(laneWidth)}px lane`).toBeGreaterThan(laneWidth * 0.8);
      // One line of the task's 0.85rem text is about 20px; a broken identifier is two lines.
      expect(task.height, `the identifier is ${Math.round(task.height)}px tall: it broke across lines`).toBeLessThan(26);
    });

    test('each range control names, in visible text, what it sets', async ({ page }) => {
      await page.goto(PAGE_URL);
      const strip = page.getByRole('group', { name: 'Strip range' }).locator('.lc-range-label');
      const timeline = page.getByRole('group', { name: 'Timeline range' }).locator('.lc-range-label');
      await expect(strip).toBeVisible();
      await expect(strip).toHaveText('Strip');
      await expect(timeline).toBeVisible();
      await expect(timeline).toHaveText('Timeline');
    });
  });
  // LIN-4035: the activity section starts collapsed on every width, opening it shows the
  // current list with no extra request, the remembered choice survives a reload, and the
  // stream's identifier, run and title follow the one link rule.
  test.describe('LIN-4035: activity collapsed, one link rule, the title on the row', () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`/test/set-session?${featuresParam({ liveConsole: true })}&urlKey=${URL_KEY}`);
      await clearFeed(page, URL_KEY);
    });

    for (const [label, width] of [['390px', 390], ['1280px', 1280]]) {
      test(`the activity section is collapsed on load at ${label}, with its heading saying so`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9320' });
        await page.goto(PAGE_URL);
        await expect(page.getByTestId('live-console-lane').first()).toBeVisible();
        await expect(page.getByTestId('live-console-activity-toggle')).toHaveAttribute('aria-expanded', 'false');
        await expect(page.getByTestId('live-console-activity-body')).toBeHidden();
        await expect(page.getByTestId('live-console-more')).toBeHidden();
      });
    }

    test('opening the section shows the current list with no extra request to the feed', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9321' });
      // Register for the first poll before navigating, so it cannot land unseen.
      const firstPoll = page.waitForResponse(r => r.url().includes('/api/live-console/events'));
      await page.goto(PAGE_URL);
      await firstPoll;
      // The next poll is five seconds away, so the window below holds no poll of its own.
      const feedRequests = [];
      page.on('request', (req) => { if (req.url().includes('/api/live-console/events')) feedRequests.push(req.url()); });
      await page.getByTestId('live-console-activity-toggle').click();
      await expect(page.getByTestId('live-console-activity-body')).toBeVisible();
      await expect(page.getByTestId('live-console-event').first()).toBeVisible();
      await page.waitForTimeout(400);
      expect(feedRequests, 'opening the section made no request to the events feed').toEqual([]);
    });

    test('a reload keeps the choice the viewer made, open or closed', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9322' });
      await page.goto(PAGE_URL);
      const toggle = page.getByTestId('live-console-activity-toggle');
      await toggle.click();
      await page.reload();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByTestId('live-console-activity-body')).toBeVisible();
      await toggle.click();
      await page.reload();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(page.getByTestId('live-console-activity-body')).toBeHidden();
    });

    test('"N new" counts events that arrive after load, and stays hidden until one does', async ({ page }) => {
      await page.goto(PAGE_URL);
      await expect(page.getByTestId('live-console-banner')).toBeVisible();
      const count = page.getByTestId('live-console-activity-new');
      await expect(count).toBeHidden();
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9323' });
      await expect(count).toHaveText(/^· [1-9]\d* new$/, { timeout: 12_000 });
      await page.getByTestId('live-console-activity-toggle').click();
      await expect(count, 'opening the section does not clear the count').toHaveText(/^· [1-9]\d* new$/);
    });

    test('a stream row names its task, and its run is a separate "run ↗" link', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9324' });
      await page.goto(PAGE_URL);
      await page.getByTestId('live-console-activity-toggle').click();
      const row = page.getByTestId('live-console-event').filter({ has: page.locator('a.lc-event-run') }).first();
      await expect(row.locator('a.lc-event-task')).toHaveAttribute('href', new RegExp(`/workspace/${URL_KEY}/task/LIN-9324`));
      const run = row.locator('a.lc-event-run');
      await expect(run).toHaveText('run ↗');
      await expect(run).toHaveAttribute('href', /\/observation\/run\//);
    });

    test('the title shows on the stream row at 1280px and is hidden at 390px, while the task link still carries it', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9325' });
      await page.goto(PAGE_URL);
      await page.getByTestId('live-console-activity-toggle').click();
      const title = page.getByTestId('live-console-event-title').filter({ hasText: 'LIN-9325 worker' }).first();
      await expect(title).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(title).toBeHidden();
      await expect(page.locator('a.lc-event-task', { hasText: 'LIN-9325' }).first()).toHaveAttribute('aria-label', 'LIN-9325 · LIN-9325 worker');
    });

    test('at 390px a long lane title sits on its own line under the identifier, clamped to two lines', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const longTitle = 'Pick the sign-in method and write the migration notes for the team and the people who run the release';
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9326', issueTitle: longTitle });
      await page.goto(PAGE_URL);
      const lane = page.getByTestId('live-console-lane').filter({ hasText: 'LIN-9326' });
      const title = lane.locator('.lc-lane-title');
      await expect(title).toHaveText(longTitle);
      const task = await lane.locator('.lc-lane-task').boundingBox();
      const box = await title.boundingBox();
      expect(box.y, 'the title starts below the identifier, on its own line').toBeGreaterThanOrEqual(task.y + task.height - 1);
      expect(box.height, `the title is ${Math.round(box.height)}px tall: more than one line`).toBeGreaterThan(20);
      expect(box.height, `the title is ${Math.round(box.height)}px tall: clamped to two lines`).toBeLessThan(50);
    });

    test('every link whose text is a bare identifier goes to a task page: lanes, stream rows and the bar detail', async ({ page }) => {
      await seedRunningLoopWithToken(page, URL_KEY, { task: 'LIN-9327' });
      await seedTerminalWorker(page, URL_KEY, { task: 'LIN-9328', message: '[done] shipped' });
      await page.goto(PAGE_URL);
      await page.getByTestId('live-console-activity-toggle').click();
      await page.locator('[data-testid="live-console-timeline-bar"] a.lc-timeline-bar-label').first().hover();
      await expect(page.getByTestId('live-console-timeline-detail').locator('a.lc-timeline-detail-task')).toHaveCount(1);
      const hrefs = await page.$$eval('a', (links) => links
        .filter(a => /^[A-Z][A-Z0-9]*-\d+$/.test(a.textContent.trim()))
        .map(a => a.getAttribute('href')));
      expect(hrefs.length, 'the sweep found identifier links to check').toBeGreaterThanOrEqual(3);
      for (const href of hrefs) expect(href, 'an identifier link goes to the task page').toMatch(/\/task\/LIN-\d+/);
    });
  });
});
