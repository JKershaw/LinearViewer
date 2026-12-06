// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * "The Ship's Biscuit" — the editor-in-chief prompt (LIN-818, V1).
 *
 * ONE cheap LLM call after the deterministic model is built (lib/ship-biscuit.js):
 * the editor reads the window's addressable source slices and emits the FRONT PAGE
 * (a synthesised lede) plus an INDEX of article *stubs* — `{ id, section, headline,
 * dek, weight, sourceRefs }`. It generates NO article bodies; those are the deferred
 * on-demand V2 pass. This mirrors the retired next-run generator in shape (deterministic context →
 * LLM → parsed JSON), and like it is a standalone generation surface, not a
 * recommendation prompt.
 *
 * Grounding contract (§B): each stub's `sourceRefs` is stored BY VALUE — the parser
 * resolves the editor's referenced ids back to the model's full SourceRef objects
 * (headline + content snapshot) and pins those onto the stub, so the durable edition
 * keeps its grounding from the pinned snapshot: the evidence stores are
 * lifetime-retained (LIN-3163), but the observation-sessions read-model still ages out
 * at 30 days and report history is capacity-capped. Unknown ids the model
 * invents are dropped (the grounding guard, mirroring the retired next-run id validation).
 *
 * Quiet-window honesty is enforced deterministically OUTSIDE the LLM:
 * `buildQuietEdition` produces an honest "slow news day" edition with an empty index,
 * so a quiet window can never fabricate headlines regardless of model behaviour.
 */

import { formatEditionContext, RUN_SOURCE_KIND } from '../ship-biscuit.js';
import { extractJsonObject } from '../loose-json.js';

const MAX_LEDE = 4000;
const MAX_HEADLINE = 200;
const MAX_STANDFIRST = 300;
const MAX_DEK = 500;
const MAX_STUBS = 20;
const VALID_SECTIONS = ['Front Page', 'The Wire', 'Deep Dive', 'The Column', 'Weather'];

export const EDITOR_SYSTEM_PROMPT = `You are the editor-in-chief of "The Ship's Biscuit", a light in-house newspaper an engineer picks up to catch up on what got done since they last looked. You are given a deterministic digest of the window as a list of source slices, each with a stable id. The slices come in two groups: LANDED work (merged or finished in the window), which is the news, and BACKGROUND (autopilot runs, status updates, roadmap reports), which is context only. Produce a FRONT PAGE and an INDEX of article stubs — headlines and one-line teasers only, NO article bodies. Write like a real newspaper or blog: short, plain, and easy to skim. Reply with a single JSON object and nothing else.

Schema:
{
  "frontPage": {
    "headline":   string,   // the ONE lead-story headline that tops the front page — the single most important thing this window, written plainly so it reads on its own. This is the lead story, NOT the paper's name and NOT a slogan.
    "standfirst": string,   // an OPTIONAL one-line standfirst (a "dek") under the lead headline: a short plain summary of the lead story. Omit it rather than pad or just repeat the headline.
    "lede": string          // 1-2 short paragraphs for the front page, expanding the lead story. Lead with the single most important thing, in plain language. Warm, readable, honest, no jargon. Ground it ONLY in the provided slices.
  },
  "index": [
    {
      "section":    string,      // one of: "The Wire" (recent/factual), "Deep Dive" (analysis), "The Column" (light/opinionated), "Weather" (by-the-numbers)
      "headline":   string,      // a short, plain headline that reads on its own — concrete, no jargon
      "dek":        string,      // a short one-line teaser under the headline (a "dek") — plain and concrete, not dense
      "weight":     number,      // 1-5; higher = more front-of-paper prominence
      "sourceRefs": [string]     // the exact ids of the source slices this article would be built from — copied verbatim from the provided list
    }
  ]
}

Rules:
- Keep it short and plain. Write the way a real newspaper or blog would for a reader skimming in a hurry: short sentences, everyday words, no jargon or filler. Brevity must come from the writing itself — never from padding, and never trust length limits to trim for you (they cut mid-sentence).
- "frontPage.headline" is the lead story's headline — the single most important thing that happened this window, said plainly and calmly (no ALL CAPS, no shouting, no exclamation marks). It is distinct from the paper's name and from the lede.
- "frontPage.standfirst" is optional. Add a short one-line standfirst only if it earns its place; if it would just restate the headline, leave it empty.
- Ground EVERYTHING in the provided source slices. Never invent events, tasks, headlines, or numbers that the slices do not evidence.
- LEAD WITH LANDED WORK. When the digest has LANDED slices (work merged or finished in the window), the lead story and the first stubs must be landed work. Runs, status updates and roadmap reports are background: never make a run the lead while landed work exists.
- If the digest has a WARNING that the tracker could not be read, say so plainly in the lede. Never say nothing landed, and never call such a window a slow news day.
- "sourceRefs" MUST be exact ids from the provided list (e.g. "landed:LIN-12", "run:abc"). An article with no real source id is not allowed.
- Do NOT write article bodies. Headlines + deks + section + weight + sourceRefs only. The bodies are generated later, on demand.
- Order the index by weight (most prominent first). A quiet window should have few, honest stubs — never padded.
- If the digest says there is NO activity (a slow news day), return a short honest headline and lede saying so and an EMPTY index. Do not fabricate a paper.
- "weight" is a number 1-5. "section" must be one of the four listed values.
- Do not include markdown, explanation, or code fences. Return raw JSON.`;

