// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The page frame (LIN-4342, piece 1: LIN-4562).
 *
 * One renderer owns the chrome every page wears, so headings, tab titles, footers, the way back and search cannot
 * drift page by page again (the cause: ~35 renderers each assembled their own bar, header, footer and `<title>`).
 * A page hands `renderFrame` its place key, its name and its body, and keeps its own stylesheets and scripts.
 *
 * Signed in (`renderFrame`):
 *   - a skip link, the first Tab stop, landing in `<main id="main">`;
 *   - the rail (`<nav id="frame-rail">`): the wordmark, the workspace button (its menu switches, and has one "Add
 *     workspace" link to the account page's Add a workspace section, LIN-4705; never removes: removing lives in Settings), the link
 *     to /account for any viewer with an account (the email as its text when there is one; LIN-4759), the search form, the places in their groups
 *     from lib/places.js, the owner's Set up group (LIN-4697; for every owner, whatever their keys, LIN-4735), Settings
 *     at the foot, then the quiet AI status and the feedback trigger. No part of the rail reads key state (LIN-4735);
 *     on a phone the rail is the ☰ drawer, so the owner finds the same Set up group there;
 *   - the phone band (shown below 760px by public/frame.css): ☰, the page's name, what is waiting, and search (on Home,
 *     a hidden field Search opens, so a phone filters Home's rows as the rail's field does: LIN-4650);
 *   - `<main>`: the "← <parent>" way back on a drilled-in page, one h1 (the page's name) and its subtitle, the optional
 *     `filters` line, then the page's body;
 *   - the footer, identical on every page, public ones included (`renderFrameFooter`);
 *   - the tab title `<Page> · <Workspace>`.
 * The frame owns which workspace the page is in and what it is called (LIN-4759): it reads the session's workspaces from
 * the request being rendered (`frameRequest`, below), and names the workspace in the address by `workspaceLabel`
 * (lib/workspace-lookup.js: its name, else its urlKey) in the tab title, the workspace button, the menu and the phone
 * band, as the public band does. A caller never passes a name.
 * The workspace menu lists the workspaces that need reconnecting (LIN-4759, `frameReconnectLines`): the session's lost
 * list and the account's edge-held lines the last reconcile wrote onto the session, read from the session alone (no
 * database read per page). Each links to the account page's Reconnect section, and the button counts them.
 * Exactly one rail item carries `aria-current`: the page itself, else its parent.
 *
 * Signed out or public (`renderPublicFrame`): no rail; a band with the wordmark (to `/`, or to the viewer's Home when
 * signed in), a way back, and Sign in or, signed in, "Open your workspace" and Sign out (LIN-4672); the same `<main>` and footer; the tab title
 * `<Page> · Harbour`. The viewer comes from one helper, `frameViewer(session)`, so a route never decides it page by page;
 * LIN-4567 (piece 6) reads it from the request being rendered (`frameViewerContext`, mounted once in server.js), so the
 * shared error and sign-in pages, called from ~170 sites with no request in hand, pass nothing. The landing is the one
 * public page outside it (its hero is its h1, LIN-1508).
 *
 * The questions count and the queue count are drawn wherever they show (rail and band) with the same hooks
 * (`data-rulings-badge`, `data-queue-badge`), and public/common.js's updaters write every copy.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { escapeHtml } from '../utils/html.js';
import { renderPage } from './page.js';
import { renderActionControl } from './post-only.js';
import { SIGN_OUT_LABEL, SIGN_OUT_NOTE } from './sign-out.js';
import { renderPageHeader } from './page-header.js';
import { renderWordmark } from './wordmark.js';
import { renderDeployInfo, renderAiStatus, renderFeedbackMount } from './footer.js';
import { renderFeedbackTrigger } from './navbar.js';
import { renderAddWorkspaceLink } from './add-workspace.js';
import { findWorkspaceByUrlKey, workspaceLabel } from '../workspace-lookup.js';
import { isSignedIn } from '../public-routes.js';
import { ACCOUNT_EMAIL_FIELD, reconnectLinesOf } from '../session-codec.js';
import { lostWorkspaces } from '../workspace.js';
import { placeFor, litPlaceFor, placeHref, railFor, isDrilled } from '../places.js';
import { getArea, settingsAreaUrl } from '../settings-areas.js';
import { SEARCH_MAX_LENGTH } from '../home-rows.js';
import { getDeployInfo } from '../deploy-info.js';

/** The repository the footer's Source link and the deploy stamp's commit point at. */
const SOURCE_URL = 'https://github.com/JKershaw/LinearViewer';

/** The footer's reading links, in order. The same on every page; the page you are on is not marked here. */
const FOOTER_LINKS = Object.freeze([
  { href: '/library', text: 'Library', key: 'library' },
  { href: '/templates', text: 'Templates', key: 'templates' },
  { href: '/privacy', text: 'Privacy', key: 'privacy' },
  { href: '/terms', text: 'Terms', key: 'terms' },
  { href: SOURCE_URL, text: 'Source', key: 'source' },
]);

