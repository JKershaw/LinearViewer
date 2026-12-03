import { test, expect } from '@playwright/test';
import { SELECTORS } from '../helpers.js';

// LIN-980 (UI audit G) made the unauthenticated home page a bespoke page, NOT
// rendered through render.js's project-tree renderer. LIN-4649 trimmed it to the
// harbour.cat brand hero with its sign-in buttons, three short steps, the agent
// hand-off block and links to the Archive, the Library and Lighthouse.

test.describe('Landing Page (bespoke showcase)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => localStorage.clear());
  });

  test('renders the Harbour brand hero as the page heading', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('[data-testid="landing-hero"]')).toBeVisible();
    await expect(page.locator('h1.landing-wordmark')).toContainText('harbour');
    await expect(page.locator('.landing-mark svg')).toBeVisible();
    // Body is flagged is-landing so the landing token remap + grid apply.
    await expect(page.locator('body')).toHaveClass(/is-landing/);
  });

  test('does NOT render the fake project-tree landing', async ({ page }) => {
    await page.goto('/');
    // The old landing rendered content/landing.md through the tree renderer.
    // The showcase replaces it — no project rows on the home page.
    await expect(page.locator('.project-header')).toHaveCount(0);
    await expect(page.locator('.project')).toHaveCount(0);
    await expect(page.locator('.landing-showcase')).toBeVisible();
  });

  test('drops the shared top bar on the homepage — hero is the sole sign-in path (LIN-1508)', async ({ page }) => {
    await page.goto('/');
    // The redundant landing top bar (projects / local workspace / sign in /
    // GitHub) is removed on the homepage: the hero below already carries the
    // primary sign-in CTAs, so the bar was pure duplication. The swipe/swim
    // previews carry their sign-in path in the public frame's band (LIN-4564);
    // the landing, the frame's named exception, draws no band and no rail.
    await expect(page.locator(SELECTORS.nav.publicBand)).toHaveCount(0);
    await expect(page.locator(SELECTORS.nav.rail)).toHaveCount(0);
    await expect(page.locator('nav a.login')).toHaveCount(0);
    // The hero carries the directly-reachable Linear sign-in CTA instead.
    const linearCta = page.locator('[data-testid="landing-cta-linear"]');
    await expect(linearCta).toBeVisible();
    await expect(linearCta).toHaveAttribute('href', '/auth/linear');
    // The hero header itself carries no legacy reset chrome.
    await expect(page.locator('header .reset-view')).toHaveCount(0);
  });

  // LIN-1890 close-out, ledger items 1–2. The plan's R1 recorded "no configured
  // Jira CTA is rendered by a real server" and "no test drives /auth/jira/oauth
  // as HTTP" as harness LIMITATIONS. Both were false: this Playwright server IS
  // Jira-OAuth-configured (playwright.config.js's webServer sets the three
  // JIRA_* presence-only placeholders), so the CTA renders here today and the
  // entry route answers. They were UNASSERTED, not unavailable — which is a
  // missing test, not a missing mechanism. These two assertions are the fix, and
  // they close the entry chain end to end: the CTA a Jira-only human actually
  // clicks → the route it points at → Harbour's own redirect to Atlassian.
  test('the configured server renders the Jira entry CTA, and it reaches Atlassian (LIN-1890)', async ({ page }) => {
    await page.goto('/');
    const jiraCta = page.locator('[data-testid="landing-cta-jira"]');
    await expect(jiraCta).toBeVisible();
    // `mode=new` is the landing entry point. Omitting it would still work (the
    // route defaults to `new`), but the CTA states its intent explicitly, and an
    // add-source URL appearing here would be a real bug — it would bind onto
    // some other workspace instead of bootstrapping one.
    await expect(jiraCta).toHaveAttribute('href', '/auth/jira/oauth?mode=new');

    // The HTTP leg. Stops at Harbour's own redirect — no live Atlassian app
    // exists (D3) and none is contacted, same bound as settings-providers.spec.js.
    const begin = await page.request.get('/auth/jira/oauth?mode=new', { maxRedirects: 0 });
    expect(begin.status()).toBe(302);
    const consent = new URL(begin.headers()['location']);
    expect(consent.origin).toBe('https://auth.atlassian.com');
    expect(consent.pathname).toBe('/authorize');
    expect(consent.searchParams.get('client_id')).toBeTruthy();

    // LIN-2210 close-out ledger item 1: the Jira CTA must not fall back to a bare
    // default link beside the filled Linear CTA and the outlined GitHub CTA. LIN-3980
    // moved every sign-in button onto the shared .btn, so the look now comes from
    // that one rule. Assert PARITY with a GitHub sibling, not palette literals, so
    // this survives a palette change while still catching a dropped class: markup-only
    // assertions (visible + href, above) do not.
    //
    // This webServer deliberately runs with no GITHUB_* configured (see
    // settings-providers.spec.js's "not configured on this server" assertion),
    // so no live GitHub CTA exists here. Compare against a same-class sibling inserted
    // next to the real Jira CTA instead: it carries the same classes, so it picks up
    // the identical .btn rules and the same ancestor context, and the result is real
    // browser-computed CSS rather than a hardcoded value.
    const parity = await page.evaluate(() => {
      const jira = document.querySelector('[data-testid="landing-cta-jira"]');
      const synthetic = document.createElement('a');
      synthetic.className = jira.className.replace('landing-cta-jira', 'landing-cta-github');
      jira.parentElement.appendChild(synthetic);
      const read = el => {
        const s = getComputedStyle(el);
        return { backgroundColor: s.backgroundColor, color: s.color, borderColor: s.borderColor };
      };
      const result = { jira: read(jira), github: read(synthetic) };
      synthetic.remove();
      return result;
    });
    expect(parity.jira).toEqual(parity.github);
  });

  test('shows the trimmed page: the steps, then the Archive, Library and Lighthouse links (LIN-4649)', async ({ page }) => {
    await page.goto('/');
    const steps = page.locator('[data-testid="landing-steps"] li');
    await expect(steps).toHaveCount(3);
    for (const [id, href] of [['archive', '/archive/2'], ['library', '/library'], ['lighthouse', 'https://lighthouse.harbour.cat']]) {
      await expect(page.locator(`[data-testid="landing-${id}-link"]`)).toBeVisible();
      await expect(page.locator(`[data-testid="landing-${id}-link"]`)).toHaveAttribute('href', href);
    }
    // Nothing of the old showcase is left. These sections were removed in LIN-4649, so the
    // count-0 checks pin the removal rather than a class that can no longer appear by chance.
    for (const id of ['landing-loop', 'landing-observation', 'landing-swim', 'landing-prompt', 'landing-try', 'landing-providers', 'landing-library', 'landing-lighthouse', 'landing-archive']) {
      await expect(page.locator(`[data-testid="${id}"]`)).toHaveCount(0);
    }
    const text = await page.locator('body').innerText();
    expect(text).not.toMatch(/\$|OpenRouter|free tier/i);
    // The public landing names no Harbour OS and links no os.harbour.cat (LIN-4487).
    await expect(page.locator('a[href="https://os.harbour.cat"]')).toHaveCount(0);
  });

  // LIN-4568: the landing draws the footer every page shares. LIN-4649 took the swim section, and with it the
  // landing's links to the signed-out Swim and Swipe previews, off the page; the public frame's band links them.
  test('the footer is the one every page shares, and the landing links no preview', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator(SELECTORS.nav.footer)).toBeVisible();
    await expect(page.locator(SELECTORS.nav.footerLink('source'))).toHaveAttribute('href', 'https://github.com/JKershaw/LinearViewer');
    await expect(page.locator(SELECTORS.nav.footer)).not.toContainText('previews');
    await expect(page.locator('main a[href="/swim"], main a[href="/swipe"]')).toHaveCount(0);
  });

  test('the email-enabled server renders "Continue with email" in the hero (LIN-1892)', async ({ page }) => {
    // The Playwright server runs EMAIL_TRANSPORT=capture under NODE_ENV=test, so
    // isEmailSignInAvailable() is true here; absence (the default everywhere
    // else) is pinned at unit level (tests/unit/landing-hero.test.js).
    const emailCta = page.locator('[data-testid="landing-cta-email"]');
    await expect(emailCta).toBeVisible();
    await expect(emailCta).toHaveAttribute('href', '/auth/email');
    await expect(emailCta).toHaveText('Continue with email');
  });

  test('hero sign-in CTA is a directly reachable link', async ({ page }) => {
    await page.goto('/');
    const linearCta = page.locator('[data-testid="landing-cta-linear"]');
    await expect(linearCta).toBeVisible();
    await expect(linearCta).toHaveAttribute('href', '/auth/linear');
    await linearCta.focus();
    await expect(linearCta).toBeFocused();
  });

  test('does not show a logout link (unauthenticated)', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('a.logout')).not.toBeVisible();
  });

  // LIN-3345: the Library is discoverable from the homepage; LIN-4649 made it one link, after the Archive.
  test('the three links run Archive, Library, Lighthouse, and the two on this server resolve', async ({ page, request }) => {
    await page.goto('/');
    const ids = await page.locator('main a[data-testid$="-link"]').evaluateAll((els) => els.map((e) => e.dataset.testid));
    expect(ids).toEqual(['landing-archive-link', 'landing-library-link', 'landing-lighthouse-link']);
    for (const id of ['landing-archive-link', 'landing-library-link']) {
      const href = await page.locator(`[data-testid="${id}"]`).getAttribute('href');
      const res = await request.get(href);
      expect(res.status(), href).toBe(200);
    }
  });
});