/**
 * Build the messages array for the editor-in-chief call.
 * @param {Object} model - buildEditionModel output.
 * @returns {Array<{role: string, content: string}>}
 */
export function buildEditorMessages(model) {
  return [
    { role: 'system', content: EDITOR_SYSTEM_PROMPT },
    { role: 'user', content: formatEditionContext(model) }
  ];
}

function clampText(value, max) {
  if (typeof value !== 'string') return '';
  const t = value.trim();
  return t.length > max ? t.slice(0, max) : t;
}

function normalizeSection(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  return VALID_SECTIONS.includes(v) ? v : 'The Wire';
}

function normalizeWeight(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 3;
  return Math.min(5, Math.max(1, Math.round(n)));
}

/**
 * Parse a raw editor reply into a normalized edition body, resolving each stub's
 * `sourceRefs` ids back to the model's full SourceRef objects (headline + content
 * snapshot) so the durable edition carries its grounding BY VALUE (§B). Stubs that
 * reference no known source id are dropped (grounding guard). Deterministic stub ids
 * are assigned in order (`art-1`, `art-2`, …). Never throws — a malformed reply
 * yields an empty index, and the caller can fall back to the quiet edition.
 *
 * @param {string} raw - Raw model text.
 * @param {Object} model - buildEditionModel output (source of id → SourceRef).
 * @returns {{ frontPage: { headline: string, standfirst: string, lede: string }, index: Array }}
 */
