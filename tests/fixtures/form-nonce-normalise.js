// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4687: a framed page carries the local-workspace form's nonce (lib/components/local-workspace-form.js), minted at
 * render time from the clock and the installed secret, so its value differs between processes and between minutes.
 * A byte-identity comparison of rendered HTML (a golden, or two renders of one input) compares every byte except that
 * value: this replaces each nonce field's value, and only a value of the nonce's exact shape, with one placeholder.
 * That the nonce is present and valid is pinned elsewhere (tests/unit/lin-4687-local-workspace-form-census.test.js).
 */
export const NONCE_PLACEHOLDER = 'FORM-NONCE';

const NONCE_FIELD = /(<input type="hidden" name="nonce" value=")\d{1,16}\.[A-Za-z0-9_-]{22}(">)/g;

/** @param {string} html @returns {string} */
export function normaliseFormNonces(html) {
  return html.replace(NONCE_FIELD, `$1${NONCE_PLACEHOLDER}$2`);
}

/**
 * For a test comparing two renders of one input byte for byte: hold `Date.now` at the moment the test starts, so both
 * renders mint the same nonce and the comparison stays exact, nonce included, with no minute boundary between them.
 * The hold ends with the test (`t.mock`).
 * @param {import('node:test').TestContext} t
 */
export function holdClock(t) {
  const at = Date.now();
  t.mock.method(Date, 'now', () => at);
}
