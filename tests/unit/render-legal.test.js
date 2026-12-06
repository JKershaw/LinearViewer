// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-3390: pins the privacy page to the data it is built from, so the facts that
 * can drift mechanically (cookie lifetimes, processors, token handling) cannot.
 *
 * Run with: node --test tests/unit/render-legal.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  renderPrivacyPolicy,
  renderTermsOfService,
  PRIVACY_COOKIES,
  PRIVACY_PROCESSORS,
  PRIVACY_CONTACT_EMAIL
} from '../../lib/render-legal.js';
import { PUBLIC_COUNT_FLOOR } from '../../lib/kpi-stats.js';
import { HEARTBEAT_TTL_MS } from '../../lib/consumer-heartbeat-store.js';
import { SESSION_TTL_SECONDS } from '../../lib/session-options.js';
import { THEME_COOKIE_MAX_AGE_MS } from '../../lib/user-preferences.js';

const html = renderPrivacyPolicy();
const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('privacy page', () => {
  test('names every processor', () => {
    const names = PRIVACY_PROCESSORS.map((p) => p.name).join(' | ');
    for (const n of ['Linear', 'GitHub', 'Jira', 'Railway', 'OpenRouter', 'Resend', 'Yap', 'Claude Code']) {
      assert.ok(names.includes(n) || PRIVACY_PROCESSORS.some((p) => p.role.includes(n)), `processor ${n} missing from list`);
      assert.ok(text.includes(n), `${n} missing from rendered page`);
    }
  });

  test('lists exactly the two cookies, with lifetimes derived from the constants', () => {
    assert.deepStrictEqual(PRIVACY_COOKIES.map((c) => c.name), ['connect.sid', 'theme']);
    assert.strictEqual(PRIVACY_COOKIES[0].lifetimeSeconds, SESSION_TTL_SECONDS);
    assert.strictEqual(PRIVACY_COOKIES[1].lifetimeSeconds * 1000, THEME_COOKIE_MAX_AGE_MS);
    assert.match(text, /connect\.sid : keeps you signed in\. Lasts 30 days/);
    assert.match(text, /theme : remembers light or dark mode\. Lasts 1 year/);
  });

  test('discloses the consumer heartbeat and its retention (LIN-3637)', () => {
    assert.match(text, /dispatch consumer, it reports its kind, a random per-process id, its platform, uptime, CPU count, load averages, free and total memory, its active and held session counts, when it last polled Harbour, the names of any workspaces it has paused because Harbour rejected their token, the runner contract version it follows, and how many of its stored sessions and queued reports still use the old step name, about once a minute/);
    assert.match(text, /reports no hostname, username, file path or run content/);
    assert.match(text, new RegExp(`heartbeat is replaced by the next one and stops being served ${HEARTBEAT_TTL_MS / 60000} minutes after the last; the expired record is deleted by an hourly cleanup`));
  });

  test('says no stored token is unencrypted, and own tokens are hashed (LIN-4662)', () => {
    // LIN-4662: the session copies (Linear/Jira access token, Jira API token, OpenRouter key,
    // GitHub installation token) are encrypted now too, so no line says a token is unencrypted.
    const unencrypted = html.match(/<strong>(?:Stored )?unencrypted<\/strong>/gi) || [];
    assert.strictEqual(unencrypted.length, 0);
    assert.match(text, /own tokens .* one-way hash/);
  });

  test('says the durable stores and the session copies are encrypted, and no more than encryption gives (LIN-4661, LIN-4662, LIN-4663)', () => {
    const encrypted = html.match(/<strong>(?:Stored )?encrypted<\/strong>/gi) || [];
    assert.strictEqual(encrypted.length, 6, 'durable: Linear/Jira tokens, Jira API token, OpenRouter key, GitHub installation token; session: Linear/Jira access token, OpenRouter key');
    assert.match(text, /your session also holds the access token, encrypted\b/);
    // LIN-4663 (decision-15b9423e): the Jira API token is stored encrypted, only in the database, never in the session.
    assert.match(text, /Jira API token [^.]*: stored encrypted in Harbour(?:’|&rsquo;|')s database, and only there: your session does not hold it\./);
    assert.doesNotMatch(text, /Jira API token[^.]*kept only in your session/);
    assert.match(text, /OpenRouter API key.*your session also holds it, encrypted\b/);
    assert.match(text, /The stored copy of that token is encrypted ?, and so is the copy your session holds/);
    // The pending pick's carrier life (PENDING_CARRIER_MAX_AGE_MS in lib/session-codec.js).
    assert.match(text, /an hourly cleanup removes a pick left unfinished for more than 30 minutes/);
    // finding-5d926f38(b): the installation token is stored, not only the installation id.
    assert.doesNotMatch(text, /keeps only the app(?:&rsquo;|')s installation id/);
    assert.match(text, /installation token it is using/);
    // The key shares the hosting settings with the database address: database-leak protection only.
    assert.match(text, /does not protect them if those settings leak/);
    assert.match(text, /Backups taken before tokens were encrypted still hold them unencrypted/);
  });

  test('makes no absolute claims the code does not support', () => {
    assert.doesNotMatch(text, /nobody else/i);
    assert.doesNotMatch(text, /only the (workspace's|workspace&rsquo;s|owner)[^.]* can (drive|start)/i);
    assert.doesNotMatch(text, /deleted after 30 days/i);
    assert.match(text, /not yet airtight/);
    // LIN-3409: the runner sentence names what is now owner-only, and still the residual.
    assert.match(text, /halting and resuming, deleting or trimming queued work, and creating or revoking runner credentials/);
    assert.match(text, /runner tokens issued before these checks keep working until they expire or are revoked/);
    assert.match(text, /not swept every path|have not swept every path/);
    assert.doesNotMatch(text, /some controls such as halt and resume, are not covered/);
    // LIN-3414: the page used to say both "revokes" and "does not revoke"; it now
    // says what lib/workspace-removal-revocation.js does, once, and the deletion
    // section points there instead of contradicting it.
    assert.doesNotMatch(text, /does not revoke/);
    // LIN-3421: removing a workspace revokes what the account made for it.
    // Review F3: revokeByCreator deletes grant-bearing rows only where createdBy is
    // the removing account, so the owner's removal revokes the runner credentials
    // *that account made*, not every runner token for the workspace.
    assert.match(text, /Removing a workspace revokes the API tokens, dispatch tokens and task links that you made for it, and revokes the runner credentials you made for it only if you own the workspace/);
    // Review F2: tokens expire (90-day API default, 48h runner, dispatch ttl).
    assert.match(text, /give access to whoever holds them until they expire or you revoke them/);
    assert.doesNotMatch(text, /until you revoke them\. Task links/);
    assert.match(text, /Signing out, a removal you did not make, and unlinking one provider from a workspace revoke none of these/);
    assert.match(text, /Removing a workspace deletes its stored sign-in tokens, not its history\. What else it revokes is set out under &ldquo;Who can see it&rdquo;\./);
  });

  // LIN-3424: the hourly cleanup loop (lib/hourly-cleanup.js) now removes
  // expired session rows, so the page must say that and not the old "can stay
  // in the database until it is next read".
  test('says the hourly cleanup deletes an expired session record', () => {
    assert.match(text, /A session stops working after 30 days, but the expired session record, with its tokens, is deleted by an hourly cleanup\./);
    assert.doesNotMatch(text, /expired session record[^.]*can stay in the database/);
  });

  test('does not use the public issues tracker as the deletion contact', () => {
    assert.doesNotMatch(html, /github\.com\/JKershaw\/LinearViewer\/issues/);
  });

  test('shows a visible placeholder while no contact is set', () => {
    if (!PRIVACY_CONTACT_EMAIL) assert.match(text, /\[private contact address to be confirmed\]/);
  });

  // MERGE BLOCKER (LIN-3390 K5): red until John supplies the private address.
  test('a private deletion-contact address is set', () => {
    assert.match(PRIVACY_CONTACT_EMAIL, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
    assert.ok(text.includes(PRIVACY_CONTACT_EMAIL));
  });

  // LIN-3423: deletion is by request, at one of two levels. Each sentence is traced
  // to the INVENTORY rows and runbook step in docs/runbooks/account-erasure.md.
  describe('deletion by request (LIN-3423)', () => {
    test('says deletion is a request to the contact address, not a button, and you choose a level', () => {
      assert.match(text, new RegExp(`Deletion is by request, not a button: write to ${PRIVACY_CONTACT_EMAIL.replace('.', '\\.')} and choose a level`));
    });

    test('the old no-self-serve first sentence is gone and the pinned span is untouched', () => {
      assert.doesNotMatch(text, /There is no self-serve delete\./);
      // Byte-identical: tests above pin this span (render-legal.test.js:75).
      assert.ok(html.includes('Removing a workspace deletes its stored sign-in tokens, not its history. What else it revokes is set out under &ldquo;Who can see it&rdquo;.'));
    });

    test('explains Standard in plain words, including the internal id and the alone-owned workspace', () => {
      assert.match(text, /Standard removes your account, your email address, your sign-in identities and sessions, and the tokens and credentials you own/);
      assert.match(text, /history keeps an internal id that no longer belongs to an account/);
      assert.match(text, /history of a workspace you owned alone stays visible to anyone who later connects the same tracker workspace/);
    });

    test('explains Full wipe, including shared workspaces and what stays', () => {
      assert.match(text, /Full wipe does everything Standard does and also deletes the history of workspaces you own alone/);
      assert.match(text, /In workspaces shared with other people, the account id on your history is replaced/);
      assert.match(text, /text you wrote and names you gave tokens stay/);
    });

    test('lists what is outside both levels and keeps the revoke-at-the-tracker sentence', () => {
      for (const outside of ['your tracker&rsquo;s own copies', 'the services under &ldquo;Who processes it&rdquo;', 'server logs', 'host backups', 'the confirmation email']) {
        assert.ok(html.includes(outside), `${outside} missing from the deletion section`);
      }
      assert.match(text, /You should also revoke Harbour&rsquo;s access in Linear, GitHub or Atlassian, because removing a workspace does not do that for you/);
    });

    test('promises no response time and does not imply backups are purged', () => {
      const deletion = text.slice(text.indexOf('Getting your data deleted'));
      assert.doesNotMatch(deletion, /within \d+|business days|hours|promptly|purged/i);
    });

    test('the retention bullets carry the deletion exceptions; the pinned cleanup sentence is untouched', () => {
      assert.match(text, /kept for the life of the service, except what a deletion request removes \(see Getting your data deleted\)/);
      // LIN-4638: prompt traces follow the workspace owner's setting; the page must not say they are always kept.
      assert.match(text, /The one exception is prompt traces[^.]*: they are kept forever unless the workspace owner chooses a shorter time \(7 days, 30 days, 90 days or 1 year\), and then traces older than that are deleted within the hour\./);
      assert.match(text, /Sign-in tokens are kept until you remove the workspace, unlink the provider or ask for deletion\./);
      assert.match(text, /A session stops working after 30 days, but the expired session record, with its tokens, is deleted by an hourly cleanup\./);
    });
  });

  test('keeps header, wrapper and footer behaviour', () => {
    // LIN-4567: the page sits in the public frame: its name is the one h1 and the tab title, the Plain column is the
    // body, and the footer is the one every page shares (it marks no page).
    assert.match(html, /<h1>Privacy Policy<\/h1>/);
    assert.match(html, /<title>Privacy Policy · Harbour<\/title>/);
    assert.match(html, /<div class="plain-page plain-column">/);
    assert.match(html, /data-testid="frame-footer-privacy"/);
  });
});

describe('terms page', () => {
  test('keeps its headings', () => {
    const terms = renderTermsOfService();
    for (const h of ['Service Description', 'No Warranty', 'Your Responsibilities', 'Limitation of Liability', 'Changes to Terms', 'Contact']) {
      assert.ok(terms.includes(`>${h}<`), h);
    }
  });

  // LIN-3414: the Terms no longer name one backend or tell every user their
  // "Linear account" is the thing they are responsible for.
  test('names the supported backends and email sign-in, not just Linear', () => {
    const terms = renderTermsOfService().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.doesNotMatch(terms, /such as Linear/);
    assert.doesNotMatch(terms, /your Linear account/);
    for (const n of ['Linear', 'GitHub', 'Jira', 'local', 'email sign-in link']) {
      assert.ok(terms.includes(n), `${n} missing from Terms`);
    }
    // Review F1: local workspaces have no sign-in entry point
    // (no entryCta in their provider; lib/components/landing-hero.js offers only
    // Linear, GitHub, Jira and email, the last three config-gated).
    assert.doesNotMatch(terms, /sign in with one of those/);
    assert.match(terms, /you can sign in with Linear, GitHub or Jira, or with an email sign-in link, where this server offers them/);
  });

  test('says the user is responsible for the tokens and share links they create', () => {
    const terms = renderTermsOfService().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    assert.match(terms, /responsible for the API tokens, runner tokens and task share links you create/);
    // Review F2: access lasts until the token expires or is revoked.
    assert.match(terms, /whoever holds one has access until it expires or is revoked/);
    assert.doesNotMatch(terms, /has access until it is revoked/);
  });

  test('links to the Privacy Policy and keeps the GitHub issues contact', () => {
    const terms = renderTermsOfService();
    assert.match(terms, /<a href="\/privacy">Privacy Policy<\/a>/);
    assert.match(terms, /href="https:\/\/github\.com\/JKershaw\/LinearViewer\/issues"/);
  });
});

describe('privacy page: the public /kpis counts (LIN-3703)', () => {
  test('says the public page shows totals and counts, counts below the floor as "fewer than N", and never names, workspace keys or content', () => {
    assert.ok(
      text.includes(`The public statistics page ( /kpis ) shows totals and counts only: a count below ${PUBLIC_COUNT_FLOOR} shows as &ldquo;fewer than ${PUBLIC_COUNT_FLOOR}&rdquo;, and it never shows names, workspace keys or content.`),
      text.slice(text.indexOf('public statistics'), text.indexOf('public statistics') + 240)
    );
  });
});