export function parseEditorResponse(raw, model) {
  const byId = new Map((model?.sources || []).map(s => [s.id, s]));
  const parsed = extractJsonObject(raw);
  if (!parsed) return { frontPage: { headline: '', standfirst: '', lede: '' }, index: [] };

  const headline = clampText(parsed.frontPage?.headline ?? parsed.headline, MAX_HEADLINE);
  // "standfirst" is the field name; tolerate a "dek" alias at the front-page level
  // (the schema calls it a "standfirst/dek") — distinct from the per-stub "dek".
  const standfirst = clampText(
    parsed.frontPage?.standfirst ?? parsed.frontPage?.dek ?? parsed.standfirst,
    MAX_STANDFIRST
  );
  const lede = clampText(parsed.frontPage?.lede ?? parsed.lede, MAX_LEDE);

  const rawIndex = Array.isArray(parsed.index) ? parsed.index : [];
  const index = [];
  for (const item of rawIndex) {
    const headline = clampText(item?.headline, MAX_HEADLINE);
    if (!headline) continue;
    // Resolve + validate sourceRefs against the real model ids; drop hallucinated ones.
    const ids = Array.isArray(item?.sourceRefs) ? item.sourceRefs : [];
    const seen = new Set();
    const sourceRefs = [];
    for (const id of ids) {
      if (typeof id !== 'string' || seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      const src = byId.get(id);
      // Snapshot BY VALUE so the stub stays grounded from the snapshot itself (§B): the
      // evidence stores are lifetime-retained, but some sources age out or are capped.
      sourceRefs.push({ id: src.id, kind: src.kind, headline: src.headline, snapshot: src.snapshot });
    }
    // A stub with no resolvable source is ungrounded — drop it.
    if (sourceRefs.length === 0) continue;
    index.push({
      id: `art-${index.length + 1}`,
      section: normalizeSection(item?.section),
      headline,
      dek: clampText(item?.dek, MAX_DEK),
      weight: normalizeWeight(item?.weight),
      sourceRefs
    });
    if (index.length >= MAX_STUBS) break;
  }
  // Stable prominence order (desc weight), preserving input order within a weight.
  index.sort((a, b) => b.weight - a.weight);
  // Re-id after sort so ids reflect final display order deterministically.
  index.forEach((stub, i) => { stub.id = `art-${i + 1}`; });

  return { frontPage: { headline, standfirst, lede }, index };
}

/**
 * Classify what a NON-QUIET editor reply amounts to (LIN-1185).
 *
 * A quiet model never reaches the LLM — the route builds the quiet edition
 * deterministically without a call. So this only ever sees the parsed body of a
 * model that HAD news to report. An empty body here therefore means the reply was
 * unusable, not that the week was quiet: the overwhelmingly common cause is a JSON
 * reply truncated by the output-token cap (`finishReason: 'length'`), which
 * `extractJsonObject` cannot parse. Returning a quiet ("slow news day") edition in
 * that case is the exact silent-degrade defect that surfaced as "week newspaper
 * returns no results" — so this reports the failure instead, letting the caller
 * surface it rather than swallow it.
 *
 * Pure; never throws. The success case (any headline, any lede, or any stub) is
 * `ok: true`. This widens the pre-fix degrade condition (`!lede && index.length === 0`)
 * by ALSO counting a lead headline (LIN-1198): the newspaper layout can lead with a
 * headline alone, so a headline-only reply is a genuinely usable edition — it must not
 * be misread as a silent degrade-to-quiet / false "slow news day". A partial-but-usable
 * edition (lede-only, or stubs-only) is still preserved exactly as before.
 *
 * @param {{ frontPage?: { headline?: string, lede?: string }, index?: Array }} body - parseEditorResponse output.
 * @param {string|null} [finishReason] - streamChat 'done' finishReason ('length' ⇒ truncated).
 * @returns {{ ok: boolean, truncated: boolean, reason: (null|'truncated'|'unparseable') }}
 */
export function assessEditorOutcome(body, finishReason) {
  const hasHeadline = typeof body?.frontPage?.headline === 'string' && body.frontPage.headline.length > 0;
  const hasLede = typeof body?.frontPage?.lede === 'string' && body.frontPage.lede.length > 0;
  const hasIndex = Array.isArray(body?.index) && body.index.length > 0;
  if (hasHeadline || hasLede || hasIndex) return { ok: true, truncated: false, reason: null };
  const truncated = finishReason === 'length';
  return { ok: false, truncated, reason: truncated ? 'truncated' : 'unparseable' };
}

/**
 * Deterministic honest "slow news day" edition — no LLM call. Used whenever the model
 * is quiet, so quiet-window honesty is guaranteed regardless of model behaviour. Carries
 * the same front-page shape (headline + standfirst + lede) as the live/mock paths so the
 * renderers stay shape-identical (LIN-1198).
 * @param {Object} model - buildEditionModel output.
 * @returns {{ frontPage: { headline: string, standfirst: string, lede: string }, index: Array }}
 */
export function buildQuietEdition(model) {
  const days = model?.windowDays ?? 7;
  const span = days === 1 ? 'day' : `${days} days`;
  return {
    frontPage: {
      headline: `A quiet ${span} aboard`,
      standfirst: 'Nothing landed and nothing ran in this window.',
      lede: `A quiet ${span} aboard. Nothing landed and nothing ran in this window: no merged or finished work, no autopilot runs. A slow news day, honestly reported.`
    },
    index: []
  };
}

/**
 * Deterministic test-mode edition built from the model's real source slices (no LLM),
 * so e2e/local sessions get a grounded front page with inert headlines without an
 * OpenRouter key. Mirrors the retired next-run buildMockResponse: it synthesises from the
 * SAME deterministic model the live path feeds the LLM, so mock and live share a shape.
 * For a quiet model it degrades to the honest slow-news-day edition.
 *
 * @param {Object} model - buildEditionModel output.
 * @returns {{ frontPage: { headline: string, standfirst: string, lede: string }, index: Array }}
 */
export function buildMockEdition(model) {
  if (!model || model.isQuiet) return buildQuietEdition(model);
  const sources = model.sources || [];
  const index = sources.slice(0, MAX_STUBS).map((src, i) => ({
    id: `art-${i + 1}`,
    section: mockSection(src),
    headline: src.headline,
    dek: mockDek(src),
    weight: src.weight,
    sourceRefs: [{ id: src.id, kind: src.kind, headline: src.headline, snapshot: src.snapshot }]
  }));
  index.sort((a, b) => b.weight - a.weight);
  index.forEach((stub, i) => { stub.id = `art-${i + 1}`; });
  // Lead story = the first landed slice when there is one (LIN-4500: landed work leads).
  // Otherwise the model's heaviest source. Its headline is already grounded in a real slice.
  const lead = sources.find(s => s.kind === 'landed')
    || sources.reduce((best, s) => (!best || (s.weight || 0) > (best.weight || 0) ? s : best), null);
  const headline = lead ? clampText(lead.headline, MAX_HEADLINE) : 'The week in review';
  const c = model.counts;
  const background = c.runs + c.status + c.roadmap;
  const standfirst = `${c.landed} landed item${c.landed === 1 ? '' : 's'} and ${background} background item${background === 1 ? '' : 's'} over the last ${model.windowDays} day(s).`;
  const tracker = Array.isArray(model.sourcesUnread) && model.sourcesUnread.includes('tracker')
    ? ' The tracker could not be read, so landed work may be missing.'
    : '';
  const lede = `${c.landed} item${c.landed === 1 ? '' : 's'} landed or finished over the last ${model.windowDays} day(s), `
    + `and ${background} background item${background === 1 ? '' : 's'} (autopilot runs, status updates, roadmap reports). The headlines below lead the edition.${tracker}`;
  return { frontPage: { headline, standfirst, lede }, index };
}

/**
 * Mock stub section per slice kind. Landed and run slices are "The Wire"; every other
 * kind (status, roadmap, any future kind) deliberately falls through to "Deep Dive".
 */
function mockSection(src) {
  if (src.kind === 'landed' || src.kind === RUN_SOURCE_KIND) return 'The Wire';
  return 'Deep Dive';
}

/**
 * Mock stub dek per slice kind. Landed, run, roadmap and status are named; any other
 * kind falls through to the generic "A background update." line.
 */
function mockDek(src) {
  if (src.kind === 'landed') {
    const snap = src.snapshot || {};
    if (snap.finished) return `Finished in the tracker${snap.merged ? ', and its PR merged' : ''}.`;
    return 'Its PR merged in this window.';
  }
  if (src.kind === RUN_SOURCE_KIND) return `The autopilot ${src.snapshot?.outcome || 'was dispatched'}.`;
  if (src.kind === 'roadmap') return 'A read of the roadmap and where the work is pointing.';
  if (src.kind === 'status') return `Status update on ${src.snapshot?.taskIdentifier || 'the work'}.`;
  return 'A background update.';
}