// LIN-3345: the footer's Library link reaches the Library from every
// footer-bearing page. LIN-4567: /templates sits in the public frame, whose footer (the one every page shares) names it
// "Library"; LIN-4568 gave the landing the same footer.
test.describe('Footer Library link (LIN-3345)', () => {
  for (const [path, selector, text] of [['/', SELECTORS.nav.footerLink('library'), 'Library'], ['/templates', SELECTORS.nav.footerLink('library'), 'Library']]) {
    test(`from ${path} the footer library link opens /library`, async ({ page }) => {
      await page.goto(path);
      const link = page.locator(selector);
      await expect(link).toBeVisible();
      await expect(link).toHaveText(text);
      await link.click();
      await expect(page).toHaveURL(/\/library$/);
      await expect(page.locator('[data-testid="library-search-input"]')).toBeVisible();
    });
  }
});

// The landing is dark-safe: with no stored theme it follows the OS colour scheme
// through the one dark mechanism (the pre-paint script sets .theme-dark, LIN-3980).
// This guards the LIN-980 regression where the semantic layer (--text/--card …)
// was not re-bound for the landing's dark path, leaving section titles near-black
// on a dark background. We assert the section heading text is LIGHT under dark.
test.describe('Landing Page (dark scheme)', () => {
  test.use({ colorScheme: 'dark' });

  test('section text remains light on the dark background', async ({ page }) => {
    await page.goto('/');
    // LIN-4649: the steps, the agent block's title and a link title are the page's own text-on-surface pairings.
    for (const selector of ['[data-testid="landing-steps"] li', '[data-testid="landing-agent-prompt"] .lx-section__title', '.lx-link__title']) {
      const title = page.locator(selector).first();
      await expect(title).toBeVisible();
      const luminance = await title.evaluate((el) => {
        const m = getComputedStyle(el).color.match(/\d+/g).map(Number);
        // Rec. 601 luma — high ⇒ light text (readable on dark).
        return 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2];
      });
      expect(luminance).toBeGreaterThan(160);
    }
  });
});

// LIN-3980 Done-when: the first screen carries every sign-in option. The 3002 twin
// is the server with GitHub, Jira and email all configured (Linear is always
// offered), so the four-option case runs there. (LIN-4649 removed the second
// copy of the buttons at the end of the page, with the "Try it yourself" section.)
test.describe('Landing with all four sign-in options (LIN-3980)', () => {
  test.use({ baseURL: 'http://localhost:3002' });

  test('at 390×844 the plain sentence and the Linear button are inside the first screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    const plain = page.locator('[data-testid="landing-plain"]');
    const linear = page.locator('[data-testid="landing-cta-linear"]');
    for (const id of ['landing-cta-github', 'landing-cta-jira', 'landing-cta-email']) {
      await expect(page.locator(`[data-testid="${id}"]`)).toBeVisible();
    }
    for (const el of [plain, linear]) {
      await expect(el).toBeVisible();
      const box = await el.boundingBox();
      expect(box.y + box.height).toBeLessThanOrEqual(844);
    }
    // The Linear ink resolves through --on-brand (white on the deep-teal light --brand, LIN-4009), not a raw hex.
    expect(await linear.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(255, 255, 255)');
  });
});
