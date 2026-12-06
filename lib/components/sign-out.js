// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The sign-out control's words (LIN-4690, LIN-4675 piece C), written once for the three controls
 * that sign a person out: Settings › Account (`lib/render-settings-you.js`), Account home
 * (`lib/render-account-home.js`) and the public band (`lib/components/frame.js`).
 *
 * Signing out ends this browser's session only (decision-6866a0c7): it revokes no key and no
 * copied prompt, for any provider. The note says so where the person signs out, so nobody reads
 * Sign out as "kill my keys". Revoking is Agent access's job (the whole-lineage Revoke, LIN-4689).
 *
 * Not these controls: the switch-account exits (the email-flow pages and the error pages' "Log out",
 * `lib/render-email-auth.js`, `lib/render-pages.js`), which sign out to sign in as someone else, and
 * the automatic 401 sign-out in `public/common.js` (`api()` → `signOutAndLeave`), which is no control.
 */

export const SIGN_OUT_LABEL = 'Sign out';

export const SIGN_OUT_NOTE = "Ends this browser's session. It does not revoke keys or copied prompts; revoke them in Agent access.";
