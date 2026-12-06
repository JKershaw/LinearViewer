// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3980 outcome 6, as LIN-4568 (LIN-4342 piece 7) left it: the landing draws the footer every page shares
 * (renderFrameFooter, lib/components/frame.js), so a visitor on `/` meets the same Library, Templates, Privacy, Terms and
 * Source as everywhere else. The previews the old landing footer named ("previews: swipe · swim") moved to the swim
 * section, which LIN-4649 removed; the public frame's band (LIN-4564) links them now.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLandingPage } from '../../lib/render-landing.js';
import { renderFrameFooter } from '../../lib/components/frame.js';

const DEPLOY = { version: 'v9', commit: 'abcdef1234567' };

test('the landing footer is the frame footer, byte for byte', () => {
  const html = renderLandingPage({ deployInfo: DEPLOY });
  assert.ok(html.includes(renderFrameFooter(DEPLOY)), 'the shared footer, unchanged');
  assert.equal(html.match(/<footer\b/g).length, 1, 'one footer');
  assert.doesNotMatch(html, /page-footer|footer-actions|previews:/, 'the old footer and its preview row are gone');
});

// LIN-4649: the swim section, and its Swim and Swipe preview buttons, left the landing. The previews are reached
// from the public frame's band (LIN-4564) and by URL; the landing's footer still names no previews.
test('the landing links no preview, and its footer names none', () => {
  const html = renderLandingPage({});
  assert.doesNotMatch(html, /data-testid="landing-preview-/);
  assert.doesNotMatch(html.slice(html.indexOf('<footer')), /href="\/(swim|swipe)"/);
});

test('the landing loads the frame sheet that styles the footer', () => {
  assert.match(renderLandingPage({}), /href="\/frame\.css"/);
});