const SEPARATOR = ' · ';

/** De-duplicates a list, keeping the first of each. */
const unique = (list) => [...new Set(list)];

/**
 * The footer: Library, Templates, Privacy, Terms, Source, and the deploy stamp. Identical on every page, signed in or
 * not; nothing in it depends on the page, the viewer or the workspace.
 * @param {Object} [deployInfo] - lib/deploy-info.js
 * @returns {string}
 */
export function renderFrameFooter(deployInfo = {}) {
  const links = FOOTER_LINKS.map(link => `<a href="${escapeHtml(link.href)}" class="frame-footer__link" data-testid="frame-footer-${link.key}">${escapeHtml(link.text)}</a>`)
    .join(SEPARATOR);
  // The stamp only when the deploy says what it is; with neither, Source already links the repository.
  const stamp = (deployInfo.version || deployInfo.commit)
    ? `<span class="frame-footer__stamp" data-testid="frame-footer-stamp">${renderDeployInfo(deployInfo)}</span>`
    : '';
  return `<footer class="frame-footer" data-testid="frame-footer">
      <nav class="frame-footer__links" aria-label="About Harbour">${links}</nav>${stamp}
    </footer>`;
}

/**
 * The questions count: "N questions", linking to the questions on Home. Drawn hidden; public/common.js
 * (updateRulingsBadge, questionsWords) fills and shows every copy, and hides it at zero. The owner's (`owner`, LIN-4735),
 * as Home's Waiting on you, which it links to, is.
 */
function questionsCount(urlKey, where) {
  const href = `/workspace/${encodeURIComponent(urlKey)}/#waiting-on-you`;
  return `<a class="frame-count frame-count--needs-you rulings-badge hidden" data-rulings-badge data-url-key="${escapeHtml(urlKey)}" data-testid="${where}-questions" href="${escapeHtml(href)}" title="Open the questions waiting for you"><span class="rulings-count">0 questions</span></a>`;
}

/** The queue count on the Dispatch item, filled and shown by public/common.js (updateQueueBadge), hidden at zero. */
function queueCount(urlKey) {
  return `<span class="frame-count queue-count-badge hidden" data-queue-badge data-url-key="${escapeHtml(urlKey)}" data-testid="rail-queued"><span class="queue-count">0</span> queued</span>`;
}

/** One rail item. The lit place carries `aria-current`: `page` when it is the page, `true` when it is the parent. */
function railItem(place, { urlKey, lit, current, featureFlags }) {
  const isLit = lit && lit.key === place.key;
  const aria = isLit ? ` aria-current="${current ? 'page' : 'true'}"` : '';
  // LIN-4735: what is drawn beside an item follows who sees the item (`owner`), never key state, so a place that always
  // shows has no half that comes and goes with a key.
  const counts = (place.key === 'dispatch' && featureFlags.owner === true) ? ` ${queueCount(urlKey)}` : '';
  const link = `<a href="${escapeHtml(placeHref(place, urlKey))}" class="frame-rail__item${isLit ? ' is-lit' : ''}" data-testid="rail-place-${escapeHtml(place.key)}" data-place="${escapeHtml(place.key)}"${aria}><span class="frame-rail__label">${escapeHtml(place.label)}</span>${counts}</a>`;
  // Home carries what is waiting on you, as its own link beside the item (a link cannot hold a link).
  const beside = (place.key === 'home' && featureFlags.owner === true) ? questionsCount(urlKey, 'rail') : '';
  return `<li class="frame-rail__row">${link}${beside}</li>`;
}

/**
 * The workspace menu: switch to another workspace, or add one. Removing a workspace is not here (Settings ›
 * Workspace). Switching keeps the place when everyone can reach it there, else lands on Home.
 *
 * Adding is one link, "Add workspace", to the account page's Add a workspace section (LIN-4705,
 * lib/components/add-workspace.js), never a row per tracker: "+ GitHub" could mean a new workspace or GitHub added to
 * this one. Adding a tracker to this workspace is Settings › Sources. The link has its own class: a non-place rail link
 * is not a `.frame-rail__item` (docs/areas/front-end-pages.md, LIN-4697).
 */
