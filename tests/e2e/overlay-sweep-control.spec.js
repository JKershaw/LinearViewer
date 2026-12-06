// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../fixtures/test-base.js'
import { sweepFixedOverlaps, describeHits, expectSweepNotVacuous } from '../fixed-overlay-sweep.js'
import { withHomeFiller } from '../fixtures/local-harness.js'

// LIN-4563: the frame footer's Privacy link, on Home (which sits in the frame since LIN-4342 piece 2).
const FOOTER_TARGET = '[data-testid="frame-footer-privacy"]'

// LIN-2298 — the POSITIVE CONTROL for tests/fixed-overlay-sweep.js.
//
// Every other consumer of that helper asserts a NEGATIVE: "this content is
// covered by nothing". A negative assertion is only worth the machinery behind
// it, and this ticket family exists because of a guard that asserted the right
// thing and proved nothing (LIN-2252's `padding-bottom` no-op passed CI green).
//
// The LIN-2298 review found that exact shape reproduced inside the new guard:
// with the FAB deleted there is no visible fixed element left on the swept
// pages, so the candidate set was empty and every sweep would have passed
// identically had the helper's body been `return []`. Mutation-checking the
// helper by hand (restoring the deleted FAB — 118 offsets, scrollY 590–824)
// showed the machinery worked THAT DAY, but nothing in the suite kept it
// working. This spec is that missing evidence, run on every CI pass.
//
// It deliberately does NOT test the product. It injects overlays into a real
// page and asserts the sweep reports them, so the negative assertions
// elsewhere mean something. If this file goes red, every other sweep result in
// the suite is suspect regardless of what it says.
test.describe('LIN-2298: the overlay sweep can actually detect an overlay', () => {
  // Inject a fixed overlay sitting over a footer control's own band (a legal link since LIN-3846 moved the theme link to Settings). The
  // overlay mimics the FAB this ticket deleted (83x32 at a 16px bottom inset),
  // but its horizontal position is taken from the target's measured rect rather
  // than a hardcoded right edge: the footer's legal row reflows when a link is
  // added (LIN-3345 added `library`), which moves the toggle and would leave a
  // fixed right-inset overlay covering nothing. Deriving x from the target
  // keeps this control measuring the sweep's geometry, not the footer's order.
  async function injectOverlay(page, selector) {
    await page.evaluate((selector) => {
      const target = document.querySelector(selector)
      const r = target.getBoundingClientRect()
      const width = Math.max(83, r.width)
      const left = Math.min(Math.max(0, r.left), Math.max(0, window.innerWidth - width - 16))
      const el = document.createElement('div')
      el.setAttribute('data-testid', 'sweep-control-overlay')
      el.style.cssText = `position:fixed;left:${left}px;bottom:16px;width:${width}px;height:32px;background:#2563eb;z-index:1000`
      document.body.appendChild(el)
    }, selector)
  }

  // Run at every width the real sweeps use. Detection capability is not
  // width-independent — the target's own geometry moves — so proving it at 360
  // and asserting it at 320/390/430 was a gap the re-review named.
  for (const width of [320, 360, 390, 430]) {
  test(`reports a fixed overlay placed over the swept target, and stays silent once it is gone (${width}px)`, async ({ page, seedLocal, localWorkerUrlKey }) => {
    // LIN-4120: Home draws no project sections, so the seed makes the page tall enough to scroll the sweep.
    const { urlKey } = await seedLocal(withHomeFiller({ projects: [], issues: [] }, localWorkerUrlKey))
    await page.setViewportSize({ width, height: 844 })
    await page.goto(`/workspace/${urlKey}/`)
    await page.waitForLoadState('networkidle')

    // LIN-4563: Home sits in the frame, so the control sweeps the frame's footer (the
    // footer every page will share); the call shape is the one
    // tests/e2e/feedback-widget.spec.js uses on the old footer.
    const target = FOOTER_TARGET

    await injectOverlay(page, target)
    const withOverlay = await sweepFixedOverlaps(page, target)
    expect(
      withOverlay.candidates,
      `injected overlay must be a candidate; saw: ${withOverlay.candidates.join(', ')}`
    ).toContain('sweep-control-overlay')
    expect(
      withOverlay.hits.length,
      `a fixed overlay in the target's band MUST be reported over the footer theme toggle — ${describeHits(withOverlay)}`
    ).toBeGreaterThan(0)
    expect(withOverlay.hits.every(h => h.overlay === 'sweep-control-overlay')).toBe(true)

    // And the negative half: remove it and the same sweep goes quiet. Without
    // this, a helper that reported an overlap unconditionally would also pass
    // the assertion above.
    await page.evaluate(() => document.querySelector('[data-testid="sweep-control-overlay"]').remove())
    const without = await sweepFixedOverlaps(page, target)
    expect(without.candidates).not.toContain('sweep-control-overlay')
    expect(
      without.hits.filter(h => h.overlay === 'sweep-control-overlay'),
      'removing the overlay must remove its hits'
    ).toEqual([])
  })
  }

  test('reports EVERY overlay covering the target at an offset, not just the first', async ({ page, seedLocal, localWorkerUrlKey }) => {
    // The re-review's blocking finding: the sweep used to `break` after the
    // first overlapping overlay in document order. Combined with a call site
    // that filtered a known-benign overlay out of the hits, that made any
    // SECOND overlay at the same offsets invisible — the exact "assertion that
    // cannot fail" this branch keeps arguing against.
    //
    // The Observation acceptance no longer filters anything, so it would fail
    // on the first hit regardless; this is what keeps the helper itself honest
    // if a caller ever does tolerate one overlay again.
    // LIN-4120: Home draws no project sections, so the seed makes the page tall enough to scroll the sweep.
    const { urlKey } = await seedLocal(withHomeFiller({ projects: [], issues: [] }, localWorkerUrlKey))
    await page.setViewportSize({ width: 360, height: 844 })
    await page.goto(`/workspace/${urlKey}/`)
    await page.waitForLoadState('networkidle')

    await page.evaluate(() => {
      const target = document.querySelector('[data-testid="frame-footer-privacy"]')
      const r = target.getBoundingClientRect()
      const width = Math.max(120, r.width)
      const left = Math.min(Math.max(0, r.left), Math.max(0, window.innerWidth - width - 16))
      for (const id of ['overlay-one', 'overlay-two']) {
        const el = document.createElement('div')
        el.setAttribute('data-testid', id)
        // Same band, so both cover the target at the same scroll offsets.
        el.style.cssText = `position:fixed;left:${left}px;bottom:16px;width:${width}px;height:40px;background:#2563eb;z-index:1000`
        document.body.appendChild(el)
      }
    })

    const result = await sweepFixedOverlaps(page, FOOTER_TARGET)
    const named = new Set(result.hits.map(h => h.overlay))
    expect(
      [...named].sort(),
      `both overlays must be reported, not just the first in document order — ${describeHits(result)}`
    ).toEqual(['overlay-one', 'overlay-two'])
  })

  test('sweeps sticky overlays too, not just fixed ones', async ({ page, seedLocal }) => {
    // LIN-4563: on a framed page at a phone width the band (`.frame-band`) is
    // `position: sticky; top: 0` (it took the old `.nav-bar`'s place). A sweep blind to sticky would let the prose claim
    // "nothing floats over this content" while the header does exactly that,
    // which is what review round 1 objected to. This pins that sticky is in the
    // candidate vocabulary at all.
    //
    // No caller excludes or tolerates the nav — every sweep asserts a flat
    // zero. It simply never reaches those targets, which is measured rather
    // than assumed (see the Observation acceptance).
    const { urlKey } = await seedLocal()
    await page.setViewportSize({ width: 360, height: 844 })
    await page.goto(`/workspace/${urlKey}/`)
    await page.waitForLoadState('networkidle')

    await expect(page.locator('.frame-band')).toBeVisible()
    const position = await page.evaluate(() => getComputedStyle(document.querySelector('.frame-band')).position)
    // Guard the guard: if the band ever stops being sticky this test would
    // silently stop covering the sticky branch.
    expect(position, '.frame-band is expected to be sticky at 360px — see public/frame.css').toBe('sticky')

    const result = await sweepFixedOverlaps(page, FOOTER_TARGET)
    expectSweepNotVacuous(expect, result, 'dashboard footer')
    expect(
      result.candidates.some(c => String(c).includes('frame-band')),
      `sticky .frame-band must appear as a sweep candidate; saw: ${result.candidates.join(', ')}`
    ).toBe(true)
  })

  test('expectSweepNotVacuous fails when there is nothing to sweep against', async ({ page, seedLocal }) => {
    // The vacuity guard must itself be able to fire, or it is one more
    // assertion that always passes.
    const { urlKey } = await seedLocal()
    await page.goto(`/workspace/${urlKey}/`)
    await page.waitForLoadState('networkidle')

    const empty = { hits: [], candidates: [] }
    expect(() => expectSweepNotVacuous(expect, empty)).toThrow()
    expect(describeHits(empty)).toContain('vacuous')
  })
})
