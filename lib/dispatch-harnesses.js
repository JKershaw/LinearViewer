// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The one table of harness facts (LIN-4734). Every place in Harbour that behaves differently by harness reads its row
 * here: which models it offers, which models it can run, whether the OpenRouter catalog merges into its list, whether
 * effort applies, which targets it takes, how its bootstrap token reaches the session, and the words that name it.
 *
 * Before this table each of those was an `if (harness === 'opencode')` branch with an `else` that meant Claude Code (or
 * the other way round), so a third harness was silently treated as one of the two. A harness is now one row; the census
 * test (tests/unit/lin-4734-harness-branch-census.test.js) fails on a hand-written harness-name branch outside this file.
 *
 * No imports, so every module can read it without a cycle (model-routing.js, proxy-preamble.js and dispatch-targets.js
 * all sit below model-routing-harnesses.js). LIN-4720 later fills these rows from what machines report.
 *
 * Names are compared exactly, as every caller compared them before. Only the token predicate
 * (`shouldUseMcpTokenField`, lib/proxy-preamble.js) trims and lowercases first, as it always did.
 *
 * A new row is a new harness Harbour sends work to. Check its vendor's terms in docs/harness-terms.md first (LIN-4732):
 * a run launches the person's own unmodified CLI with their own login, and Harbour never holds, copies or sets that
 * harness's credential.
 */

/**
 * Claude Code's model presets (LIN-1282, `fable` added LIN-1763). Claude Code only offers these `--model` aliases, so
 * they stay stable across model generations.
 */
export const DISPATCH_CLAUDE_MODEL_SUGGESTIONS = Object.freeze(['haiku', 'sonnet', 'opus', 'fable']);

/**
 * Recommended OpenRouter ids for OpenCode (LIN-1111). Merged with the live catalog by `buildModelOptions`
 * (lib/openrouter-catalog.js, LIN-2719). Separate from `SUGGESTED_MODEL_IDS` (lib/openrouter.js), which feeds the
 * Workspace AI Model selector (the model that writes prompts).
 *
 * Why this hand list remains (LIN-4358): which models a dispatch suggests first is a person's choice. Every model the
 * catalog lists is offered after these, named and priced from the catalog, so a new model needs no edit here to be
 * offered. tests/unit/catalog-model-facts.test.js requires every id here to be listed and tool-capable in the pinned
 * catalog. GPT-6.1 Sol and Claude Haiku 5.5 joined with LIN-4358 (the two models the brief ran on in November).
 */
export const DISPATCH_MODEL_SUGGESTIONS = Object.freeze([
  'openai/gpt-6.1-sol',
  'anthropic/claude-haiku-5.5',
  'anthropic/claude-sonnet-4.6',
  'anthropic/claude-opus-4.8',
  'openai/gpt-5.4-mini',
  'openai/gpt-5.5',
  'openai/gpt-5.5-pro',
  'anthropic/claude-sonnet-5',
  'anthropic/claude-opus-5',
  'anthropic/claude-fable-5',
  'anthropic/claude-haiku-4.5',
  'openai/gpt-5.6-sol'
]);

/** The model families SD's Claude Code guard recognises (`CLAUDE_MAPPABLE_MODEL_FAMILIES`, executors.js). */
const CLAUDE_MAPPABLE_MODEL_FAMILIES = Object.freeze(['opus', 'sonnet', 'haiku', 'fable', 'default']);

/**
 * Claude Code takes a recognised Claude family token anywhere in the id, or a bare `claude…` id with no provider prefix
 * (SD's `isModelMappableForHarness`, executors.js at 955349d).
 */
const claudeRunnable = (trimmed) => {
  const lower = trimmed.toLowerCase();
  return CLAUDE_MAPPABLE_MODEL_FAMILIES.some((alias) => lower.includes(alias))
    || (!trimmed.includes('/') && lower.startsWith('claude'));
};

/**
 * The runnable rules, by name. Each takes a trimmed, non-blank model id (a blank model is runnable on every harness:
 * nothing is named).
 * - `claude-family`: the Claude Code rule above.
 * - `provider-prefixed`: any `provider/model` id (OpenCode through OpenRouter).
 * - `bare-id`: an id with no provider prefix that the Claude Code rule does not take, so neither an OpenRouter id
 *   (`openai/gpt-5.5`) nor a Claude Code model (`sonnet`, `claude-sonnet-5-5`, `default`) is sent to a harness that
 *   names its own models (Codex). SD's Codex adapter (LIN-4718) is asked to refuse the same set.
 */