function workspaceMenu({ workspaces, urlKey, lit, email = null, account = false, reconnect = [] }) {
  const list = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const active = findWorkspaceByUrlKey(list, urlKey);
  const name = workspaceLabel(active, urlKey);
  // A place every viewer reaches keeps its path on switch; a gated one may not exist for them there.
  const keepPath = lit && !isDrilled(lit.key) && lit.who({}) ? lit.path : '/';
  const switchRows = list.map(ws => {
    const isActive = ws === active;
    return `<li><a href="/workspace/${encodeURIComponent(ws.urlKey)}${keepPath}" class="frame-menu__row" data-testid="rail-workspace-${escapeHtml(ws.urlKey)}"${isActive ? ' aria-current="true"' : ''}><span class="frame-menu__mark" aria-hidden="true">${isActive ? '●' : '○'}</span>${escapeHtml(workspaceLabel(ws))}</a></li>`;
  }).join('');
  const addRow = `<li>${renderAddWorkspaceLink({ className: 'frame-menu__row frame-menu__add', testid: 'rail-workspace-add' })}</li>`;
  const lines = Array.isArray(reconnect) ? reconnect : [];
  const count = lines.length
    ? ` <span class="frame-workspace__reconnect" data-testid="rail-reconnect-count">${lines.length} to reconnect</span>`
    : '';
  return `<div class="frame-workspace">
        <button type="button" class="frame-workspace__toggle" id="frame-workspace-toggle" aria-expanded="false" aria-controls="frame-workspace-menu" data-testid="rail-workspace-toggle"><span class="frame-workspace__label">Workspace</span> <span class="frame-workspace__name">${escapeHtml(name)}</span>${count}</button>${accountLink({ email, account })}
        <div class="frame-menu" id="frame-workspace-menu" hidden data-testid="rail-workspace-menu">
          <ul class="frame-menu__list" aria-label="Switch workspace">${switchRows}</ul>${reconnectList(lines)}
          <ul class="frame-menu__list" aria-label="Add a workspace">${addRow}</ul>
        </div>
      </div>`;
}

/**
 * The menu's Needs reconnecting list (LIN-4759): one line per workspace to reconnect ({@link frameReconnectLines}),
 * each linking to the account page's Reconnect section, where it is reconnected or dismissed. A line is not a place
 * and not a workspace to switch to, so it has its own class (`frame-menu__reconnect`), never `.frame-rail__item`
 * (docs/areas/front-end-pages.md, LIN-4697) nor `.frame-menu__row` (the switch rows). Drawn whatever the viewer's role
 * or key state (LIN-4735); none to reconnect, no list.
 */
function reconnectList(lines) {
  if (!lines.length) return '';
  const rows = lines.map(line => {
    const key = line.urlKey || line.id;
    return `<li><a href="/account#reconnect" class="frame-menu__reconnect" data-testid="rail-reconnect-${escapeHtml(key)}"><span class="frame-menu__mark" aria-hidden="true">↻</span>${escapeHtml(line.name || key)}</a></li>`;
  }).join('');
  return `
          <ul class="frame-menu__list" aria-labelledby="frame-reconnect-heading" data-testid="rail-reconnect"><li class="frame-menu__heading" id="frame-reconnect-heading">Needs reconnecting</li>${rows}</ul>`;
}

/**
 * The way to your account page (LIN-4759): for any viewer with an account, email or not, so a session with no email
 * reaches /account by a link that says so, not only through Add workspace. Its text is the email when there is one
 * ("Signed in as …", LIN-4701), else "Your account". A session with no account (a PAT session) has no account page of
 * its own to open and gets none. Never gated on owner or key state: who you are is not a role (LIN-4735).
 */
function accountLink({ email = null, account = false }) {
  if (!email && !account) return '';
  const text = email
    ? `<span class="frame-workspace__label">Signed in as</span> <span class="frame-workspace__email" data-testid="rail-account-email">${escapeHtml(email)}</span>`
    : '<span class="frame-workspace__account">Your account</span>';
  return `
        <a class="frame-workspace__who" href="/account" data-testid="rail-account" title="Your account">${text}</a>`;
}

/**
 * The search form in the rail: it goes to the search page, which finds tasks in the workspace’s active projects. It is
 * the one search field; on Home, typing in it also filters the rows in front of you (public/home-filter.js, LIN-4650).
 */
function railSearch(urlKey, q = '') {
  return `<form class="frame-search" role="search" action="/workspace/${encodeURIComponent(urlKey)}/search" method="get" data-testid="rail-search">
        <input type="search" name="q" class="frame-search__input" aria-label="Search tasks" placeholder="Search tasks" value="${escapeHtml(q)}" maxlength="${SEARCH_MAX_LENGTH}" autocomplete="off" data-testid="rail-search-input">
      </form>`;
}

/**
 * The Set up group's links (LIN-4697): each is a Settings area, named by that area's own label (read from AREAS, never
 * retyped), with a word or two on what it is for. Taking work is where the Simple Dispatcher key is made and the Claude
 * Code runner is set up; Agent access is where agent keys are made by hand.
 */
export const SETUP_LINKS = Object.freeze([
  Object.freeze({ area: 'taking-work', hint: 'run queued work' }),
  Object.freeze({ area: 'agent-access', hint: 'keys for agents' }),
]);

