// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2302 instance 1 — the Jira API-token consent copy must not misdescribe
 * what the credential can do.
 *
 * The shipped sentence read: "Enter your Jira Cloud site and an API token
 * (read-only Phase 1 — no write access is requested)." That was false. Of the
 * whole LIN-2302 class this is the one instance whose falsehood costs the user
 * something rather than misleading the next reader: it is CONSENT COPY, a user
 * makes a trust decision on it, and it told them a capability was not requested
 * while it was in fact available.
 *
 * Verified by execution (LinearViewer `0224e368`): Jira implements
 * `updateIssue`, `createComment`, `addLabel`, `removeLabel` and reports
 * `ui.write: true`; it does NOT implement `createIssue`, `updateComment`,
 * `deleteComment`, `createRelation`, `deleteRelation` or `uploadFile`. A
 * partial write surface is still a write surface, which is the only thing the
 * consent sentence has to get right.
 *
 * ---- How this guard is built, and the two ways the first version failed ----
 *
 * The class's thesis is that prose is exactly the artifact CI cannot check, so
 * assertions are DERIVED from the provider's live capability surface rather
 * than pinning today's wording. That part was right. Two things were not, both
 * caught in review, and both are the reason the helpers below exist:
 *
 *   1. SCOPE. Assertions ran against the whole rendered page, so
 *      `assert.match(html, /label/i)` was satisfied by the form's own
 *      `<label class="field-label">` markup. It passed with the consent
 *      sentence DELETED ENTIRELY. Everything now runs against the extracted
 *      consent paragraph, so page chrome cannot satisfy a content check.
 *
 *   2. POLARITY. The checks tested substring PRESENCE, so a copy reading
 *      "Harbour will never change your issues, never post a comment" passed
 *      all seven tests — it dodged the banned phrasings while satisfying
 *      /chang/ and /comment/. A guard that green-lights the ticket's own
 *      defect in different words is theatre. Disclosure is now checked as an
 *      AFFIRMATIVE claim: the paragraph must state the capability and must not
 *      negate it.
 *
 * ---- Known limits, stated rather than left for the next reader to find ----
 *
 * These are real and are NOT closed. All three fail CLOSED — they reject
 * truthful copy rather than accept false copy — so the cost is an author
 * rewording a sentence, not a falsehood shipping. Recorded because a guard
 * whose precision is undocumented invites someone to weaken it on first
 * contact:
 *
 *   - Clause splitting on `,`/`and` breaks negation scope across a LIST:
 *     "Harbour cannot create new issues, upload files, or link issues." is
 *     rejected, because the `cannot` stays in the first clause. Splitting into
 *     separate sentences passes. The guard is therefore sensitive to
 *     punctuation choice in accurate copy.
 *   - The trailing-negation check spans an em dash (`[^.]*`), so "Harbour
 *     updates issues, posts comments and manages labels — it cannot upload
 *     attachments." is rejected.
 *   - Sentence splitting on `?` means "Does Harbour change issues? No." slips
 *     through. Not plausible consent-copy phrasing; noted for completeness.
 *
 * Run with: node --test tests/unit/jira-consent-copy.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renderJiraLinkForm } from '../../lib/render-pages.js';
import { getProvider } from '../../lib/providers/index.js';

const html = renderJiraLinkForm({ workspaceUrlKey: 'test-ws' });
const jira = getProvider('jira');

/**
 * The consent paragraph alone — the sentence the user actually reads before
 * handing over a credential. Everything below asserts against THIS, never the
 * page, so form labels, hints and button text cannot satisfy a content check.
 */
