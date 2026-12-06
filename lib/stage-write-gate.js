// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-4468: the write gate the proxy mounts name by operation. It is the route-level half of the
 * stage write allowance (lib/stage-writes.js holds the table): the readWrite scope check, and the
 * stage's allowance for the named operation. The ticket match is the second half, and runs after
 * the provider read in routes/proxy-writes.js. Wiring: routes/proxy.js imports `requireWriteScope`
 * and injects it into the write routers, which each take it as a dependency (a test may pass a
 * stand-in); routes/proxy-runner.js imports `requireStageWrite` directly, so a test cannot leave it out.
 */
import { jsonError } from './errors.js';
import { READ_WRITE } from './proxy-scopes.js';
import { stageWriteAllows, normalizeWritesStamp, isStageRunToken, isTicketBoundStamp, STAGE_WRITE_OPS, ISSUE_PATCH_FIELDS } from './stage-writes.js';

/**
 * Build a gate for one operation. A name outside STAGE_WRITE_OPS throws at mount, so a route
 * cannot be wired without a classified operation.
 * @param {string} name - the middleware's name, for the mount-time error and the layer name
 * @param {string} op - one of STAGE_WRITE_OPS
 * @param {{scope: boolean}} options - whether the readWrite scope check is part of the gate
 */
function writeGate(name, op, { scope }) {
  if (!STAGE_WRITE_OPS.includes(op)) {
    throw new Error(`${name}: unknown write operation "${op}" (lib/stage-writes.js STAGE_WRITE_OPS)`);
  }
  const gate = (req, res, next) => {
    if (scope && req.proxyTokenScope !== READ_WRITE) {
      return jsonError(res, 403, 'This endpoint requires a read-write token');
    }
    // Only the body fields the PATCH reads are checked, so a triage token is refused a named field before any read.
    const fields = op === 'updateIssue' ? ISSUE_PATCH_FIELDS.filter(field => req.body?.[field] !== undefined) : [];
    const run = { origin: req.proxyOrigin ?? null, passId: req.proxyPassId ?? null };
    const target = req.proxyWritesTarget ?? null;
    if (!stageWriteAllows(req.proxyWrites, op, { fields, ...run, target })) {
      // LIN-4533: a run's comment is refused with its reason: the report is records.
      const why = op === 'createComment' && isStageRunToken(run) ? ' A run posts no tracker comment: its report goes into records (LIN-4533).' : '';
      // LIN-4673: a copied prompt's token says which ticket it is held to, and why the operation is closed to it.
      const bound = isTicketBoundStamp(req.proxyWrites, target);
      const allowance = bound ? `work, ticket ${target}` : normalizeWritesStamp(req.proxyWrites);
      const held = bound ? ` A copied prompt's token writes only to ${target}, through writes that name that ticket (LIN-4673).` : '';
      return jsonError(res, 403, `This stage's write allowance (${allowance}) does not permit ${op}.${why}${held}`);
    }
    next();
  };
  Object.defineProperty(gate, 'name', { value: `${name}:${op}` });
  return gate;
}

/**
 * readWrite scope plus the stage's write allowance for `op`. Used on every write mount that needs
 * the token to be read-write.
 * @param {string} op - one of STAGE_WRITE_OPS
 * @returns {Function} Express middleware
 */
export function requireWriteScope(op) {
  return writeGate('requireWriteScope', op, { scope: true });
}

/**
 * The stage's write allowance for `op`, with no scope check. Used on a grant-gated mount, whose gate
 * is the grant rather than the token's scope.
 * @param {string} op - one of STAGE_WRITE_OPS
 * @returns {Function} Express middleware
 */
export function requireStageWrite(op) {
  return writeGate('requireStageWrite', op, { scope: false });
}