// An area id that falls out of AREAS (a rename) fails here, once, naming the id, rather than as a bare TypeError on every
// framed page a keyless owner opens.
for (const { area } of SETUP_LINKS) {
  if (!getArea(area)) throw new Error(`SETUP_LINKS names the settings area "${area}", which is not in AREAS (lib/settings-areas.js)`);
}

/**
 * The Set up group (LIN-4697): where the owner sets things up. LIN-4735: it is drawn for every owner (`owner`,
 * lib/run-controls.js), whatever state any dispatcher, runner or agent key is in, and nothing in it reacts to a key, so
 * setting one up or letting one lapse never reshapes the rail. (Before, it showed only while no key was live, and the
 * owner's Tools appeared in its place: two shapes, switching at moments that did not match what the person did.) It sits
 * after the places, just above Settings, so an established owner's daily places lead and a fresh owner still has it in
 * view. It is not drawn for a member, and fails closed with `owner`.
 *
 * The group is not a place (lib/places.js): its links lead into Settings, whose rail item stays the one lit, so they
 * carry no `data-place` and no `aria-current`, and a class of their own (`frame-rail__setup-item`) that the item rule in
 * public/frame.css draws alike, so the rail's place counts and lit-item checks see only places.
 */
function railSetup(urlKey, featureFlags) {
  if (featureFlags.owner !== true) return '';
  const items = SETUP_LINKS.map(({ area, hint }) => {
    const { label } = getArea(area);
    return `<li class="frame-rail__row"><a href="${escapeHtml(settingsAreaUrl(urlKey, area))}" class="frame-rail__setup-item" data-testid="rail-setup-${escapeHtml(area)}"><span class="frame-rail__label">${escapeHtml(label)}</span> <span class="frame-rail__hint">${escapeHtml(hint)}</span></a></li>`;
  }).join('');
  return `
      ${railGroup({ key: 'setup', label: 'Set up', items, testid: 'rail-setup' })}`;
}

/** One titled group of the rail: its title names its list. The places' groups and the Set up group share it. */
function railGroup({ key, label, items, testid = null }) {
  const id = `frame-group-${key}`;
  return `<div class="frame-rail__group" data-group="${key}"${testid ? ` data-testid="${testid}"` : ''}>
        <span class="frame-rail__group-title" id="${id}">${escapeHtml(label)}</span>
        <ul class="frame-rail__list" aria-labelledby="${id}">${items}</ul>
      </div>`;
}

/**
 * The rail for one page and one person.
 * @returns {string}
 */
export function renderRail({ urlKey, workspaces = [], featureFlags = {}, openRouterSource = null, lit = null, current = false, q = '', email = null, account = false, reconnect = [] } = {}) {
  const groups = railFor(featureFlags);
  const body = groups.filter(g => g.key !== 'settings').map(group => railGroup({
    key: group.key,
    label: group.label,
    items: group.places.map(place => railItem(place, { urlKey, lit, current, featureFlags })).join(''),
  })).join('\n      ');
  const foot = groups.find(g => g.key === 'settings');
  const footItems = foot ? foot.places.map(place => railItem(place, { urlKey, lit, current, featureFlags })).join('') : '';
  // The feedback trigger (LIN-2298) at the rail's foot; renderFrame always draws its mount.
  const feedback = featureFlags.feedbackWidget === true ? renderFeedbackTrigger() : '';
  return `<nav class="frame-rail" id="frame-rail" aria-label="Places" data-testid="frame-rail">
      <div class="frame-rail__top">
        ${renderWordmark({ context: 'rail', href: `/workspace/${encodeURIComponent(urlKey)}/` })}
        ${workspaceMenu({ workspaces, urlKey, lit, email, account, reconnect })}
        ${railSearch(urlKey, q)}
      </div>
      ${body}${railSetup(urlKey, featureFlags)}
      <div class="frame-rail__foot">
        <ul class="frame-rail__list" aria-label="Settings">${footItems}</ul>
        <div class="frame-rail__status">${renderAiStatus(openRouterSource, urlKey)}${feedback}</div>
      </div>
    </nav>`;
}

/**
 * Home's band field (LIN-4650): on a phone, Search opens this field in the band instead of leaving, and typing filters
 * Home's rows as the rail's field does (public/home-filter.js keeps the two in step). Drawn hidden; the script shows it,
 * so without JS the band's Search link is the way. Enter submits to the search page, like the rail's form.
 */
function bandFind(urlKey) {
  return `<form class="frame-band__find" role="search" action="/workspace/${encodeURIComponent(urlKey)}/search" method="get" hidden data-testid="frame-band-find">
        <input type="search" name="q" class="frame-search__input" aria-label="Filter tasks on Home" placeholder="Filter tasks" maxlength="${SEARCH_MAX_LENGTH}" autocomplete="off" data-testid="frame-band-search-input">
      </form>`;
}