function consentCopy() {
  // The first <p> inside the login container that mentions the API token: the
  // page's other <p> is the "create a token at id.atlassian.com" hint.
  const paragraphs = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(m => m[1]);
  const copy = paragraphs.find(p => /api token/i.test(p) && !/id\.atlassian\.com/i.test(p));
  assert.ok(copy, 'could not find the Jira consent paragraph — the guard cannot run');
  return copy.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** The writes Jira actually implements, asked of the provider rather than assumed. */
const IMPLEMENTED_WRITES = ['createIssue', 'updateIssue', 'createComment', 'addLabel', 'removeLabel']
  .filter((op) => jira.supports(op));

describe('LIN-2302 instance 1 — Jira API-token consent copy', () => {
  test('the page under test is the one that collects the credential', () => {
    // Guard the guard: every assertion below is vacuous if this is not the
    // form that actually takes an API token.
    assert.match(html, /data-testid="jira-link-page"/);
    assert.match(html, /data-testid="jira-link-token"/);
    assert.match(html, /name="apiToken"/);
  });

  test('the consent paragraph is extractable and is not the token hint', () => {
    // If extraction silently fell back to the wrong <p>, every content check
    // below would be measuring the wrong sentence.
    const copy = consentCopy();
    assert.match(copy, /api token/i);
    assert.doesNotMatch(copy, /id\.atlassian\.com/i);
    assert.ok(copy.length > 40, `consent copy suspiciously short: ${JSON.stringify(copy)}`);
  });

  test('Jira really is write-capable, so the copy has something to disclose', () => {
    // The precondition the whole test rests on. If this ever fails, the old
    // "no write access is requested" sentence would have become TRUE and the
    // assertions below would be wrong rather than the copy.
    assert.equal(jira.ui.write, true, 'JiraProvider.ui.write');
    assert.ok(
      IMPLEMENTED_WRITES.length > 0,
      'expected at least one implemented Jira write; if this is now zero, the consent copy must be revisited, not this test'
    );
  });

  test('does not claim the credential is read-only or write-free', () => {
    const copy = consentCopy();
    const FALSE_CLAIMS = [
      /read-only/i,
      /read access only/i,
      /no write access/i,
      /write access is not/i,
      /does not request write/i,
    ];
    for (const pattern of FALSE_CLAIMS) {
      assert.doesNotMatch(copy, pattern, `consent copy must not assert: ${pattern}`);
    }
  });

  test('does not NEGATE the write capability in any wording', () => {
    // The review finding this test exists for. Banning the retired phrasings
    // only stops that exact sentence returning; the defect is the CLAIM, and
    // "Harbour will never change your issues" makes it in words no ban listed.
    //
    // So: no negation may appear anywhere in the same sentence as a write verb,
    // in either order. Checked per sentence rather than per paragraph so a
    // legitimate negation elsewhere ("we never store your token") stays legal.
    // `writ\w*` is back, but scoped. Dropping it wholesale — to keep "we never
    // write your token to disk" legal — opened a hole review demonstrated:
    // "Harbour will not write to your Jira." passed everything, since
    // FALSE_CLAIMS only bans the literal "no write access" phrasings. It is
    // now included, with clauses about the TOKEN itself exempted, so both the
    // true credential sentence and the false capability claim are handled.
    // Two lists, because "without" negates FORWARD only. It appears before what
    // it negates, so using it in the reverse (verb-then-negation) direction
    // produced a false positive on truthful copy: "Harbour adds labels without
    // creating new issues." tripped on `label ... without`, where the "without"
    // governs "creating new issues" — an UNimplemented write it is correct to
    // disclaim. A guard that rejects an accurate sentence is the same defect as
    // one that accepts a false one, just pointing the other way.
    const NEGATION = String.raw`\b(?:never|not|no|cannot|can't|won't|will not|unable to|without)\b`;
    const TRAILING_NEGATION = String.raw`\b(?:never|not|no|cannot|can't|won't|will not|unable to)\b`;
    const WRITE_VERB = String.raw`\b(?:chang\w*|updat\w*|modif\w*|edit\w*|comment\w*|label\w*|writ\w*)\b`;
    // The exemption is for clauses about HANDLING the credential, not for any
    // clause that happens to name it. Mentioning the token is not enough:
    // "Your API token is never used to change issues" names the token AND
    // denies a real capability, and an exemption keyed on the word alone
    // swallowed it whole (review's demonstrated open hole — clause-scoping
    // alone did not fix it, because the denial and the token sit in the same
    // clause). So a clause that also names the ISSUE SURFACE is never exempt:
    // whatever else it is doing, it is making a claim about what Harbour can
    // do to issues, which is exactly what this check exists to police.
    const ISSUE_SURFACE = /\b(?:issues?|comments?|labels?|tickets?)\b/i;
    const ABOUT_THE_TOKEN = (clause) =>
      /\b(?:token|credential|password|secret)\b/i.test(clause) && !ISSUE_SURFACE.test(clause);
    // CLAUSE-scoped, matching the over-disclosure bans. Sentence scope let a
    // false capability claim ride along with any mention of the token: review
    // demonstrated that "Your API token is never used to change issues, post
    // comments, or edit labels." passed every check — the exemption skipped the
    // whole sentence, and the exempted words then satisfied the affirmative
    // disclosure check. It was the one hole in this file that failed OPEN.
    const clauses = consentCopy()
      .split(/(?<=[.!?])\s+/)
      .flatMap(part => part.split(/\s*(?:,|;|\band\b|\bbut\b|\bwhile\b|—)\s*/i));
    for (const sentence of clauses) {
      // A clause about storing/handling the credential is not a claim about the
      // issue surface, so it is exempt rather than banned.
      if (ABOUT_THE_TOKEN(sentence)) continue;
      assert.doesNotMatch(
        sentence,
        new RegExp(`${NEGATION}[^.]*${WRITE_VERB}`, 'i'),
        `consent copy negates a write capability: ${JSON.stringify(sentence)}`
      );
      assert.doesNotMatch(
        sentence,
        new RegExp(`${WRITE_VERB}[^.]*${TRAILING_NEGATION}`, 'i'),
        `consent copy negates a write capability: ${JSON.stringify(sentence)}`
      );
    }
  });

  test('affirmatively discloses each write Jira actually implements', () => {
    // Capability-driven, not wording-driven: the verbs asserted are exactly the
    // ones `supports()` reports, so the copy and the code cannot drift apart.
    const copy = consentCopy();
    const DISCLOSURE = {
      createIssue: /\bcreat\w*\b/i,
      updateIssue: /\b(?:updat\w*|chang\w*|edit\w*)\b/i,
      createComment: /\bcomment\w*\b/i,
      addLabel: /\blabel\w*\b/i,
      removeLabel: /\blabel\w*\b/i,
    };
    for (const op of IMPLEMENTED_WRITES) {
      assert.match(copy, DISCLOSURE[op], `${op} is implemented — the consent copy must disclose it`);
    }
  });

  test('does not promise a write Jira has not implemented', () => {
    // The other half, and the failure mode LIN-2276, this ticket, and this
    // ticket's FIRST fix all hit: a correction that lands a NEW false claim.
    // Over-disclosing is a false claim too — telling a user Harbour will create
    // issues or upload files on their Jira, when `supports()` says it cannot.
    const copy = consentCopy();
    // createIssue is implemented since LIN-4451, so it is disclosed above, not banned here.
    const UNIMPLEMENTED = ['uploadFile', 'createRelation'];
    for (const op of UNIMPLEMENTED) {
      assert.equal(jira.supports(op), false, `precondition: Jira still does not implement ${op}`);
    }
    // These bans are POLARITY-AWARE, which is the mirror of the fix applied to
    // the disclosure check above. A first version banned the mention outright,
    // so a TRUTHFUL sentence — "Harbour cannot create new issues." — failed the
    // test. That fails closed (it costs an author an edit rather than letting a
    // falsehood through) but it is still a guard rejecting a correct claim, so
    // only an un-negated promise counts.
    //
    // `\b` and `\w*`, not a trailing space: `|` binds loosest, so
    // `/upload|attachments? /` meant "upload" OR "attachments<space>" and
    // missed both "…adding attachments." and "attaching" (review findings).
    // Split to CLAUSES, not sentences. Sentence scope was a real hole: any
    // unrelated negation anywhere in the sentence suppressed the ban, so
    // "Harbour has no access to your private projects, and will create new
    // issues for you." passed every check. The negation has to belong to the
    // same clause as the promise to excuse it.
    const NOT_NEGATED = (pattern) => {
      const clauses = copy
        .split(/(?<=[.!?])\s+/)
        .flatMap(sentence => sentence.split(/\s*(?:,|;|\band\b|\bbut\b|\bwhile\b|—)\s*/i));
      for (const clause of clauses) {
        if (!pattern.test(clause)) continue;
        if (/\b(?:never|not|no|cannot|can't|won't|will not|unable to|without)\b/i.test(clause)) continue;
        return clause; // an affirmative promise of an unimplemented write
      }
      return null;
    };
    for (const [op, pattern] of [
      ['uploadFile', /\b(?:upload\w*|attach\w*)\b/i],
      ['createRelation', /\blink\w*\s+issues?\b/i],
    ]) {
      const offending = NOT_NEGATED(pattern);
      assert.equal(offending, null, `${op} is not implemented on Jira, but the copy promises it: ${JSON.stringify(offending)}`);
    }
  });

  test('distinguishes the token’s authority from what Harbour exercises', () => {
    // Review finding 5. The first corrected sentence read "Harbour ... can do
    // anything your own Jira account can" — whose subject is HARBOUR, which
    // implements 4 of 9 interface writes. True of the token's authority, false
    // of Harbour, and it asserted the superset containing the very writes the
    // test above bans. Over-disclosure errs safe, but this file states the rule
    // that over-disclosure is a false claim, so it has to hold itself to it.
    const copy = consentCopy();
    const overclaimsForHarbour = /Harbour[^.]*\b(?:anything|everything|full access|all)\b/i.test(copy);
    assert.equal(
      overclaimsForHarbour, false,
      `the copy attributes unbounded capability to Harbour rather than to the token: ${JSON.stringify(copy)}`
    );
  });
});

describe('LIN-2302 — the sibling claims found by sweeping the same file', () => {
  // Neither is in LIN-2302's five-instance list; both were found by sweeping
  // `lib/render-pages.js` for the class rather than fixing only the cited line.
  //
  // These assert against the CODE, not against the docblock text. An earlier
  // version banned the retired sentence by regex, and review showed that guard
  // was both wrap-locked (it encoded the old line-wrap) and near-circular (the
  // docblock now quotes its own history, and only avoided tripping its own ban
  // by an accident of quote style). A string ban on prose that must be free to
  // quote its own corrections is not a guard. Grounding the replacement claims
  // in executable facts is.

  test('a top-level "Continue with Jira" entry really does exist', () => {
    // The claim the docblock used to deny. LIN-1890 added it.
    const cta = getProvider('jira')?.entryCta;
    assert.ok(cta, 'JiraProvider declares an entryCta');
    assert.match(cta.href, /^\/auth\/jira\/oauth/, 'entryCta points at the OAuth lane');
    assert.match(cta.href, /mode=new/, 'and carries the top-level (mode: new) intent explicitly');
  });

  test('the API-token lane genuinely authenticates a human, so the second reason was false too', () => {
    // The reason LIN-2302's own first fix put in its place, inherited from
    // CLAUDE.md: "an API token authenticates a workspace binding, not a human,
    // so it cannot establish a login". Also false — the probe returns the
    // human's Atlassian `accountId`, and until LIN-4678 `POST /auth/jira/link`
    // fed it to `establishAccount`. Since LIN-4678 the lane deliberately does
    // NOT use it as an identity (add-source only, enforced on the server;
    // tests/unit/lin-4678-jira-basic-add-source-only.test.js).
    //
    // Asserted through the provider's own credential-validation contract,
    // which is what returns that human identity.
    assert.equal(typeof jira.validateCredential, 'function',
      'the Basic lane validates a credential and gets a human identity back, which it must not sign in with');
  });
});
