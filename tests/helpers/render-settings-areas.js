// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Test helper for the per-area Settings pages (LIN-3846).
 *
 * `renderSettingsPage({ area })` renders one area (LIN-4759: the frame names the workspace, from `workspaces`). The older renderer tests assert
 * that a control "is on the Settings pages", not where, so `renderAllAreas` renders every
 * area and joins them: those assertions keep their meaning. Where in particular a control
 * lives is pinned by tests/unit/settings-areas-census.test.js (exactly one area each).
 * A test about one area passes `area` and gets that page alone.
 */
import { renderSettingsPage } from '../../lib/render-settings.js';
import { AREAS } from '../../lib/settings-areas.js';

export function renderAllAreas(options = {}) {
  if (options.area) return renderSettingsPage(options);
  return AREAS.map(a => renderSettingsPage({ ...options, area: a.id })).join('\n');
}

export { renderSettingsPage as renderOneArea };
