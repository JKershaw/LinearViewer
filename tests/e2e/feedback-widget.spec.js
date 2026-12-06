// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js'
import { SELECTORS } from '../helpers.js'
import { sweepFixedOverlaps, describeHits, expectSweepNotVacuous } from '../fixed-overlay-sweep.js'

// Feedback widget client UX (LIN-635). Seeding rides the provider harness
// (`seedLocal`); navigation drives off the returned urlKey (parallel-aware
// caller discipline, LIN-625). The server submit→ticket→triage flow is covered
// by the unit route test (tests/unit/feedback-route.test.js) — the local
// provider has zero teams, so a full submit is out of scope here. This spec
// pins the client surface: Settings toggle (LIN-3848: the footer link is gone), hidden-by-default, popup open, and
// minimize-without-losing-input (localStorage draft survives reload).

test.describe('Feedback widget', () => {
  test('is hidden by default and Settings is the only place that turns it on', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await page.goto(`/workspace/${urlKey}/`)
    await page.waitForLoadState('networkidle')

    // Hidden by default — the nav trigger is not rendered until the flag is on,
    // and the footer carries no feedback switch (LIN-3848).
    await expect(page.getByTestId('nav-feedback-trigger')).toHaveCount(0)
    await expect(page.getByTestId('footer-feedback-toggle')).toHaveCount(0)
    await expect(page.locator('#feedback-widget-root')).toHaveAttribute('data-enabled', 'false')

    await enableWidget(page, urlKey)

    await expect(page.locator('#feedback-widget-root')).toHaveAttribute('data-enabled', 'true')
    await expect(page.getByTestId('nav-feedback-trigger')).toBeVisible()
    await expect(page.getByTestId('footer-feedback-toggle')).toHaveCount(0)
  })

  // LIN-2298 a11y. The trigger moved from beside the panel (the FAB) to the top
  // nav, ~a viewport away, so `open()`/`minimize()` now move focus across the
  // page. The re-review noted the focus-return fix shipped with ZERO coverage
  // on a branch arguing that unfalsifiable assertions are the defect — this is
  // that coverage.
  test('moves focus into the panel on open and returns it to the trigger on close', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)
    const trigger = page.getByTestId('nav-feedback-trigger')

    await trigger.click()
    await expect(page.getByTestId('feedback-popup')).toBeVisible()
    // open() focuses the message box, so a keyboard user lands where they type.
    await expect(page.getByTestId('feedback-message')).toBeFocused()

    // Closing from a control INSIDE the panel is the case that matters: focus
    // is about to be destroyed with the thing that holds it.
    await page.getByTestId('feedback-close').click()
    await expect(page.getByTestId('feedback-popup')).toBeHidden()
    await expect(trigger).toBeFocused()
  })

  test('does not steal focus back when focus had already left the panel', async ({ page, seedLocal }) => {
    // The other half of `minimize()`'s branch: it restores focus ONLY when
    // focus was still inside the panel, so it cannot yank a user back from
    // wherever they had moved on to.
    //
    // The close is dispatched PROGRAMMATICALLY, and that is the whole point of
    // the test. A real `.click()` focuses the trigger in Chromium as a side
    // effect, so the assertion would hold whether or not the guard exists —
    // an earlier version of this test did exactly that and could not fail
    // either way, which review round 3 caught. A synthetic `click` event runs
    // the same handler without moving focus, so the guard is the only thing
    // that decides where focus ends up: delete it and focus jumps to the
    // trigger and this goes red.
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)
    const trigger = page.getByTestId('nav-feedback-trigger')
    const footerToggle = page.locator('[data-testid="frame-footer-privacy"]')

    await trigger.click()
    await expect(page.getByTestId('feedback-popup')).toBeVisible()

    // Move focus out of the panel entirely, then close it without touching it.
    await footerToggle.focus()
    await expect(footerToggle).toBeFocused()
    await page.evaluate(() => {
      document.querySelector('[data-testid="nav-feedback-trigger"]')
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    await expect(page.getByTestId('feedback-popup')).toBeHidden()
    await expect(footerToggle).toBeFocused()
  })

  test('opens a popup with message, priority, and screenshot fields', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-popup')).toBeVisible()
    await expect(page.getByTestId('feedback-message')).toBeVisible()
    await expect(page.getByTestId('feedback-priority')).toBeVisible()
    await expect(page.getByTestId('feedback-file')).toBeVisible()
  })

  // LIN-918 / LIN-1037: the foot offers three explicit actions (Save + triage was
  // restored in LIN-1037), and each posts its own `action` to the feedback route.
  // The local provider has no team (a real submit would 422), so we stub the route
  // to a 201 and assert the wiring — exactly which action the clicked button sends.
  test('offers save / triage / autopilot actions and posts the chosen action', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-submit')).toBeVisible()
    await expect(page.getByTestId('feedback-submit-triage')).toBeVisible()
    await expect(page.getByTestId('feedback-submit-autopilot')).toBeVisible()

    // Capture the posted action and fulfil with a success the widget accepts.
    let postedAction = null
    await page.route(`**/workspace/${urlKey}/api/feedback`, async (route) => {
      const body = JSON.parse(route.request().postData() || '{}')
      postedAction = body.action
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, issue: { identifier: 'LIN-777' } })
      })
    })

    // Save + triage posts action:'triage' (triage-and-park, not autopilot).
    await page.getByTestId('feedback-message').fill('please triage and park this')
    await page.getByTestId('feedback-submit-triage').click()

    await expect(page.getByTestId('feedback-status')).toContainText('Filed LIN-777')
    expect(postedAction).toBe('triage')
  })

  // LIN-3136 (M4): a filed ticket whose autopilot launch was refused comes back
  // 201 with `autopilot: { launched: false, code, retryable, message }`. The
  // widget says why in the error status and stays open (no auto-minimize),
  // while still clearing the draft (the ticket exists; a resubmit would dupe it).
  test('a refused autopilot launch shows why, as an error, and stays open (LIN-3136)', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    const refusal = "Only this workspace's owner can mint an autopilot launch credential"
    await page.route(`**/workspace/${urlKey}/api/feedback`, async (route) => {
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          issue: { identifier: 'LIN-778' },
          autopilot: { launched: false, code: 'GRANT_OWNER_ONLY', retryable: false, message: refusal }
        })
      })
    })

    await page.getByTestId('nav-feedback-trigger').click()
    await page.getByTestId('feedback-message').fill('ship this with autopilot')
    await page.getByTestId('feedback-submit-autopilot').click()

    const status = page.getByTestId('feedback-status')
    await expect(status).toHaveText(`Filed LIN-778. Autopilot was not started: ${refusal}`)
    await expect(status).toHaveClass(/feedback-status-error/)
    await expect(page.getByTestId('feedback-message')).toHaveValue('')
    // The success path minimizes after 2.5s; a refusal must still be readable after that.
    await page.waitForTimeout(3000)
    await expect(page.getByTestId('feedback-popup')).toBeVisible()
    await expect(status).toContainText('Autopilot was not started')
  })

  // LIN-1132: the popup carries the shared model/harness exec-controls (the same
  // window.renderDispatchExecControls block the Dispatch page uses), and a
  // dispatching action forwards the entered override in its payload.
  test('forwards an entered model/harness override on a triage dispatch (LIN-1132)', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    // The shared exec-controls render inside the popup.
    const exec = page.getByTestId('feedback-exec-controls')
    await expect(exec).toBeVisible()
    await expect(exec.locator('.dispatch-exec-model')).toBeVisible()
    await expect(exec.locator('.dispatch-exec-harness-select')).toBeVisible()

    let posted = null
    await page.route(`**/workspace/${urlKey}/api/feedback`, async (route) => {
      posted = JSON.parse(route.request().postData() || '{}')
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, issue: { identifier: 'LIN-778' } })
      })
    })

    await page.getByTestId('feedback-message').fill('use a specific model')
    // Not curated/catalog — the escape hatch (LIN-2719 HARD RULE 2/3). A
    // harness switch afterwards must not clear it (rebuildDispatchModelOptions
    // preserves an `other…` selection across a harness rebuild).
    await exec.locator('.dispatch-exec-model').selectOption('__other__')
    await exec.locator('.dispatch-exec-model-other').fill('anthropic/claude-opus-4')
    await exec.locator('.dispatch-exec-harness-select').selectOption('opencode')
    await page.getByTestId('feedback-submit-triage').click()

    await expect(page.getByTestId('feedback-status')).toContainText('Filed LIN-778')
    expect(posted.action).toBe('triage')
    expect(posted.model).toBe('anthropic/claude-opus-4')
    expect(posted.harness).toBe('opencode')
  })

  // LIN-1132: Save files a ticket WITHOUT dispatching, so model/harness are
  // meaningless there — an entered override must not ride the Save payload.
  test('omits model/harness from a plain Save even when entered (LIN-1132)', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    const exec = page.getByTestId('feedback-exec-controls')

    let posted = null
    await page.route(`**/workspace/${urlKey}/api/feedback`, async (route) => {
      posted = JSON.parse(route.request().postData() || '{}')
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, issue: { identifier: 'LIN-779' } })
      })
    })

    await page.getByTestId('feedback-message').fill('just save, no dispatch')
    // Not curated/catalog — the escape hatch (LIN-2719 HARD RULE 2/3).
    await exec.locator('.dispatch-exec-model').selectOption('__other__')
    await exec.locator('.dispatch-exec-model-other').fill('anthropic/claude-opus-4')
    await page.getByTestId('feedback-submit').click()

    await expect(page.getByTestId('feedback-status')).toContainText('Filed LIN-779')
    expect(posted.action).toBe('save')
    expect(posted.model).toBeUndefined()
    expect(posted.harness).toBeUndefined()
  })

  test('preserves draft input across minimize and reload', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    await page.getByTestId('feedback-message').fill('Half-written feedback')
    await page.getByTestId('feedback-priority').selectOption('2')

    // Minimize — popup hides but nothing is lost.
    await page.getByTestId('feedback-minimize').click()
    await expect(page.getByTestId('feedback-popup')).toBeHidden()

    // Reopen — text is still there.
    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-message')).toHaveValue('Half-written feedback')

    // Survives a full reload (localStorage draft).
    await page.reload()
    await page.waitForLoadState('networkidle')
    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-message')).toHaveValue('Half-written feedback')
    await expect(page.getByTestId('feedback-priority')).toHaveValue('2')
  })

  // LIN-4614: "on mobile, I can't close the feedback widget". The panel is
  // fixed to the bottom and was as tall as its content, so on a short viewport
  // it grew upward and its header (the only home of × and –) went above the
  // top edge, where a fixed box cannot be scrolled to. The panel is now
  // bounded to the viewport and its body scrolls. Landscape (844 wide) takes
  // the desktop rule, so it is here to pin that the bound is not phone-only.
  test.describe('LIN-4614: the open panel fits a short viewport', () => {
    for (const { width, height } of [
      { width: 360, height: 560 },
      { width: 390, height: 640 },
      { width: 844, height: 390 }
    ]) {
      test(`close and minimise stay on screen and the form scrolls (${width}x${height})`, async ({ page, seedLocal }) => {
        const { urlKey } = await seedLocal()
        await page.setViewportSize({ width, height })
        await enableWidget(page, urlKey)

        // Below the frame's drawer breakpoint the trigger lives in the rail,
        // which the band's ☰ opens; that is the reporter's path on a phone.
        const bandMenu = page.locator(SELECTORS.nav.bandMenu)
        if (await bandMenu.isVisible()) await bandMenu.click()
        await page.getByTestId('nav-feedback-trigger').click()
        await expect(page.getByTestId('feedback-popup')).toBeVisible()

        const inView = (testId) => page.getByTestId(testId).evaluate((el) => {
          const r = el.getBoundingClientRect()
          return {
            top: r.top, bottom: r.bottom, left: r.left, right: r.right,
            vw: window.innerWidth, vh: window.innerHeight
          }
        })
        const expectInside = (r, what) => {
          expect(r.top, `${what} top`).toBeGreaterThanOrEqual(0)
          expect(r.left, `${what} left`).toBeGreaterThanOrEqual(0)
          expect(r.bottom, `${what} bottom`).toBeLessThanOrEqual(r.vh)
          expect(r.right, `${what} right`).toBeLessThanOrEqual(r.vw)
        }

        // The panel and both header controls are wholly inside the viewport.
        expectInside(await inView('feedback-popup'), 'panel')
        expectInside(await inView('feedback-close'), 'close')
        expectInside(await inView('feedback-minimize'), 'minimise')

        // Bounding the panel must not trade one lost control for another: the
        // body is the scroller, so the save buttons are reached by scrolling it.
        const body = page.locator('.feedback-popup-body')
        const scroll = await body.evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }))
        expect(scroll.sh, 'the form is taller than the panel at this height, so the body scrolls').toBeGreaterThan(scroll.ch)
        // The body scrolls instead of squashing its fields: the message box
        // keeps its rows=5 height (about 106px; it was 80px when it could shrink).
        const messageHeight = await page.getByTestId('feedback-message').evaluate((el) => el.getBoundingClientRect().height)
        expect(messageHeight, 'the message box keeps its height on a short screen').toBeGreaterThan(100)
        await body.evaluate((el) => { el.scrollTop = el.scrollHeight })
        // Each button must be inside the PANEL, not only the viewport: the panel
        // clips with `overflow: hidden`, so a button scrolled out of the panel's
        // bottom edge can still sit above innerHeight and be unreachable.
        const panel = await inView('feedback-popup')
        for (const id of ['feedback-submit', 'feedback-submit-triage', 'feedback-submit-autopilot']) {
          const r = await inView(id)
          expectInside(r, id)
          expect(r.top, `${id} top is inside the panel`).toBeGreaterThanOrEqual(panel.top)
          expect(r.bottom, `${id} bottom is inside the panel`).toBeLessThanOrEqual(panel.bottom)
          await page.getByTestId(id).click({ trial: true })
        }
        // Scrolling the body never moves the header.
        expectInside(await inView('feedback-close'), 'close after scroll')

        // The real tap path: Playwright's click refuses an element that is off
        // screen or covered, so this is the user's tap, not a dispatched event.
        await body.evaluate((el) => { el.scrollTop = 0 })
        await page.getByTestId('feedback-message').fill('draft typed on a phone')
        await page.getByTestId('feedback-close').click()
        await expect(page.getByTestId('feedback-popup')).toBeHidden()
        // Close is minimise: the draft survives (its localStorage contract).
        const draft = await page.evaluate(() => localStorage.getItem('feedback-widget-draft'))
        expect(JSON.parse(draft).message).toBe('draft typed on a phone')
      })
    }

    // The tall-screen half of "everything it does on a tall screen stays as it
    // is": with room to spare the panel is content-height and its body does not
    // scroll, so the bound is inert on desktop.
    test('on a tall viewport the panel is unbounded by the fix and the body does not scroll', async ({ page, seedLocal }) => {
      const { urlKey } = await seedLocal()
      await page.setViewportSize({ width: 1280, height: 1000 })
      await enableWidget(page, urlKey)
      await page.getByTestId('nav-feedback-trigger').click()
      await expect(page.getByTestId('feedback-popup')).toBeVisible()
      const m = await page.locator('.feedback-popup-body').evaluate((el) => ({
        sh: el.scrollHeight, ch: el.clientHeight
      }))
      expect(m.sh).toBeLessThanOrEqual(m.ch)
    })
  })

  // LIN-704: a selected screenshot must be removable (a native file input
  // cannot be cleared by the user), and a failed client-side read must not
  // dead-end the user on the same unreadable file.
  test('shows a remove control once a screenshot is selected and clears it', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    const remove = page.getByTestId('feedback-file-remove')
    await expect(remove).toBeHidden()

    await page.getByTestId('feedback-file').setInputFiles({
      name: 'shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgo=', 'base64')
    })
    await expect(remove).toBeVisible()

    await remove.click()
    await expect(remove).toBeHidden()
    await expect(page.getByTestId('feedback-file')).toHaveValue('')
    await expect(page.getByTestId('feedback-status')).toHaveText('Screenshot removed.')
  })

  test('recovers from an unreadable screenshot: clears it and offers a retry path', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()

    // Force the client-side FileReader read to fail, mimicking the device-side
    // NotReadableError an Android-Chrome content-provider read can throw — the
    // exact failure this ticket reproduces.
    await page.evaluate(() => {
      window.FileReader.prototype.readAsDataURL = function () {
        setTimeout(() => { if (this.onerror) this.onerror(new Event('error')) }, 0)
      }
    })

    await page.getByTestId('feedback-message').fill('Feedback with a bad screenshot')
    await page.getByTestId('feedback-file').setInputFiles({
      name: 'bad.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('not-a-real-image')
    })
    await expect(page.getByTestId('feedback-file-remove')).toBeVisible()

    await page.getByTestId('feedback-submit').click()

    // The error explains the problem and the recovery path; the unreadable file
    // is dropped (remove control hidden, input cleared) and Send is re-enabled
    // so the user is no longer stuck.
    await expect(page.getByTestId('feedback-status')).toContainText("Couldn't read that image")
    await expect(page.getByTestId('feedback-file-remove')).toBeHidden()
    await expect(page.getByTestId('feedback-file')).toHaveValue('')
    await expect(page.getByTestId('feedback-submit')).toBeEnabled()
  })

  // LIN-920: dropping a screenshot onto the drop zone must go through the same
  // intake path as the native picker — the selected-file chip appears with the
  // dropped filename and the remove control lights up.
  test('accepts a screenshot dropped onto the drop zone', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-file-chip')).toBeHidden()

    await dropFileOnZone(page, { name: 'dropped.png', type: 'image/png', bytes: [1, 2, 3] })

    await expect(page.getByTestId('feedback-file-chip')).toBeVisible()
    await expect(page.getByTestId('feedback-file-name')).toHaveText('dropped.png')
    await expect(page.getByTestId('feedback-file-remove')).toBeVisible()
  })

  // LIN-920: a dropped file cannot bypass the picker's 7MB cap — the shared
  // intake path rejects it with the same error and selects nothing.
  test('rejects an oversized dropped image with the same cap as the picker', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()

    // 7MB + 1 byte — one over MAX_IMAGE_BYTES.
    await dropFileOnZone(page, { name: 'huge.png', type: 'image/png', size: 7 * 1024 * 1024 + 1 })

    await expect(page.getByTestId('feedback-status')).toContainText('too large')
    await expect(page.getByTestId('feedback-file-chip')).toBeHidden()
    await expect(page.getByTestId('feedback-file-remove')).toBeHidden()
  })

  // LIN-920: pasting an image into the open popup routes through the same intake
  // path (e.g. right after a screenshot-to-clipboard capture).
  test('accepts a screenshot pasted into the popup', async ({ page, seedLocal }) => {
    const { urlKey } = await seedLocal()
    await enableWidget(page, urlKey)

    await page.getByTestId('nav-feedback-trigger').click()
    await expect(page.getByTestId('feedback-file-chip')).toBeHidden()

    await page.getByTestId('feedback-popup').evaluate((popup) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array([1, 2, 3])], 'pasted.png', { type: 'image/png' }))
      popup.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: dt }))
    })

    await expect(page.getByTestId('feedback-file-chip')).toBeVisible()
    await expect(page.getByTestId('feedback-file-name')).toHaveText('pasted.png')
  })

  // LIN-2298 — the class witness, inherited from LIN-2299/2296 and re-aimed.
  //
  // These sweeps were written for a defect that no longer exists: a fixed
  // `.feedback-fab` floating over the footer's own `feedback` toggle — the very
  // control that dismisses it — at the one scroll position a user is most
  // likely to be at. LIN-2299 fixed that with a horizontal reserve and pinned it
  // here; LIN-2298 then deleted the FAB outright on John's ruling, and with it
  // the reserve.
  //
  // The ruling was explicit that these tests SURVIVE the deletion: "keep their
  // rect-sweep tests as the class witness (they must still report zero overlaps
  // with the FAB gone)". So they are kept and pointed at the CLASS rather than
  // at one element: not "never intersects `.feedback-fab`" (which would now pass
  // vacuously — you cannot intersect an element that is not rendered) but
  // "never intersects ANY visible fixed overlay, at any 2px scroll offset".
  //
  // That is strictly stronger than what they asserted before, and it is the
  // version that earns its keep going forward: it goes red if ANYONE
  // reintroduces a floating element over this content, which is the actual
  // LIN-2272 class, rather than only if a specific deleted rule regresses.
  //
  // Still a REAL RECT SWEEP, never a computed-style assertion — a style-value
  // assertion is precisely what let LIN-2252's no-op pass CI green. Measured
  // before LIN-2299 at main 54116d21: 19 overlapping offsets at 320px, 18 at
  // 360, 18 at 390, 22 at 430; at 360 the toggle's right edge was 344.1 against
  // the FAB's 344.0.
  //
  // Because both the toggle and the widget mount are rendered from
  // lib/components/footer.js, ONE sweep here covers the whole ~30-page
  // footer-bearing surface — which is what closed the remainder of the LIN-2272
  // review's instance 3 ("no page other than live-console has any geometry-sweep
  // coverage for the FAB").
  test.describe('LIN-2298: no fixed overlay covers the footer controls, at any scroll offset', () => {
    for (const width of [320, 360, 390, 430]) {
      test(`the footer controls are clear of every fixed overlay (${width}px)`, async ({ page, seedLocal }) => {
        const { urlKey } = await seedLocal()
        await page.setViewportSize({ width, height: 844 })
        await enableWidget(page, urlKey)

        const result = await sweepFixedOverlaps(page, '[data-testid="frame-footer-privacy"]')
        // The sweep's walk found something. This is a NARROW guarantee — the
        // only candidate here is the top-pinned sticky nav, which can never
        // reach this bottom-anchored footer control, so it does not establish
        // that a failure was reachable. What it does catch is an empty walk,
        // which is not hypothetical: it is what surfaced the half-parsed-page
        // race `enableWidget` below now guards against. Detection capability
        // is underwritten by tests/e2e/overlay-sweep-control.spec.js; this
        // sweep is the regression net.
        expectSweepNotVacuous(expect, result, `footer theme toggle @${width}px`)
        expect(result.hits, describeHits(result)).toEqual([])
      })
    }

    // The `reset` control: an overlay covering it is the same defect as the covered toggle, not a cosmetic one. It reached
    // the FAB's band at 23 offsets at 430px before LIN-2299's reserve. LIN-4563: it left the footer for the Backlog page's
    // control line, so it is swept there.
    test('the reset control is clear of every fixed overlay too', async ({ page, seedLocal }) => {
      const { urlKey } = await seedLocal()
      await page.setViewportSize({ width: 430, height: 844 })
      await enableWidget(page, urlKey)
      await page.goto(`/workspace/${urlKey}/backlog`)
      await page.waitForLoadState('load')
      // Only the Backlog page renders `reset`; assert its presence rather than sweeping vacuously against a control that
      // is not there.
      await expect(page.locator('[data-testid="backlog-reset"]')).toHaveCount(1)

      const result = await sweepFixedOverlaps(page, '[data-testid="backlog-reset"]')
      expectSweepNotVacuous(expect, result, 'reset control @430px')
      expect(result.hits, describeHits(result)).toEqual([])
    })

    // What this adds over the sweeps: they iterate every offset INCLUDING max
    // scroll, so a non-overlap assertion here would be a strict subset of them.
    // The part that is NOT redundant is the PRECONDITION — that the footer is
    // actually on screen at max scroll, so the sweeps cannot have been passing
    // vacuously against a footer that never entered the viewport at all.
    test('the footer is genuinely on screen at max scroll, so the sweeps are not vacuous', async ({ page, seedLocal }) => {
      const { urlKey } = await seedLocal()
      await page.setViewportSize({ width: 360, height: 844 })
      await enableWidget(page, urlKey)

      const m = await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight)
        const toggle = document.querySelector('[data-testid="frame-footer-privacy"]').getBoundingClientRect()
        return { top: toggle.top, bottom: toggle.bottom, viewportH: window.innerHeight }
      })

      expect(m.top).toBeLessThan(m.viewportH)
      expect(m.bottom).toBeGreaterThan(0)
    })

    // The reserve LIN-2299 landed is GONE, and its absence is asserted rather
    // than assumed. A gated rule left behind after its gate can never match is
    // dead CSS that still reads as a live constraint; worse, an UNGATED version
    // of this same rule shipped twice and was measurably wrong both times (it
    // shoved the centred footer 56px off-centre on landing pages, and took
    // `.footer-deploy` from 2 lines to 4 on ~30 pages with the flag off). This
    // is the witness that the reserve is not merely inactive but absent.
    test('reserves NOTHING now the FAB is gone — with the widget ON', async ({ page, seedLocal }) => {
      const { urlKey } = await seedLocal()
      await page.setViewportSize({ width: 360, height: 844 })

      // Baseline: the same page's footer with the widget still OFF. A reserve for the FAB would be applied only when the
      // widget is on, so ON must equal this on both sides (a reserve on both sides would keep left == right and slip past a
      // symmetry check alone).
      const readFooter = () => page.evaluate(() => {
        const footer = getComputedStyle(document.querySelector('[data-testid="frame-footer"]'))
        return {
          left: footer.paddingLeft,
          right: footer.paddingRight,
          links: getComputedStyle(document.querySelector('.frame-footer__links')).paddingRight
        }
      })
      await page.goto(`/workspace/${urlKey}/${WIDGET_PAGE}`)
      await page.waitForLoadState('networkidle')
      const off = await readFooter()

      await enableWidget(page, urlKey)

      // Precondition: the widget really is on, so this is not vacuous.
      await expect(page.locator('#feedback-widget-root')).toHaveAttribute('data-enabled', 'true')

      // LIN-4566: the page (Settings) wears the frame's footer, whose gutter is the page's own on both sides; a reserve
      // for the FAB would show as a right gutter wider than the left, or a right pad on its links.
      const pads = await readFooter()
      expect(pads.right).toBe(pads.left)
      expect(pads.right).toBe(off.right)
      expect(pads.left).toBe(off.left)
      expect(pads.links).toBe('0px')
    })

    test('reserves NOTHING on a page that cannot show the widget at all (landing, legal)', async ({ page }) => {
      await page.goto('/test/clear-session')
      for (const width of [320, 360]) {
        await page.setViewportSize({ width, height: 844 })
        for (const path of ['/', '/privacy']) {
          await page.goto(path)
          await page.waitForLoadState('networkidle')
          const pad = await page.evaluate(() => {
            const el = document.querySelector('.footer-deploy')
            return el ? getComputedStyle(el).paddingRight : null
          })
          if (pad !== null) expect(pad, `${path} @${width}px`).toBe('0px')
        }
      }
    })
  })
})

