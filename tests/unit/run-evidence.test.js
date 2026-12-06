// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for the run-evidence builder (LIN-3247, P2 of LIN-2949).
//
// Run with: node --test tests/unit/run-evidence.test.js
//
// Covers the S1 PR-URL source (tracker comments, newest first, evidence URLs
// corroborating only — the repo allowlist filter was retired in LIN-3333), and
// buildRunEvidence's
// zero / one / many / unreadable derivation into `{ state, evidence, ledger,
// closeOut }`.

import { FINDINGS_NONE } from '../../lib/close-out-findings.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { extractPrUrls, buildRunEvidence } from '../../lib/run-evidence.js';
import { summarizeChecks } from '../../lib/github-pr-status.js';

const REPLY = '## Review\n\n### What CI Did Not Prove\n- one claim\n\n**Verdict: Approve — conditional on close-out discharging the ledger.**';

function comment(body, createdAt) {
  return { body, createdAt, user: 'reviewer' };
}

const PR_A = 'https://github.com/acme/widget/pull/12';
const PR_B = 'https://github.com/acme/gadget/pull/7';

// LIN-4520: the review, its blind read and the landing come from the ticket's records trail (lib/task-standing.js
// trailForTicket), never from comments. These tests write the trail a records read returns (trailOfStanding's shape).
const trailOf = ({ landing = [], review = null } = {}) => ({
  review, landing, workAfterReview: false, closeOutAfterReview: false, closeOutOnTrail: false,
  landingHasNotesPr: false, notesPrs: [], auditAfterCloseOut: false,
});

describe('run-evidence: extractPrUrls', () => {
  test('collects PR URLs newest-comment first, deduped', () => {
    const comments = [
      comment(`see ${PR_A}`, '2026-07-01T00:00:00.000Z'),
      comment(`again ${PR_A} and ${PR_B}`, '2026-07-03T00:00:00.000Z'),
    ];
    const urls = extractPrUrls(comments);
    assert.deepEqual(urls.map(u => u.url), [PR_A, PR_B]);
    assert.equal(urls[0].repo, 'acme/widget');
    assert.equal(urls[0].number, 12);
  });

  test('any repo is accepted — the workspace allowlist filter is gone (LIN-3333)', () => {
    const comments = [comment(`${PR_A}`, '2026-07-01T00:00:00.000Z')];
    assert.deepEqual(extractPrUrls(comments).map(u => u.url), [PR_A]);
  });

  test('an evidence URL is corroboration only — never the sole PR-URL source', () => {
    const urls = extractPrUrls([], [PR_A]);
    assert.deepEqual(urls, [], 'zero comment URLs stays zero even with an evidence URL');
  });

  test('marks a comment URL corroborated when the same URL appears in evidence', () => {
    const comments = [comment(PR_A, '2026-07-01T00:00:00.000Z')];
    const urls = extractPrUrls(comments, [PR_A]);
    assert.equal(urls.length, 1);
    assert.equal(urls[0].corroborated, true);
  });
});

describe('run-evidence: check summarisation', () => {
  test('passing / failing / pending / unknown', () => {
    assert.equal(summarizeChecks([{ conclusion: 'success' }, { conclusion: 'skipped' }]), 'passing');
    assert.equal(summarizeChecks([{ conclusion: 'success' }, { conclusion: 'failure' }]), 'failing');
    assert.equal(summarizeChecks([{ conclusion: 'success' }, { conclusion: null }]), 'pending');
    assert.equal(summarizeChecks([{ conclusion: 'in_progress' }]), 'pending');
    assert.equal(summarizeChecks([]), 'unknown');
  });
});

