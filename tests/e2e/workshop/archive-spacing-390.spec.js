// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from '../../fixtures/test-base.js';
import { measure } from '../../fixtures/spacing-audit.js';

/**
 * LIN-4664: spacing on the archive's first page, at a phone and a desktop width (moved from the public pages of
 * tests/e2e/lin-4664-spacing-390.spec.js by LIN-4762, LIN-4608 P2). The archive is private material the public tree
 * does not ship (plan-c5bab815 decision 1). It is measured signed out, with the same measures (tests/fixtures/spacing-audit.js).
 */
const WIDTHS = [390, 1280];
const ARCHIVE = ['/archive/1'];

test.describe('LIN-4664 spacing on the archive', () => {
  for (const width of WIDTHS) {
    test(`no list, edge or row-gap spacing faults on the archive at ${width}px`, async ({ browser }, testInfo) => {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, baseURL: testInfo.project.use.baseURL });
      const anon = await ctx.newPage();
      const faults = [];
      const notes = [];
      const unreached = [];
      for (const p of ARCHIVE) {
        const resp = await anon.goto(p);
        if (!resp || resp.status() >= 400) { unreached.push(`public ${p} ${resp?.status()}`); continue; }
        await measure(anon, `public ${p}`, faults, notes);
      }
      await ctx.close();
      for (const n of notes) testInfo.annotations.push({ type: 'viewport-edge', description: n });
      expect(unreached, 'the archive renders').toEqual([]);
      expect(faults, `spacing faults at ${width}px`).toEqual([]);
    });
  }
});