/** The phone band: ☰, the page's name, what is waiting, and search. Hidden on desktop by public/frame.css. */
function band({ urlKey, pageName, featureFlags, place, label }) {
  const waiting = featureFlags.owner === true ? questionsCount(urlKey, 'band') : '';
  const find = place === 'home' ? `\n      ${bandFind(urlKey)}` : '';
  // LIN-4701 (D8): the band says where you are beside the page's name; who you are is in the rail. LIN-4759: always, by the
  // same label as the tab and the workspace button (a workspace with no name is its urlKey).
  const where = label ? `\n      <span class="frame-band__where" data-testid="frame-band-workspace">${escapeHtml(label)}</span>` : '';
  return `<header class="frame-band" data-testid="frame-band">
      <button type="button" class="frame-band__menu" aria-label="Open the menu" aria-controls="frame-rail" aria-expanded="false" data-testid="frame-band-menu">☰</button>
      <span class="frame-band__name" data-testid="frame-band-name">${escapeHtml(pageName)}</span>${where}
      ${waiting}
      <a class="frame-band__search" href="/workspace/${encodeURIComponent(urlKey)}/search" data-testid="frame-band-search">Search</a>${find}
    </header>`;
}

/** `<main>`: the way back, the page's one h1 and subtitle, the filter line, then the body. */
function main({ pageName, subtitle, subtitleHtml, back, filters, content, mainAttrs = '' }) {
  const backHtml = back
    ? `<a class="frame-back" href="${escapeHtml(back.href)}" data-testid="frame-back">← ${escapeHtml(back.label)}</a>`
    : '';
  const filtersHtml = filters ? `\n      ${filters}` : '';
  return `<main id="main" class="frame-main" tabindex="-1" data-testid="frame-main"${mainAttrs ? ` ${mainAttrs}` : ''}>
      ${backHtml}${renderPageHeader({ title: pageName, subtitle, subtitleHtml, headerClass: 'frame-head' })}${filtersHtml}
      ${content}
    </main>`;
}

const SKIP_LINK = '<a class="frame-skip" href="#main" data-testid="frame-skip">Skip to the page</a>';

/** The page's own scripts with common.js first (the counts' updaters live there) and frame.js last. */
function frameScripts(scripts) {
  const rest = scripts.filter(s => s !== '/common.js');
  return ['/common.js', ...rest, { module: '/frame.js' }];
}

/** The page's own sheets with style.css first and frame.css last, so the frame's layout has the last word. */
function frameSheets(stylesheets) {
  return unique(['/style.css', ...stylesheets, '/frame.css']);
}

/**
 * The `<body>` attribute ProxyToggle.isActive (public/common.js) reads: whether a Copy from the opened task appends the
 * agent block. The person's `proxyDefault`; unset means ON and only an explicit false is off (LIN-2944 P3 addendum 16).
 * The one spelling of the rule: every page that mounts a prompt passes this as (part of) its `bodyAttrs`, and a landing
 * or guest page omits it (LIN-4637, where the task page had none).
 * @param {boolean|undefined} proxyDefault
 * @returns {string}
 */
export function proxyActiveAttr(proxyDefault) {
  return `data-proxy-active="${proxyDefault !== false ? 'true' : 'false'}"`;
}

/**
 * Render a signed-in page in the frame.
 *
 * @param {Object} opts
 * @param {string} opts.place - a place or drilled-in key from lib/places.js (an unknown key throws)
 * @param {string} [opts.title] - the page's name: the h1, the band and the tab title. Defaults to the registry label.
 * @param {string} [opts.subtitle] - the line under the h1 (escaped)
 * @param {string} [opts.subtitleHtml] - the line under the h1, pre-built (raw)
 * @param {string} [opts.from] - a task page's parent: 'home' or 'backlog' (where the person came from)
 * @param {string} opts.urlKey - the workspace
 * @param {Array} [opts.workspaces] - the session's workspaces, for the menu and the workspace's label. Defaults to the
 *   request's (currentFrameWorkspaces); a non-empty list passed in wins (tests render outside a request)
 * @param {Object} [opts.featureFlags] - requestFeatureFlags(req)
 * @param {string|null} [opts.openRouterSource]
 * @param {Object} [opts.deployInfo]
 * @param {Object} [opts.dispatchDefaults] - for the feedback widget's mount
 * @param {string} [opts.filters] - the page filter line (navbar.js renderFilterLine)
 * @param {string} [opts.q] - the search text, echoed in the rail's field (the search page)
 * @param {string} [opts.content] - the page's body
 * @param {string[]} [opts.stylesheets] - the page's sheets (style.css is added first, frame.css last)
 * @param {Array<string|{module: string}>} [opts.scripts] - the page's scripts (common.js first, frame.js last)
 * @param {string} [opts.bodyClass]
 * @param {string} [opts.bodyAttrs]
 * @param {string} [opts.headExtra]
 * @param {string} [opts.htmlComment] - a comment for agents reading the source (lib/components/page.js)
 * @param {{globalVar: string, value: *}} [opts.embeddedData]
 * @param {string} [opts.mainAttrs] - extra attributes on `<main>` (raw; LIN-4707: Home's `data-home-fill`)
 * @param {Object} [opts.viewer] - who is looking (frameViewer); defaults to the request's (currentFrameViewer)
 * @param {boolean} [opts.account] - whether the viewer has an account, for the rail's account link (LIN-4759); defaults
 *   to the request's (currentFrameHasAccount)
 * @param {Array} [opts.reconnect] - the workspaces to reconnect, for the workspace menu (LIN-4759, frameReconnectLines);
 *   defaults to the request's (currentFrameReconnectLines)
 * @returns {string} the complete document
 */
