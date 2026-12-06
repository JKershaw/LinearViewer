// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Legal page renderers for Privacy Policy and Terms of Service.
 *
 * Renders full HTML documents with minimal legal text.
 * Public routes — no authentication required.
 *
 * LIN-4567 (LIN-4342 piece 6): both sit in the public frame. The page's name is its one h1 and its tab title
 * (`Privacy Policy · Harbour`); the frame draws the way back and the footer every page shares.
 */

import { renderPublicFrame } from './components/frame.js';
import { renderPlainColumn } from './components/plain-page.js';
import { HEARTBEAT_TTL_MS } from './consumer-heartbeat-store.js';
import { PUBLIC_COUNT_FLOOR } from './kpi-stats.js';
import { SESSION_TTL_SECONDS } from './session-options.js';
import { THEME_COOKIE_MAX_AGE_MS } from './user-preferences.js';

/**
 * Privacy page facts (LIN-3390). Every sentence on /privacy is traced to code or
 * infrastructure in the PR's sentence-to-source table. The processor and cookie
 * lists are exported so tests pin the data the page is built from.
 */

// The private deletion contact (LIN-3390 K5). tests/unit/render-legal.test.js fails if it is ever emptied.
export const PRIVACY_CONTACT_EMAIL = 'privacy@harbour.cat';
const CONTACT_PLACEHOLDER = '[private contact address to be confirmed]';

const DAY_SECONDS = 24 * 60 * 60;

function formatDuration(seconds) {
  const days = Math.round(seconds / DAY_SECONDS);
  if (days % 365 === 0) {
    const years = days / 365;
    return years === 1 ? '1 year' : `${years} years`;
  }
  return `${days} days`;
}

export const PRIVACY_COOKIES = [
  {
    name: 'connect.sid',
    purpose: 'keeps you signed in',
    lifetimeSeconds: SESSION_TTL_SECONDS
  },
  {
    name: 'theme',
    purpose: 'remembers light or dark mode',
    lifetimeSeconds: THEME_COOKIE_MAX_AGE_MS / 1000
  }
];

export const PRIVACY_PROCESSORS = [
  {
    name: 'Linear, GitHub and Jira (Atlassian)',
    role: 'your tracker, the source of your data. Harbour also writes comments, labels and status changes back when you ask it to.'
  },
  {
    name: 'Railway',
    role: 'hosts Harbour, its database and its server logs. Log retention is set by Railway, not by Harbour.'
  },
  {
    name: 'OpenRouter',
    role: 'receives task text and prompts for AI features, and routes each request to an AI model provider. Harbour does not restrict which provider OpenRouter uses.'
  },
  {
    name: 'Resend',
    role: 'sends email sign-in links, so it receives your email address.'
  },
  {
    name: 'Yap',
    role: 'carries Collective chat (yap.jkershaw.com). Collective is off by default, but any user can switch it on.'
  },
  {
    name: "The workspace owner's own machine and its AI coding tool",
    role: "runs happen there, through the tool the owner runs (for example Claude Code, which sends code and prompts to Anthropic). That machine, not Harbour, keeps the run's transcript and repository copy."
  }
];

const list = (items) => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;

/**
 * Render the Privacy Policy page
 * @param {Object} [options] - Render options
 * @param {Object} [options.deployInfo] - Deploy information (see lib/deploy-info.js)
 * @returns {string} Full HTML document
 */