// Synthesize a drag-and-drop of a single file onto the drop zone. Builds a real
// DataTransfer + File in the page so the widget's `dragCarriesFiles` / `drop`
// handlers see the same shape a browser would deliver. Pass `size` to fabricate
// an oversize file without allocating its bytes, or `bytes` for exact content.
async function dropFileOnZone(page, { name, type, bytes, size }) {
  await page.getByTestId('feedback-drop').evaluate((zone, spec) => {
    const content = spec.size != null
      ? new Uint8Array(spec.size)
      : new Uint8Array(spec.bytes || [])
    const file = new File([content], spec.name, { type: spec.type })
    const dt = new DataTransfer()
    dt.items.add(file)
    zone.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: dt }))
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt }))
  }, { name, type, bytes, size })
}

// Enable the flag in Settings (LIN-3848: the footer link is gone) and land on a
// page with the widget mounted AND hydrated.
//
// The wait is `toBeEnabled()`, not `toBeVisible()`, and that is load-bearing.
// The nav is server-rendered near the top of the document, so the trigger is
// visible while the rest of the page is still parsing
// (`document.readyState === 'loading'`). Measured, not theorised: with a
// visibility wait the geometry sweeps below ran against a half-parsed document
// (stylesheet not yet applied, so `.nav-bar` computed `static` and nothing
// qualified as an overlay) and "no overlaps" was true and meaningless.
// `toBeEnabled()` is the real readiness signal (LIN-2298): the trigger ships
// `disabled` and public/feedback-widget.js clears that only after the panel is
// built and the click handler bound.
const WIDGET_PAGE = 'settings'