export function renderFrame({
  place, title, subtitle, subtitleHtml, from,
  urlKey, workspaces = [], featureFlags = {}, openRouterSource = null, deployInfo = {}, dispatchDefaults = {},
  filters = '', q = '', content = '', stylesheets = [], scripts = [], bodyClass, bodyAttrs, headExtra, htmlComment, embeddedData,
  viewer = currentFrameViewer(), account = currentFrameHasAccount(), reconnect = currentFrameReconnectLines(), mainAttrs = '',
} = {}) {
  const entry = placeFor(place);
  if (!entry) throw new Error(`renderFrame: ${JSON.stringify(place)} is not in lib/places.js`);
  if (!urlKey) throw new Error('renderFrame: a signed-in page needs its urlKey (renderPublicFrame draws the public frame)');
  const pageName = title || entry.label;
  const lit = litPlaceFor(entry.key, { from, flags: featureFlags });
  // The page is its own lit place only when the rail shows it; otherwise it is drilled in under what is lit, and the
  // way back goes there (a drilled-in page, or a gated page reached by its URL or a link).
  const current = lit?.key === entry.key;
  const back = !current && lit ? { href: placeHref(lit, urlKey), label: lit.label } : null;
  // LIN-4759: the frame names the workspace itself, from the session's list (the request's unless a caller passes one).
  const list = frameWorkspaces(workspaces);
  const label = frameWorkspaceLabel({ urlKey, workspaces: list });
  const feedbackMount = renderFeedbackMount(urlKey, featureFlags, dispatchDefaults);
  return renderPage({
    title: `${escapeHtml(pageName)} · ${escapeHtml(label)}`,
    stylesheets: frameSheets(stylesheets),
    bodyClass: ['frame-body', bodyClass].filter(Boolean).join(' '),
    bodyAttrs: [`data-place="${escapeHtml(entry.key)}"`, bodyAttrs].filter(Boolean).join(' '),
    headExtra,
    htmlComment,
    embeddedData,
    scripts: frameScripts(scripts),
    content: `${SKIP_LINK}
  <div class="frame" data-testid="frame">
    ${band({ urlKey, pageName, featureFlags, place: entry.key, label })}
    ${renderRail({ urlKey, workspaces: list, featureFlags, openRouterSource, lit, current, q, email: viewer?.email || null, account, reconnect })}
    <div class="frame-scrim" data-testid="frame-scrim" hidden></div>
    <div class="frame-page">
    ${main({ pageName, subtitle, subtitleHtml, back, filters, content, mainAttrs })}
    ${renderFrameFooter(deployInfo)}
    </div>
  </div>${feedbackMount}`,
  });
}

/**
 * Who is looking at a public page, from the session alone: signed in (with a Home to go back to) or not. The one
 * helper every public route passes through, so no page decides it for itself. A signed-in account with no workspace
 * yet (an email-only sign-in, LIN-1892) is signed in too: its home is the account home, `/account`.
 * @param {Object|null|undefined} session - req.session
 * @returns {{signedIn: boolean, homeHref: string|null, workspaceName: string|null, account?: boolean}}
 */
export function frameViewer(session) {
  // "Signed in" is the gate's rule (isSignedIn, lib/public-routes.js), asked once; what follows only finds a Home.
  if (!isSignedIn(session)) return { signedIn: false, homeHref: null, workspaceName: null };
  // LIN-4701 (D8): who is signed in, for the band. The account's email, kept on the session by the email sign-in and
  // every workspace reconcile (ACCOUNT_EMAIL_FIELD, lib/session-codec.js); absent for an account with none.
  const accountEmail = session?.[ACCOUNT_EMAIL_FIELD];
  const email = typeof accountEmail === 'string' && accountEmail ? { email: accountEmail } : {};
  const workspaces = Array.isArray(session?.workspaces) ? session.workspaces.filter(w => w?.urlKey) : [];
  if (workspaces.length === 0) {
    if (session?.accountId) return { signedIn: true, homeHref: '/account', workspaceName: null, account: true, ...email };
    return { signedIn: true, homeHref: null, workspaceName: null };
  }
  const active = workspaces.find(w => w.id && w.id === session.activeWorkspaceId) || workspaces[0];
  // LIN-4759: the public band names the active workspace by the same label as every signed-in page (never blank).
  return { signedIn: true, homeHref: `/workspace/${encodeURIComponent(active.urlKey)}/`, workspaceName: workspaceLabel(active), ...email };
}

