/**
 * The key row (LIN-3890, ui-pieces.md row 11): one key that can get into a workspace, built on
 * `drillRow`. The name leads, then the kind, the relative expiry and the last use. A problem is
 * flagged on the row itself (no owner, waiting), and Revoke is an ask in place with a real Confirm
 * and Cancel, sent through the DELETE route by the script transport.
 *
 * `now` is injected by the caller so a test can freeze the clock; `cancelHref` is the page Cancel
 * returns to. Styles are owned by public/settings.css.
 */

import { escapeHtml } from '../utils/html.js';
import { formatRelativeTime } from '../render.js';
import { drillRow } from './settings-row.js';
import { askInPlace } from './settings-ask.js';

export function keyRow(k, { now, cancelHref }) {
  const name = k.label || k.kind;
  const expiry = k.expiresAt ? `expires ${formatRelativeTime(k.expiresAt, now)}` : 'no expiry';
  const used = k.lastUsedAt ? `last used ${formatRelativeTime(k.lastUsedAt, now)}` : 'never used';
  const flags = [!k.hasOwner && 'no owner · re-issue', k.waiting && 'waiting to be used'].filter(Boolean);
  const flagHtml = flags.map(f => `<span class="settings-row-flag" data-testid="settings-key-flag">${escapeHtml(f)}</span>`).join('');
  const revoke = k.revoke.allowed
    ? askInPlace({
      summary: 'Revoke this key', willHappen: 'Anything using this key stops working. This cannot be undone.',
      transport: 'script', method: 'DELETE', action: k.revoke.route, confirmLabel: 'Revoke key', tone: 'red',
      cancelHref, testid: 'settings-key-revoke'
    })
    : `<p class="settings-note" data-testid="settings-key-owner-only">${escapeHtml(k.revoke.ownerOnlyNote)}</p>`;
  const body = `
          <p class="settings-ask-text">${escapeHtml(k.can)}${k.label ? ` · ${escapeHtml(k.label)}` : ''}</p>${revoke}`;
  return drillRow({
    label: name,
    value: `${k.kind} · ${expiry} · ${used}`,
    flagHtml,
    bodyHtml: body, testid: `settings-key-${k.source}`
  });
}

/**
 * A run key's row (LIN-4690), one per lineage, in the list the "Run keys · N" row opens. A
 * copied key says when it was copied, when it was picked up (and from which address, when the
 * key list carries one: only for the copy's creator, `ProxyTokenStore.listTokens`) or "not
 * picked up yet", its last use across the lineage, and a "tried again" flag when a refused
 * exchange named it. A run key with no copy behind it (an older +proxy token) shows its expiry
 * and last use. Revoke is the key row's ask, through the same DELETE route, which ends the
 * whole lineage (LIN-4689); its owner rule is the route's, stated here only.
 *
 * The address is drawn only from `k.copy.pickedUpFrom`: this renderer never asks who is viewing.
 */
export function runKeyRow(k, { now, cancelHref }) {
  const c = k.copy;
  const at = (iso) => formatRelativeTime(iso, now);
  const line = (testid, html) => `<span class="settings-run-key-fact" data-testid="settings-run-key-${testid}">${html}</span>`;
  let facts;
  let value;
  if (c) {
    const copied = c.copiedAt ? `copied ${at(c.copiedAt)}` : 'copied';
    const pickedUp = !c.pickedUp
      ? 'not picked up yet'
      : (c.pickedUpAt ? `picked up ${at(c.pickedUpAt)}` : 'picked up');
    const from = c.pickedUp && c.pickedUpFrom
      ? ` from <span class="settings-run-key-address" data-testid="settings-run-key-address">${escapeHtml(c.pickedUpFrom)}</span>`
      : '';
    const used = c.lastUsedAt ? `last used ${at(c.lastUsedAt)}` : 'never used';
    facts = [
      line('copied', escapeHtml(copied)),
      line('pickup', `${escapeHtml(pickedUp)}${from}`),
      line('used', escapeHtml(used))
    ];
    value = `${copied} · ${pickedUp}`;
  } else {
    const used = k.lastUsedAt ? `last used ${at(k.lastUsedAt)}` : 'never used';
    facts = [line('used', escapeHtml(used))];
    value = used;
  }
  const expiry = k.expiresAt ? `expires ${at(k.expiresAt)}` : 'no expiry';
  facts.push(line('expiry', escapeHtml(expiry)));
  const flagHtml = c?.triedAgain
    ? '<span class="settings-row-flag" data-testid="settings-run-key-tried-again" title="Someone presented this copy again after it was picked up. The second try was refused.">tried again</span>'
    : '';
  const revoke = k.revoke.allowed
    ? askInPlace({
      summary: 'Revoke this key',
      willHappen: c
        ? 'This copy and every key picked up with it stop working. This cannot be undone.'
        : 'Anything using this key stops working. This cannot be undone.',
      transport: 'script', method: 'DELETE', action: k.revoke.route, confirmLabel: 'Revoke key', tone: 'red',
      cancelHref, testid: 'settings-run-key-revoke'
    })
    : `<p class="settings-note" data-testid="settings-run-key-owner-only">${escapeHtml(k.revoke.ownerOnlyNote)}</p>`;
  const body = `
          <p class="settings-ask-text settings-run-key-facts">${facts.join(' · ')}</p>${revoke}`;
  return drillRow({
    label: k.label || k.kind,
    value,
    flagHtml,
    bodyHtml: body,
    testid: 'settings-run-key',
    attrs: ` data-key-id="${escapeHtml(k.id)}"`
  });
}