describe('run-evidence: state derivation', () => {
  const oneOpen = {
    readable: true, repo: 'acme/widget', number: 12, state: 'open', merged: false,
    head: { ref: 'feature', sha: 'abc1234def' }, ref: 'abc1234def',
    checks: [{ name: 'unit', conclusion: 'success' }],
  };

  test('zero PR URLs → no-pr', () => {
    const m = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [], trail: trailOf() });
    assert.equal(m.closeOut.status, 'no-pr');
    assert.equal(m.state.pr, null, 'the picker names no PR');
    assert.match(m.closeOut.message, /no pull request/);
  });

  test('exactly one open PR → ready, with the PR and checks link', () => {
    const m = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], prStatus: oneOpen, trail: trailOf({ landing: [PR_A] }),
    });
    assert.equal(m.state.pr.state, 'open', 'the picker reads the open PR');
    assert.equal(m.state.pr.number, 12);
    assert.equal(m.state.pr.checksUrl, `${PR_A}/checks`);
    assert.equal(m.closeOut.pr.number, 12, 'the box names the same PR');
    assert.equal(m.evidence.checked.now.state, 'passing');
  });

  test('LIN-4405: the PR carries GitHub\'s merged_at as mergedAt (additive; null when unset or unread)', () => {
    const merged = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }),
      prStatus: { ...oneOpen, state: 'closed', merged: true, merged_at: '2026-07-02T10:00:00Z' },
    });
    assert.equal(merged.closeOut.status, 'merged');
    assert.equal(merged.state.pr.mergedAt, '2026-07-02T10:00:00Z');
    const open = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: oneOpen });
    assert.equal(open.state.pr.mergedAt, null);
    const unread = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: { readable: false } });
    assert.equal(unread.state.pr.mergedAt, null);
  });

  test('more than one PR URL → multiple-prs, with the plan wording', () => {
    const m = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1',
      comments: [comment(`${PR_A} ${PR_B}`, '2026-07-01T00:00:00.000Z')],
      trail: trailOf({ landing: [PR_A, PR_B] }),
    });
    assert.equal(m.closeOut.status, 'multiple-prs');
    assert.equal(m.state.pr, null);
    assert.match(m.closeOut.message, /more than one PR/);
  });

  test('an unreadable PR read → unknown (fail-open), never throws', () => {
    const m = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: { readable: false, state: 'unknown', reason: 'private' },
    });
    assert.equal(m.closeOut.status, 'unknown');
    assert.equal(m.evidence.checked.now.state, 'unknown');
    assert.match(m.closeOut.message, /not checked/);
  });

  test('a closed (unmerged) PR → pr-not-open; a merged one → merged', () => {
    const closed = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: { ...oneOpen, state: 'closed' },
    });
    assert.equal(closed.closeOut.status, 'closed');
    assert.equal(closed.closeOut.reason, 'pr-not-open');
    const merged = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: { ...oneOpen, state: 'closed', merged: true },
    });
    assert.equal(merged.closeOut.status, 'merged');
  });

  // LIN-4520: the trail is the records read the caller makes; with none, the box would read an unread ticket as "no review".
  test('no records trail (absent or null) throws: the box never reads an unread ticket as no review', () => {
    assert.throws(() => buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [] }), /records trail was not read/);
    assert.throws(() => buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [], trail: null }), /records trail was not read/);
  });
});

describe('run-evidence: evidence rows and close-out', () => {
  const oneOpen = {
    readable: true, repo: 'acme/widget', number: 12, state: 'open', merged: false,
    head: { ref: 'feature', sha: 'deadbeefdead' }, ref: 'deadbeefdead',
    checks: [{ name: 'unit', conclusion: 'success' }],
  };

  // LIN-4520: the review's approval word and judged head are records (a conditional approve is an approve with open
  // findings to close-out), so the review is the records' review, and the comment carries only the PR link.
  test('review claim and live head are separate; head-moved is shown, not gated', () => {
    const review = { verdict: 'approve', at: '2026-07-02T00:00:00.000Z', sha: 'abc1234', heads: { [PR_A]: 'abc1234' }, commentId: 'review-1', blindRead: null, staleUrls: [] };
    const m = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], prStatus: oneOpen, trail: trailOf({ landing: [PR_A], review }) });
    assert.equal(m.evidence.checked.review.verdict, 'approve');
    assert.equal(m.evidence.checked.review.sha, 'abc1234');
    assert.equal(m.evidence.checked.now.headSha, 'deadbeefdead');
    assert.equal(m.evidence.checked.now.headMoved, true);
    assert.equal(m.state.pr.state, 'open', 'head-moved does not withhold the picker\'s open PR');
    assert.notEqual(m.closeOut.refuses, 'head-moved', 'a moved head refuses nothing on a run that does not stop at the PR');
  });

  test('asked comes from the issue title; done from the resolved PR', () => {
    const m = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', issue: { title: 'Do the thing' },
      comments: [comment(PR_A, '2026-07-01T00:00:00.000Z')], trail: trailOf({ landing: [PR_A] }), prStatus: oneOpen,
    });
    assert.equal(m.evidence.asked, 'Do the thing');
    assert.equal(m.evidence.done, 'PR #12');
  });

  test('closeOut carries the owner flag and the state', () => {
    const guest = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [], trail: trailOf(), owner: false });
    assert.equal(guest.closeOut.owner, false);
    const owner = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [], trail: trailOf(), owner: true });
    assert.equal(owner.closeOut.owner, true);
  });

  test('the ledger model is threaded through for the collapsed fragment', () => {
    const review = { verdict: 'approve', at: '2026-07-02T00:00:00.000Z', sha: null, heads: {}, commentId: 'review-1', blindRead: null, staleUrls: [] };
    const m = buildRunEvidence({
      openFindings: FINDINGS_NONE,
      issueIdentifier: 'LIN-1', comments: [], trail: trailOf({ review }),
      prStatus: null,
    });
    assert.equal(m.ledger.verdict, 'approve');
    assert.equal(m.ledger.items, undefined, 'the items are records now (LIN-4495)');
    assert.equal(m.closeOut.openFindings.state, 'read', 'the reading rides the close-out model');
  });

  // LIN-3497: a review is on record only when the records hold one; a comment is not a review.
  test('no review on the records: review and ledger are null, not an empty parse', () => {
    const m = buildRunEvidence({ openFindings: FINDINGS_NONE, issueIdentifier: 'LIN-1', comments: [comment('just a note', '2026-07-01T00:00:00.000Z')], trail: trailOf() });
    assert.equal(m.ledger, null);
    assert.equal(m.evidence.checked.review, null);
    assert.equal(m.closeOut.review.verdict, null);
    assert.equal(m.closeOut.review.approved, false);
  });
});