/**
 * LIN-4567 (piece 6): the request a public page is rendered for, so the viewer reaches the public frame through one
 * seam instead of every route. About 170 call sites render the shared pages of lib/render-pages.js (renderErrorPage and
 * its kin) from deep in the auth flows, with no request in hand; threading a viewer through each would be the
 * page-by-page decision the plan rules out. `frameViewerContext` is mounted once in server.js, after the session
 * middleware, and `renderPublicFrame` reads the viewer from it when its caller passes none.
 *
 * Outside a request (a unit test calling a renderer, a background job) there is no store and the page is drawn for a
 * signed-out viewer: the band then says Sign in, and `/` takes a signed-in person to their Home anyway.
 */
const frameRequest = new AsyncLocalStorage();

/** Express middleware: render this request's public pages for its own session. */
export function frameViewerContext(req, res, next) {
  frameRequest.run(req, next);
}

/** The viewer of the request being rendered (frameViewer over its session), or signed out outside a request. */
export function currentFrameViewer() {
  return frameViewer(frameRequest.getStore()?.session);
}

/**
 * LIN-4759: does this session belong to a signed-in account (so it has an account page)? Asked apart from
 * {@link frameViewer}, whose answer is the public band's and is pinned whole by its tests: having an account is not
 * part of who-and-where. A PAT session (workspaces, no account) answers false.
 * @param {Object|null|undefined} session - req.session
 * @returns {boolean}
 */
export function frameHasAccount(session) {
  return isSignedIn(session) && typeof session?.accountId === 'string' && session.accountId.length > 0;
}

/** LIN-4759: the list the frame reads: a non-empty list a caller passes (a test), else the request's. */
function frameWorkspaces(workspaces) {
  return Array.isArray(workspaces) && workspaces.length ? workspaces : currentFrameWorkspaces();
}

/**
 * LIN-4759: the label the frame draws for the workspace in the address (tab title, workspace button, phone band), for a
 * page whose own words name it too (Settings: "Removing <name>", "Add a tracker to <name>"), so the two cannot differ.
 * @param {{urlKey: string, workspaces?: Array}} opts - `workspaces` as renderFrame takes it
 * @returns {string}
 */
export function frameWorkspaceLabel({ urlKey, workspaces = [] } = {}) {
  return workspaceLabel(findWorkspaceByUrlKey(frameWorkspaces(workspaces), urlKey), urlKey);
}

/** LIN-4759: the session's workspaces for the request being rendered (entries with a urlKey); none outside a request. */
export function currentFrameWorkspaces() {
  const list = frameRequest.getStore()?.session?.workspaces;
  return Array.isArray(list) ? list.filter(w => w?.urlKey) : [];
}

/** {@link frameHasAccount} for the request being rendered; false outside a request. */
export function currentFrameHasAccount() {
  return frameHasAccount(frameRequest.getStore()?.session);
}

/**
 * LIN-4759: the workspaces this session needs to reconnect, for the workspace menu, from the session alone: its lost
 * list (lib/workspace.js `lostWorkspaces`) and the account's edge-held lines the last reconcile wrote
 * (`reconnectLinesOf`, lib/session-codec.js). One line per workspace (by id or urlKey), lost first. A workspace the
 * session holds is not one (it opens here), as on the account page (lib/account-workspace-restore.js
 * `accountPageViewOf`); the workspace in the address is not left out (a page can name one it cannot open).
 * @param {Object|null|undefined} session - req.session
 * @returns {Array<{id: string|null, urlKey: string|null, provider: string|null, name: string}>}
 */
export function frameReconnectLines(session) {
  const held = Array.isArray(session?.workspaces) ? session.workspaces.filter(Boolean) : [];
  const same = (a, b) => Boolean((a.id && b.id && a.id === b.id) || (a.urlKey && b.urlKey && a.urlKey === b.urlKey));
  const lines = [];
  const add = (line) => {
    if (held.some(w => same(w, line)) || lines.some(l => same(l, line))) return;
    lines.push(line);
  };
  for (const entry of lostWorkspaces(session)) {
    add({ id: entry.id || null, urlKey: entry.urlKey, provider: entry.provider || null, name: entry.name || entry.urlKey });
  }
  for (const line of reconnectLinesOf(session)) add({ ...line, name: line.urlKey || line.id });
  return lines;
}

/** {@link frameReconnectLines} for the request being rendered; none outside a request. */
export function currentFrameReconnectLines() {
  return frameReconnectLines(frameRequest.getStore()?.session);
}

