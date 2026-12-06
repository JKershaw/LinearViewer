// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The key row (LIN-3890, ui-pieces.md row 11): one key that can get into a workspace, built on
 * `drillRow`. The name leads, then the kind, the relative expiry and the last use. A problem is
 * flagged on the row itself (no owner, waiting), and Revoke is an ask in place with a real Confirm
 * and Cancel, sent through the DELETE route by the script transport.
 *
 * `now` is injected by the caller so a test can freeze the clock; `cancelHref` is the page Cancel
 * returns to; `testid` is the row's (Settings › Taking work names its rows by way, LIN-4698). Styles are owned by public/settings.css.
 */

import { escapeHtml } from '../utils/html.js';
import { formatRelativeTime } from '../render.js';
import { drillRow } from './settings-row.js';
import { askInPlace } from './settings-ask.js';

/** The expiry phrase both key rows share. */
function expiryPhrase(expiresAt, now) {
  return expiresAt ? `expires ${formatRelativeTime(expiresAt, now)}` : 'no expiry';
}

/** The last-use phrase both key rows share. */
function usedPhrase(lastUsedAt, now) {
  return lastUsedAt ? `last used ${formatRelativeTime(lastUsedAt, now)}` : 'never used';
}

/**
 * The Revoke block both key rows share: the ask in place (a real Confirm and Cancel, sent through
 * the DELETE route by the script transport), or the route's owner-only note when the viewer may
 * not revoke. `willHappen` and the `testid` prefix are the row's own.
 */
function revokeBlock(k, { willHappen, testid, cancelHref }) {
  return k.revoke.allowed
    ? askInPlace({
      summary: 'Revoke this key', willHappen,
      transport: 'script', method: 'DELETE', action: k.revoke.route, confirmLabel: 'Revoke key', tone: 'red',
      cancelHref, testid: `${testid}-revoke`
    })
    : `<p class="settings-note" data-testid="${testid}-owner-only">${escapeHtml(k.revoke.ownerOnlyNote)}</p>`;
}

export function keyRow(k, { now, cancelHref, testid = `settings-key-${k.source}` }) {
  const name = k.name || k.label || k.kind;
  const expiry = expiryPhrase(k.expiresAt, now);
  const used = usedPhrase(k.lastUsedAt, now);
  const flags = [!k.hasOwner && 'no owner · re-issue', k.waiting && 'waiting to be used'].filter(Boolean);
  const flagHtml = flags.map(f => `<span class="settings-row-flag" data-testid="settings-key-flag">${escapeHtml(f)}</span>`).join('');
  const revoke = revokeBlock(k, {
    willHappen: 'Anything using this key stops working. This cannot be undone.',
    testid: 'settings-key', cancelHref
  });
  const body = `
          <p class="settings-ask-text">${escapeHtml(k.can)}${k.label ? ` · ${escapeHtml(k.label)}` : ''}</p>${revoke}`;
  return drillRow({
    label: name,
    value: `${k.kind} · ${expiry} · ${used}`,
    flagHtml,
    bodyHtml: body, testid
  });
}

/**
 * A short-lived key's row (LIN-4690), one per lineage, in the list a "Copied prompts · N" or
 * "Made for runs · N" row opens (LIN-4699). It leads with the key's plain name (`k.name`, from
 * lib/key-words.js, never the raw label), then what it can do and, when the key is held to one
 * task, which. A copied key says when it was copied, when it was picked up (and from which
 * address, when the key list carries one: only for the copy's creator,
 * `ProxyTokenStore.listTokens`) or "not picked up yet", its last use across the lineage, and a
 * "tried again" flag when a refused exchange named it. A key with no copy behind it (an older
 * +proxy token) shows its expiry and last use. Revoke is the key row's ask, through the same
 * DELETE route, which ends the whole lineage (LIN-4689); its owner rule is the route's, stated
 * here only.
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
    // A run's key was made by Harbour, not copied by a person (LIN-4699); the pick-up is the same exchange.
    const verb = k.madeBy === 'run' ? 'made' : 'copied';
    const copied = c.copiedAt ? `${verb} ${at(c.copiedAt)}` : verb;
    const pickedUp = !c.pickedUp
      ? 'not picked up yet'
      : (c.pickedUpAt ? `picked up ${at(c.pickedUpAt)}` : 'picked up');
    const from = c.pickedUp && c.pickedUpFrom
      ? ` from <span class="settings-run-key-address" data-testid="settings-run-key-address">${escapeHtml(c.pickedUpFrom)}</span>`
      : '';
    const used = usedPhrase(c.lastUsedAt, now);
    facts = [
      line('copied', escapeHtml(copied)),
      line('pickup', `${escapeHtml(pickedUp)}${from}`),
      line('used', escapeHtml(used))
    ];
    value = `${k.kind} · ${copied} · ${pickedUp}`;
  } else {
    const used = usedPhrase(k.lastUsedAt, now);
    facts = [line('used', escapeHtml(used))];
    value = `${k.kind} · ${used}`;
  }
  const expiry = expiryPhrase(k.expiresAt, now);
  facts.push(line('expiry', escapeHtml(expiry)));
  const flagHtml = c?.triedAgain
    ? '<span class="settings-row-flag" data-testid="settings-run-key-tried-again" title="Someone presented this copy again after it was picked up. The second try was refused.">tried again</span>'
    : '';
  const revoke = revokeBlock(k, {
    willHappen: c
      ? `${k.madeBy === 'run' ? 'This run key' : 'This copy'} and every key picked up with it stop working. This cannot be undone.`
      : 'Anything using this key stops working. This cannot be undone.',
    testid: 'settings-run-key', cancelHref
  });
  const what = `${escapeHtml(k.can)}${k.ticket ? ` · <span data-testid="settings-run-key-ticket">for ${escapeHtml(k.ticket)}</span>` : ''}`;
  const body = `
          <p class="settings-ask-text" data-testid="settings-run-key-can">${what}</p>
          <p class="settings-ask-text settings-run-key-facts">${facts.join(' · ')}</p>${revoke}`;
  return drillRow({
    label: k.name || k.label || k.kind,
    value,
    flagHtml,
    bodyHtml: body,
    testid: 'settings-run-key',
    attrs: ` data-key-id="${escapeHtml(k.id)}"`
  });
}