export const RUNNABLE_RULES = Object.freeze({
  'claude-family': claudeRunnable,
  'provider-prefixed': (trimmed) => trimmed.includes('/'),
  'bare-id': (trimmed) => !trimmed.includes('/') && !claudeRunnable(trimmed)
});

/**
 * The rows, in display order. Each says:
 * - `id`: the value a dispatch carries; `label`: what it runs, in the words beside its choice (LIN-3962: what it runs,
 *   never who pays for it); `name`: the short name a sentence uses.
 * - `curated`: the model ids its list offers first; `mergesCatalog`: whether the OpenRouter catalog joins that list.
 * - `blankInfers`: whether a row with no harness may be moved onto this harness by its models (the "any" list, the
 *   decision panel's auto-switch). A person chooses a harness that names its own models; it is never guessed.
 * - `movedByForeignPick`: whether picking a model outside this harness's list moves the row to the catalog harness
 *   (the Models page auto-switch, as it behaved before LIN-4734).
 * - `runnable`: a key of RUNNABLE_RULES.
 * - `effort`: whether an effort setting applies (LIN-3857: where it does not, the effort that runs is null).
 * - `web`: whether it can run as Claude Code on the web (LIN-4016).
 * - `token`: how its bootstrap token reaches the session: `field` (the structured `bootstrapToken` field and the local
 *   broker, never in the prompt, LIN-1155) or `prose` (in the prompt's access block).
 * - `ownModel`: the words for a blank model on it; `ratesNote`: the note beside its suggested models, or null.
 */
export const HARNESS_ROWS = Object.freeze([
  Object.freeze({
    id: 'claude-code',
    label: 'Claude Code',
    name: 'Claude Code',
    curated: DISPATCH_CLAUDE_MODEL_SUGGESTIONS,
    mergesCatalog: false,
    blankInfers: true,
    movedByForeignPick: true,
    runnable: 'claude-family',
    effort: true,
    web: true,
    token: 'field',
    ownModel: "Claude Code's own model",
    ratesNote: 'Rates per 1M tokens, to compare. Each is priced for the model it runs. A Claude Code subscription may cover the cost.'
  }),
  Object.freeze({
    id: 'opencode',
    label: 'opencode through OpenRouter',
    name: 'opencode',
    curated: DISPATCH_MODEL_SUGGESTIONS,
    mergesCatalog: true,
    blankInfers: true,
    movedByForeignPick: false,
    runnable: 'provider-prefixed',
    effort: false,
    web: false,
    token: 'prose',
    ownModel: "opencode's default model",
    ratesNote: null
  }),
  // LIN-4734: Codex names its own models, so it offers none from OpenRouter or Claude Code; its list is empty until
  // LIN-4720 fills it from what the machine reports, and "other…" reaches any id. Effort is off until SD's Codex adapter
  // (LIN-4718) declares it applies one.
  Object.freeze({
    id: 'codex',
    label: 'Codex',
    name: 'Codex',
    curated: Object.freeze([]),
    mergesCatalog: false,
    blankInfers: false,
    movedByForeignPick: false,
    runnable: 'bare-id',
    effort: false,
    web: false,
    token: 'field',
    ownModel: "Codex's own model",
    ratesNote: null
  })
]);

const BY_ID = new Map(HARNESS_ROWS.map((row) => [row.id, row]));

/** The row for a harness id, compared exactly, or null for a blank, unknown or non-string value. */
export function harnessRow(id) {
  return typeof id === 'string' ? (BY_ID.get(id) || null) : null;
}

/** Every harness id, in display order. */
export const HARNESS_IDS = Object.freeze(HARNESS_ROWS.map((row) => row.id));

/**
 * The one harness the OpenRouter catalog merges into. A model offered only there moves a row onto it (the auto-switch),
 * and a blank or unknown harness is offered its list (LIN-1111: the widest list; the server's runnable check judges a
 * save).
 */
export const CATALOG_HARNESS = HARNESS_ROWS.find((row) => row.mergesCatalog).id;

/** The row whose model list a harness select offers: its own, or the catalog harness's for a blank or unknown value. */
export function modelListRow(id) {
  return harnessRow(id) || BY_ID.get(CATALOG_HARNESS);
}