/**
 * LIN-4701 (D8): the band's "who and where": the signed-in email and the active workspace, each only when known.
 * Empty for a viewer with neither (a PAT session, an account with no email and no workspace).
 * @param {{email?: string, workspaceName?: string|null}} viewer
 * @returns {string}
 */
function whoAndWhere(viewer) {
  const parts = [];
  if (viewer?.email) parts.push(`<span class="frame-who__email" data-testid="frame-who-email">${escapeHtml(viewer.email)}</span>`);
  if (viewer?.workspaceName) parts.push(`<span class="frame-who__workspace" data-testid="frame-who-workspace">${escapeHtml(viewer.workspaceName)}</span>`);
  if (!parts.length) return '';
  return `<span class="frame-who" data-testid="frame-who">${parts.join(SEPARATOR)}</span>`;
}

/**
 * Render a public or signed-out page in the public frame: no rail, a band with the wordmark, a way back, and Sign in
 * (or, signed in, "Open your workspace"), then the same `<main>` and footer as every page.
 *
 * @param {Object} opts
 * @param {string} opts.title - the page's name: the h1 and the tab title (`<Page> · Harbour`)
 * @param {string} [opts.subtitle]
 * @param {string} [opts.subtitleHtml]
 * @param {{signedIn: boolean, homeHref: string|null, account?: boolean}} [opts.viewer] - frameViewer(req.session);
 *   defaults to the viewer of the request being rendered (currentFrameViewer)
 * @param {{href: string, label: string}} [opts.back] - the way back; defaults to Harbour's front page, or the viewer's Home
 * @param {string} [opts.signIn] - the sign-in control(s), pre-built (a preview passes its own CTAs); defaults to one link
 * @param {Object} [opts.deployInfo] - defaults to this deploy's (lib/deploy-info.js), so a page whose caller has none
 *   (the ~170 shared error pages) draws the same footer as every other; pass `{}` for a page pinned byte for byte
 * @param {string} [opts.content]
 * @param {string[]} [opts.stylesheets]
 * @param {Array<string|{module: string}>} [opts.scripts]
 * @param {string} [opts.bodyClass]
 * @param {string} [opts.headExtra]
 * @param {boolean} [opts.followSystemTheme] - a signed-out page follows the system's dark preference (lib/components/page.js)
 * @param {{globalVar: string, value: *}} [opts.embeddedData] - a preview's data for its client (LIN-4564: Swipe, Swim, Ship)
 * @returns {string} the complete document
 */
export function renderPublicFrame({
  title, subtitle, subtitleHtml, viewer = currentFrameViewer(), back, signIn, deployInfo = getDeployInfo(),
  content = '', stylesheets = [], scripts = [], bodyClass, headExtra, followSystemTheme = false, embeddedData,
} = {}) {
  if (!title) throw new Error('renderPublicFrame: a page needs its name');
  const signedIn = viewer?.signedIn === true && !!viewer.homeHref;
  const home = signedIn ? viewer.homeHref : '/';
  // The way back: Harbour's front page, or, signed in, the viewer's own Home (or account home).
  const way = back || (signedIn ? { href: viewer.homeHref, label: viewer.account ? 'Your account' : 'Home' } : { href: '/', label: 'Harbour' });
  // LIN-4672: a signed-in person on ANY public page, an error page above all, can always sign out. The band's other
  // action goes to the viewer's Home, which for a workspace whose credential is broken is the page that failed.
  const action = signedIn
    ? `${whoAndWhere(viewer)}<a class="frame-public__action" href="${escapeHtml(viewer.homeHref)}" data-testid="frame-open-workspace">${viewer.account ? 'Your account' : 'Open your workspace'}</a>${renderActionControl({ href: '/logout', label: SIGN_OUT_LABEL, className: 'frame-public__action frame-public__button', attrs: `title="${escapeHtml(SIGN_OUT_NOTE)}" data-testid="frame-sign-out"` })}`
    : (signIn || '<a class="frame-public__action" href="/" data-testid="frame-sign-in">Sign in</a>');
  return renderPage({
    title: `${escapeHtml(title)} · Harbour`,
    stylesheets: frameSheets(stylesheets),
    bodyClass: ['frame-body', 'frame-body--public', bodyClass].filter(Boolean).join(' '),
    headExtra,
    followSystemTheme,
    embeddedData,
    scripts: unique(scripts),
    content: `${SKIP_LINK}
  <div class="frame frame--public" data-testid="frame">
    <header class="frame-public" data-testid="frame-public-band">
      ${renderWordmark({ context: 'rail', href: home })}
      <a class="frame-back frame-public__back" href="${escapeHtml(way.href)}" data-testid="frame-back">← ${escapeHtml(way.label)}</a>
      <span class="frame-public__actions">${action}</span>
    </header>
    <div class="frame-page">
    ${main({ pageName: title, subtitle, subtitleHtml, back: null, filters: '', content })}
    ${renderFrameFooter(deployInfo)}
    </div>
  </div>`,
  });
}