export function renderPrivacyPolicy({ deployInfo } = {}) {
  const contact = PRIVACY_CONTACT_EMAIL
    ? `<a href="mailto:${PRIVACY_CONTACT_EMAIL}">${PRIVACY_CONTACT_EMAIL}</a>`
    : CONTACT_PLACEHOLDER;

  const stores = list([
    'The text of the tasks you work on: titles, descriptions, comments and labels, as read from your tracker.',
    'The prompts Harbour writes for you and the AI&rsquo;s full reply, every time.',
    'The history of each run: the prompt, the agent&rsquo;s progress messages and excerpts of its output (up to 2,000 characters each), and the decisions you make. Agent messages and prompts can quote code from your repository. Harbour does not keep a copy of the repository itself.',
    'Summaries, briefs and chats you save.',
    'Your account: your email address if you sign in by email, and the ids of your Linear, GitHub or Jira accounts.',
    'Server logs that carry workspace names and task ids.',
    // LIN-3637: the consumer heartbeat (lib/consumer-heartbeat.js allowlists these fields).
    'If you run a dispatch consumer, it reports its kind, a random per-process id, its platform, uptime, CPU count, load averages, free and total memory, its active and held session counts, when it last polled Harbour, the names of any workspaces it has paused because Harbour rejected their token, the runner contract version it follows, and how many of its stored sessions and queued reports still use the old step name, about once a minute. It reports no hostname, username, file path or run content.'
  ]);

  // LIN-4661 (LIN-1522): the durable stores hold envelopes (lib/credential-envelope.js:
  // owner-credentials, connections, user-preferences). LIN-4662: so do session rows (every
  // secret field, sealed by lib/session-codec.js), and a pending pick's carrier is unset by
  // the hourly cleanup once older than 30 minutes (PENDING_CARRIER_MAX_AGE_MS). LIN-4663
  // (decision-15b9423e): the Jira API token is sealed in its Connection row only, never in
  // a session (routes/jira-auth.js lands Basic connection-backed or fails; the codec drops a
  // session still holding one), and goes with the source's or account's delete paths. The last
  // line keeps the claim to what encryption does: the key sits in the same Railway
  // variables as MONGODB_URI (docs/incidents/2026-10-22-railway-security-disclosure.md).
  const tokens = list([
    'Linear and Jira: the access and refresh tokens from signing in, so Harbour can work for you while you are away. <strong>Stored encrypted</strong> in Harbour&rsquo;s database. While you are signed in, your session also holds the access token, <strong>encrypted</strong>, and while you finish linking (choosing a Jira site or confirming an account merge) the refresh token too, until you finish or until an hourly cleanup removes a pick left unfinished for more than 30 minutes.',
    'Jira API token (if you link Jira with an email and API token instead of signing in): <strong>stored encrypted</strong> in Harbour&rsquo;s database, and only there: your session does not hold it. It never expires, so Harbour keeps it until you remove that Jira source or delete your account.',
    'OpenRouter API key, if you connect OpenRouter: <strong>stored encrypted</strong> with your account. While you are signed in, your session also holds it, <strong>encrypted</strong>.',
    'GitHub: Harbour keeps the app&rsquo;s installation id and the installation token it is using, which expires within about an hour. The stored copy of that token is <strong>encrypted</strong>, and so is the copy your session holds. Your personal GitHub sign-in token is used once to identify you and is not kept.',
    'Encryption protects the stored tokens if Harbour&rsquo;s database alone leaks (a copy, a backup or an exposed database). The key is kept in the same hosting settings as the database&rsquo;s address, so it does not protect them if those settings leak. Backups taken before tokens were encrypted still hold them unencrypted.',
    'Harbour&rsquo;s own tokens (API tokens, runner tokens, share links, email sign-in links) are stored only as a one-way hash.'
  ]);

  const cookies =
    `<p>Harbour sets exactly two cookies:</p>` +
    list(PRIVACY_COOKIES.map((c) => `<code>${c.name}</code>: ${c.purpose}. Lasts ${formatDuration(c.lifetimeSeconds)}.`)) +
    `<p>There are no tracking or analytics cookies. Some display settings are kept in your browser&rsquo;s local storage and are never sent to Harbour.</p>`;

  const processors = list(PRIVACY_PROCESSORS.map((p) => `<strong>${p.name}</strong>: ${p.role}`));

  const access = list([
    'Access comes from your tracker. People who connect Harbour to the same Linear organisation, GitHub App installation or Jira site share that workspace&rsquo;s tasks, runs and history. Harbour checks this when you connect, not on every visit. A GitHub installation can cover more than one repository, and access to a repository is not re-checked afterwards.',
    'Harbour restricts the workspace&rsquo;s runner to its owner, whose own machine is the runner: starting work, halting and resuming, deleting or trimming queued work, and creating or revoking runner credentials. This is not yet airtight: runner tokens issued before these checks keep working until they expire or are revoked, and we have not swept every path that could reach the runner.',
    'A task link (<code>/t/&hellip;</code>) you share, and API or runner tokens you create, give access to whoever holds them until they expire or you revoke them. Task links do not expire on their own. Removing a workspace revokes the API tokens, dispatch tokens and task links that <em>you</em> made for it, and revokes the runner credentials you made for it only if you own the workspace. Signing out, a removal you did not make, and unlinking one provider from a workspace revoke none of these.',
    'Harbour&rsquo;s operator can see everything in the database.',
    // LIN-3703: N comes from the same constant the page's floor uses.
    `The public statistics page (<code>/kpis</code>) shows totals and counts only: a count below ${PUBLIC_COUNT_FLOOR} shows as &ldquo;fewer than ${PUBLIC_COUNT_FLOOR}&rdquo;, and it never shows names, workspace keys or content.`
  ]);

  const retention = list([
    'Task text, prompts, AI replies and run history are kept for the life of the service, except what a deletion request removes (see Getting your data deleted). This is on purpose: it is the record of what Harbour did. The one exception is prompt traces, the stored copy of each prompt and reply: they are kept forever unless the workspace owner chooses a shorter time (7 days, 30 days, 90 days or 1 year), and then traces older than that are deleted within the hour.',
    `Saved chats are kept until you delete them (up to 50 each). Summaries stop being served after ${formatDuration(7 * DAY_SECONDS)}, though the stored copy can remain until it is next read.`,
    // LIN-3637: derived from HEARTBEAT_TTL_MS so the page cannot drift from the store.
    `A consumer heartbeat is replaced by the next one and stops being served ${HEARTBEAT_TTL_MS / 60000} minutes after the last; the expired record is deleted by an hourly cleanup.`,
    `Sign-in tokens are kept until you remove the workspace, unlink the provider or ask for deletion. A session stops working after ${formatDuration(SESSION_TTL_SECONDS)}, but the expired session record, with its tokens, is deleted by an hourly cleanup.`
  ]);

  // LIN-3423: each item is traced to lib/account-erasure.js INVENTORY and the runbook
  // (docs/runbooks/account-erasure.md, sentence-to-source table). The second sentence
  // of the first item is pinned by render-legal.test.js; no response time is promised.
  const deletion = list([
    `Deletion is by request, not a button: write to ${contact} and choose a level. Removing a workspace deletes its stored sign-in tokens, not its history. What else it revokes is set out under &ldquo;Who can see it&rdquo;.`,
    '<strong>Standard</strong> removes your account, your email address, your sign-in identities and sessions, and the tokens and credentials you own. The history of your workspaces (tasks, prompts, AI replies and run records) stays as the workspace&rsquo;s record. That history keeps an internal id that no longer belongs to an account, and the history of a workspace you owned alone stays visible to anyone who later connects the same tracker workspace.',
    '<strong>Full wipe</strong> does everything Standard does and also deletes the history of workspaces you own alone. In workspaces shared with other people, the account id on your history is replaced by one placeholder shared by everyone who has asked, so it can no longer be tied to you; text you wrote and names you gave tokens stay.',
    'Neither level reaches your tracker&rsquo;s own copies, the services under &ldquo;Who processes it&rdquo;, server logs, host backups, or the confirmation email we send you.',
    `You should also revoke Harbour&rsquo;s access in Linear, GitHub or Atlassian, because removing a workspace does not do that for you.`
  ]);

  return renderPublicFrame({
    title: 'Privacy Policy',
    deployInfo,
    stylesheets: ['/style.css'],
    bodyClass: 'is-landing',
    followSystemTheme: true,
    content: renderPlainColumn({
      sections: [
        { kind: 'html', title: 'What Harbour stores', body: stores },
        { kind: 'html', title: 'Sign-in tokens', body: tokens },
        { kind: 'html', title: 'Cookies', body: cookies },
        { kind: 'html', title: 'Who processes it', body: processors },
        { kind: 'html', title: 'Who can see it', body: access },
        { kind: 'html', title: 'How long it is kept', body: retention },
        { kind: 'html', title: 'Getting your data deleted', body: deletion },
      ],
    }),
  });
}