async function enableWidget(page, urlKey) {
  // LIN-3848: Settings is the single place the widget is switched. The toggle
  // saves in place (AJAX, no reload) and the new state is read back from the
  // response, so waiting on '● on' waits on the saved flag.
  await page.goto(`/workspace/${urlKey}/settings/features`)
  await page.waitForLoadState('networkidle')
  await page.locator(SELECTORS.settings.switch('feedbackWidget')).click()
  await expect(page.locator(SELECTORS.settings.switch('feedbackWidget'))).toHaveText('● on')
  // LIN-4563: Home moved onto the frame (its trigger is in the rail's foot, its footer the frame's). LIN-4566 moved
  // Settings onto the frame too, so these specs read the rail's trigger (the same `nav-feedback-trigger`) and the frame's
  // footer there.
  await page.goto(`/workspace/${urlKey}/${WIDGET_PAGE}`)
  await page.waitForLoadState('networkidle')
  await expect(page.getByTestId('nav-feedback-trigger')).toBeEnabled()
  // `toBeEnabled()` can resolve at readyState 'interactive': /feedback-widget.js
  // is `defer`, its init runs on DOMContentLoaded, and it clears `disabled`
  // synchronously there. The sweep helper THROWS on a non-complete document, so
  // without this the DCL->load window would surface as a confusing hard error
  // rather than a wait. Narrow, but the failure is ugly and the fix is a line.
  await page.waitForLoadState('load')
}