/**
 * Render the Terms of Service page
 * @param {Object} [options] - Render options
 * @param {Object} [options.deployInfo] - Deploy information (see lib/deploy-info.js)
 * @returns {string} Full HTML document
 */
export function renderTermsOfService({ deployInfo } = {}) {
  return renderPublicFrame({
    title: 'Terms of Service',
    deployInfo,
    stylesheets: ['/style.css'],
    bodyClass: 'is-landing',
    followSystemTheme: true,
    content: renderPlainColumn({
      sections: [
        { kind: 'html', title: 'Service Description', body: `<p>Harbour is a web application for viewing and orchestrating work across your issue tracker. It supports Linear, GitHub, Jira and a local workspace, and you can sign in with Linear, GitHub or Jira, or with an email sign-in link, where this server offers them. Your data and how it is handled are described in the <a href="/privacy">Privacy Policy</a>.</p>` },
        { kind: 'html', title: 'No Warranty', body: `<p>This service is provided "as is" without warranty of any kind. We make no guarantees about availability, accuracy, or fitness for any particular purpose.</p>` },
        { kind: 'html', title: 'Your Responsibilities', body: `<p>You are responsible for the security of the accounts you connect to Harbour and for any activity that occurs through your authenticated session. You are also responsible for the API tokens, runner tokens and task share links you create: whoever holds one has access until it expires or is revoked.</p>` },
        { kind: 'html', title: 'Limitation of Liability', body: `<p>To the fullest extent permitted by law, we are not liable for any damages arising from your use of this service.</p>` },
        { kind: 'html', title: 'Changes to Terms', body: `<p>We may update these terms at any time. Continued use of the service constitutes acceptance of any changes.</p>` },
        { kind: 'html', title: 'Contact', body: `<p>For questions about these terms, open an issue at <a href="https://github.com/JKershaw/LinearViewer/issues">github.com/JKershaw/LinearViewer/issues</a>.</p>` },
      ],
    }),
  });
}
