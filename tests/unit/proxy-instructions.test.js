// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for lib/proxy-instructions.js (LIN-2245).
//
// buildInstructions is the pure Markdown template construction extracted
// verbatim out of routes/proxy.js's GET /api/proxy/instructions handler. It
// captures none of createProxyRoutes's injected dependencies and does no
// IO — a pure function of its inputs. These exercise the builder
// DIRECTLY (proxy-preamble.test.js style): no express, no server.
//
// The `read` branch's exclusion of the write-only sections had no unit
// witness anywhere before this ticket (see tests/unit/lin-2354-instructions-
// provider-identity.test.js for the HTTP-level wiring half of the same seam).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildInstructions } from '../../lib/proxy-instructions.js';
import { WORKING_TOKEN_TTL_SECONDS, BOOTSTRAP_TOKEN_TTL_SECONDS } from '../../lib/proxy-tokens.js';

const BASE_URL = 'https://example.test';

describe('buildInstructions — scope gates Write Endpoints + Shell Tip', () => {
  test('readWrite scope includes the write-only sections', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /## Write Endpoints/);
    assert.match(text, /## Shell Tip/);
    assert.match(text, /\(Read-write — you can query and modify data\)/);
  });

  test('read scope omits the write-only sections (no witness before this ticket)', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'read' });
    assert.doesNotMatch(text, /## Write Endpoints/);
    assert.doesNotMatch(text, /## Shell Tip/);
    assert.match(text, /\(Read-only — you can query but not modify data\)/);
  });

  test('every read endpoint reference embeds baseUrl in both scopes', () => {
    for (const scope of ['read', 'readWrite']) {
      const text = buildInstructions({ baseUrl: BASE_URL, scope });
      assert.match(text, new RegExp(`GET ${BASE_URL}/api/proxy/me`));
    }
  });
});

describe('buildInstructions — declaredDisplayName (LIN-2354)', () => {
  test('omitted/null drops the "currently backed by X" clause entirely, never guessing', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.doesNotMatch(text, /currently backed by/);
  });

  test('a resolved display name is stated verbatim', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', declaredDisplayName: 'GitHub Issues' });
    assert.match(text, /this workspace is currently backed by GitHub Issues\./);
  });
});

describe('buildInstructions — isDeclaredLinear (LIN-2354)', () => {
  test('false (default) drops the Linear-only priority-scale and markdown-escaping notes', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.doesNotMatch(text, /Linear's NATIVE scale/);
    assert.doesNotMatch(text, /Linear stores markdown punctuation backslash-escaped/);
  });

  test('true includes the Linear-only priority-scale and markdown-escaping notes', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', isDeclaredLinear: true });
    assert.match(text, /Linear's NATIVE scale/);
    assert.match(text, /Linear stores markdown punctuation backslash-escaped/);
  });
});

describe('buildInstructions — requiresTeam (LIN-2352)', () => {
  test('false (default) states the conditional-refusal teamId policy, not a hard requirement', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(
      text,
      /teamId is required only when your workspace's provider declares team support; an explicit value on a provider that doesn't is refused with 400\./
    );
    assert.doesNotMatch(text, /teamId is required for this workspace\./);
    assert.doesNotMatch(text, /teamId accepts a team key/);
  });

  test('true states teamId is required and documents symbolic teamId support', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', requiresTeam: true });
    assert.match(text, /teamId is required for this workspace\./);
    assert.match(text, /teamId accepts a team key \(e\.g\. LIN\) or name as well as a UUID\./);
  });
});

describe('buildInstructions — per-path token lifetime table (LIN-1938 S1)', () => {
  test('states the working/bootstrap-token lifetimes, sourced from the exported TTL constants', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /Token lifetimes \(LIN-1938\)/);
    assert.match(text, new RegExp(`${WORKING_TOKEN_TTL_SECONDS / 3600}h  - this exchange`));
    assert.match(text, new RegExp(`${BOOTSTRAP_TOKEN_TTL_SECONDS / 3600}h  - the single-use bootstrap itself`));
    assert.match(text, /prompt-proxy` \(`PROMPT_PROXY_TOKEN_TTL_SECONDS`/);
    assert.match(text, /90d {2}- an operator standard mint under any other label/);
    assert.match(text, /90d {2}- dispatch tokens/); // LIN-3131 S2b.4: runner moved off this line
    assert.match(text, /90d {2}- dispatch tokens minted now; older rows have none/); // LIN-3421 (optional `expiresAt`); LIN-3618: new ones get 90d
    // LIN-3131 S2b.4: the runner copy's own rows (1h bootstrap / 24h working).
    assert.match(text, /1h {2}- the runner copy's single-use bootstrap/);
    assert.match(text, /24h - the runner copy's working token after exchange/);
  });
});

describe('buildInstructions — grants table + take-gated runner section (LIN-3131 S2b.4)', () => {
  test('the grants table is shown to every bearer, and names dispatch as enforced (LIN-3136)', () => {
    for (const scope of ['read', 'readWrite']) {
      const text = buildInstructions({ baseUrl: BASE_URL, scope });
      assert.match(text, /## Grants/);
      assert.match(text, /`take`/);
      assert.match(text, /`dispatch`/);
      assert.match(text, /\*\*ENFORCED\*\*/);
      assert.doesNotMatch(text, /NOT YET\s+ENFORCED/);
      assert.match(text, /`403 DISPATCH_GRANT_REQUIRED`/);
      assert.match(text, /Your token's grants: \(none\)\./);
    }
  });

  test('LIN-3136: the scope x grant table states which routes each opens', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /What each opens:/);
    assert.match(text, /`read` {21}yes {5}no {31}no {8}no/);
    assert.match(text, /`readWrite` {16}yes {5}yes {30}no {8}no/);
    assert.match(text, /`readWrite` \+ `dispatch` {3}yes {5}yes {30}yes {7}no/);
    assert.match(text, /`readWrite` \+ `take` {7}yes {5}yes {30}no {8}yes/);
    assert.match(text, /Who carries `dispatch`: the owner's runner copy/);
  });

  test('LIN-3136: each enqueue route states the grant requirement and its 403', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    for (const route of ['/api/proxy/dispatch\n', '/api/proxy/recommend-and-dispatch\n', '/api/proxy/autopilot/kickoff\n']) {
      const start = text.indexOf(`POST ${BASE_URL}${route}`);
      assert.ok(start > -1, `${route.trim()} documented`);
      const next = text.indexOf('\nPOST ', start + 1);
      const section = text.slice(start, next > -1 ? next : undefined);
      assert.match(section, /DISPATCH GRANT \(LIN-3136\)/, `${route.trim()} states the grant`);
      assert.match(section, /"code": "DISPATCH_GRANT_REQUIRED"/);
      assert.match(section, /after the scope and before any body validation/);
    }
    assert.match(text, /DISPATCH_GRANT_REQUIRED - an enqueue route/, 'the error list names the 403');
  });

  test('LIN-3136: POST /dispatch documents queueIfBusy, subscription and waitForFollowUps', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    const start = text.indexOf(`POST ${BASE_URL}/api/proxy/dispatch\n`);
    const section = text.slice(start, text.indexOf(`POST ${BASE_URL}/api/proxy/recommend-and-dispatch`));
    for (const field of ['"queueIfBusy"', '"subscription"', '"waitForFollowUps"']) {
      assert.ok(section.includes(field), `the POST /dispatch body names ${field}`);
      assert.match(section, new RegExp(`→ ${field} \\(optional`), `${field} is explained`);
    }
  });

  test('LIN-3136: the lifetime table names the driver copy on the worker profile', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /48h {2}- a `dispatch`-grant holder on the `worker` profile/);
    assert.match(text, /label `prompt-driver`, `\{ "purpose": "driver" \}`/);
    assert.match(text, /the `\+proxy` toggle-path copy, grant-less/);
  });

  test('the runner poll entry says what the route returns: runner-target items only, and halt while one is set', async () => {
    // LIN-4465 leftovers (the agent-api note's Waiting entry): the catalog and the guide say the
    // route lists runner-target items only (checked against isRunnerTarget's answers) and that the
    // halt key has the shape lib/poll-halt.js projects (its keys are compared below). That
    // routes/proxy-runner.js spreads `halt` only while one is set is not exercised here.
    const { isRunnerTarget } = await import('../../lib/runner-owner-gate.js');
    assert.equal(isRunnerTarget('dash'), false);
    assert.equal(isRunnerTarget(undefined), true);
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants: ['take', 'dispatch'] });
    const entry = text.slice(text.indexOf(`GET ${BASE_URL}/api/proxy/runner/poll`), text.indexOf(`POST ${BASE_URL}/api/proxy/runner/take/:id`));
    assert.match(entry, /"halt"\?: \{ "mode": "pause"\|"stop"/);
    // The catalog's halt keys are the ones the poll's halt read produces (readHaltForPoll's
    // projection), not a hand-written list that can drift from it.
    const { projectHaltForPoll } = await import('../../lib/poll-halt.js');
    const produced = Object.keys(projectHaltForPoll({ _id: 'x', mode: 'pause', setAt: 'a', setBy: 'b', extra: 1 }));
    const documented = [...entry.match(/"halt"\?: \{([^}]*)\}/)[1].matchAll(/"(\w+)":/g)].map(m => m[1]);
    assert.deepEqual(documented, produced);
    assert.match(entry, /a "target": "dash" item is never listed/);
    const guide = (await import('node:fs')).readFileSync(new URL('../../docs/proxy-integration.md', import.meta.url), 'utf8');
    assert.match(guide, /a `target: "dash"` item is never listed/);
    assert.match(guide, /carries a `halt` key, the `GET \/api\/proxy\/dispatch\/halt` shape/);
  });

  test('a take-grant bearer sees the runner endpoints and the refusal codes', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants: ['take', 'dispatch'] });
    assert.match(text, /## Runner Endpoints/);
    assert.match(text, new RegExp(`GET ${BASE_URL}/api/proxy/runner/poll`));
    assert.match(text, new RegExp(`POST ${BASE_URL}/api/proxy/runner/take/:id`));
    assert.match(text, new RegExp(`POST ${BASE_URL}/api/proxy/runner/feedback/:id`));
    assert.match(text, /Your token's grants: take, dispatch\./);
    for (const refusal of [
      '400 GRANTS_NOT_CLIENT_SETTABLE',
      '403 GRANT_OWNER_ONLY',
      '409 WORKSPACE_OWNER_UNSET',
      '503 GRANT_OWNERLESS',
      '503 OWNER_CHECK_UNAVAILABLE'
    ]) {
      assert.ok(text.includes(refusal), `instructions must state the refusal: ${refusal}`);
    }
    // Only the owner may mint a runner copy.
    assert.match(text, /minted by the workspace OWNER only/);
  });

  test('LIN-3117: runner revoke is owner-only and points at Settings › Agent access, not the Proxy page', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants: ['take', 'dispatch'] });
    assert.match(text, /Only the workspace owner can revoke a runner credential/);
    assert.match(text, /403 RUNNER_OWNER_ONLY/);
    assert.match(text, /Keys are revoked at Settings › Agent access\./);
    assert.doesNotMatch(text, /Runner credentials/);
    assert.doesNotMatch(text, /Any signed-in member can revoke/);
  });

  test('a non-take token never sees the runner endpoint section', () => {
    for (const grants of [[], ['dispatch'], undefined]) {
      const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants });
      assert.doesNotMatch(text, /## Runner Endpoints/, `runner section must be omitted for grants=${JSON.stringify(grants)}`);
    }
  });
});

describe('buildInstructions — proxy-token 401 fields + Class-B retry guidance (LIN-1938 S3/S6)', () => {
  test('documents proxyTokenState/proxyTokenExpiredAt as distinct from provider-credential fields', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /proxyTokenState/);
    assert.match(text, /proxyTokenExpiredAt/);
    assert.match(text, /distinct fields from `credential-health`'s\n\s*provider-credential `expiryKind`\/`msUntilExpiry`/);
  });

  test('tells an agent to retry a provider-lane 401 but never a proxy-token 401', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, /Don't park on one 401/);
    assert.match(text, /retry over 10-15 minutes/);
    assert.match(text, /`stage: "proxy-token"`[\s\S]*?retrying it wastes the window/);
  });

  test('LIN-3282: documents the token-scoped credential-trail read', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, new RegExp(`GET ${BASE_URL}/api/proxy/credential-trail`));
    assert.match(text, /"credentialSource": "connection"/);
    assert.match(text, /never\s+token bytes/);
  });

  test('LIN-1952: documents the heartbeats read, and the runner heartbeat POST only for a take grant', () => {
    const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    assert.match(text, new RegExp(`GET ${BASE_URL}/api/proxy/heartbeats`));
    assert.match(text, /3 x fields\.intervalMs/);
    assert.doesNotMatch(text, /runner\/heartbeat/);
    const runner = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants: ['take'] });
    assert.match(runner, new RegExp(`POST ${BASE_URL}/api/proxy/runner/heartbeat`));
  });
});
// LIN-4541: GET /api/proxy/rulings and its suggest routes retired with the ruling machinery; the catalogue no longer
// documents them, and names the 422 a stale DECISION: post gets.
describe('buildInstructions — the rulings section is gone; a stale decision post is refused out loud (LIN-4541)', () => {
  test('no rulings read or suggestion route is documented, under any scope', () => {
    for (const scope of ['read', 'readWrite']) {
      const text = buildInstructions({ baseUrl: BASE_URL, scope, grants: ['take'] });
      assert.doesNotMatch(text, /\/api\/proxy\/rulings/);
      assert.doesNotMatch(text, /suggest-(?:dismissal|answer)/);
    }
  });

  test('the runner feedback entry names the 422 and the records route', () => {
    const runner = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite', grants: ['take'] });
    assert.match(runner, /"decision" or "decision-withdrawn" is refused 422 DECISION_FEEDBACK_RETIRED/);
    assert.match(runner, /ask with a question record, POST \/api\/proxy\/records/);
  });
});

describe('buildInstructions — dispatch "harness" blank-fill chain (LIN-3858, design note D4)', () => {
  const text = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
  const harnessLine = text.split('\n').find((l) => l.includes('"harness" (optional)'));

  test('does not claim Harbour interposes no per-workspace default', () => {
    assert.ok(harnessLine, 'harness line present');
    assert.doesNotMatch(harnessLine, /does not interpose a per-workspace default/);
  });

  test('states the real chain: explicit, then workspace defaults, then claude-code', () => {
    assert.match(harnessLine, /explicit.*workspace's dispatch defaults.*claude-code/i);
  });

  test('names the follow-up tier and no longer says the runner owns harness defaulting', () => {
    assert.match(harnessLine, /followUpTo.*anchor's harness.*workspace's dispatch defaults/i);
    assert.doesNotMatch(harnessLine, /registry and defaulting/);
  });

  test('POST /recommend-and-dispatch harness line does not deny the server-side fill', () => {
    const line = text.split('\n').find((l) => l.includes('threaded onto the dispatched item') && l.includes('"harness" (optional)'));
    assert.ok(line, 'recommend-and-dispatch harness line present');
    assert.doesNotMatch(line, /consumer's own default/);
    assert.match(line, /explicit.*workspace's dispatch defaults.*claude-code/i);
  });

  test('the "model" lines say a blank model is filled from the workspace dispatch defaults', () => {
    const lines = text.split('\n').filter((l) => l.includes('"model" (optional)') && l.includes('EXECUTION model'));
    assert.equal(lines.length, 2, 'dispatch and recommend-and-dispatch model lines present');
    for (const line of lines) {
      assert.doesNotMatch(line, /keep the consumer('s current)? default/);
      assert.match(line, /workspace's dispatch defaults/);
    }
  });
});

describe('LIN-3854: model-routing endpoints in the instructions', () => {
  const READS = ['GET ${BASE_URL}/api/proxy/model-routing', '/api/proxy/model-routing/presets', '/api/proxy/model-routing/log'];
  const WRITES = ['POST ${BASE_URL}/api/proxy/model-routing/jobs/{jobId}', '/api/proxy/model-routing/groups/{group}', '/api/proxy/model-routing/presets/{presetId}/apply', '/api/proxy/model-routing/log/{entryId}/undo', 'MODEL_ROUTING_WRITES_DISABLED'];

  test('read endpoints appear for read and readWrite; write endpoints and the 403 code only for readWrite', () => {
    const read = buildInstructions({ baseUrl: BASE_URL, scope: 'read' });
    const rw = buildInstructions({ baseUrl: BASE_URL, scope: 'readWrite' });
    for (const r of READS) {
      const needle = r.replace('${BASE_URL}', BASE_URL);
      assert.ok(read.includes(needle), `read lists ${needle}`);
      assert.ok(rw.includes(needle), `readWrite lists ${needle}`);
    }
    for (const w of WRITES) {
      const needle = w.replace('${BASE_URL}', BASE_URL);
      assert.ok(rw.includes(needle), `readWrite lists ${needle}`);
      assert.ok(!read.includes(needle), `read must not list ${needle}`);
    }
    assert.ok(!read.includes('modelRoutingProxyWrites'));
  });
});

// LIN-4632: every place that documents the consumer heartbeat's fields names the fields the parser
// accepts (lib/consumer-heartbeat.js), and no example shows a field the parser would drop. The parser's
// list is the truth: a field added there and not here fails, and so does a documented name it drops.
describe('consumer heartbeat fields in the docs match the parser (LIN-4632)', async () => {
  const { readFileSync } = await import('node:fs');
  const { OPTIONAL_FIELDS, HEARTBEAT_FIELDS } = await import('../../lib/consumer-heartbeat.js');
  const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const heartbeatsEntry = (text) => {
    const start = text.indexOf(`GET ${BASE_URL}/api/proxy/heartbeats`);
    assert.ok(start >= 0, 'the instructions have a GET /api/proxy/heartbeats entry');
    const end = text.indexOf(`\nGET ${BASE_URL}/`, start + 1);
    return text.slice(start, end < 0 ? undefined : end);
  };
  // The `fields` object of the first JSON example after `from`, as quoted keys.
  const exampleFieldKeys = (text) => {
    const at = text.indexOf('"fields": {');
    assert.ok(at >= 0, 'the entry has a "fields" example');
    const body = text.slice(at, text.indexOf('}', at));
    return [...body.matchAll(/"([A-Za-z0-9]+)":/g)].map(m => m[1]).filter(k => k !== 'fields');
  };

  for (const scope of ['read', 'readWrite']) {
    test(`the served GET /api/proxy/heartbeats entry (${scope}) names every optional field and shows only accepted ones`, () => {
      const entry = heartbeatsEntry(buildInstructions({ baseUrl: BASE_URL, scope }));
      for (const key of OPTIONAL_FIELDS) assert.ok(entry.includes(key), `instructions name ${key}`);
      for (const key of exampleFieldKeys(entry)) assert.ok(HEARTBEAT_FIELDS.includes(key), `example key ${key} is a field the parser accepts`);
      assert.match(entry, /runnerContractVersion/);
      assert.match(entry, /dropped/, 'says a bad value is dropped');
    });
  }

  test('docs/dispatch-integration.md lists every optional field, and its example shows only accepted ones', () => {
    const doc = read('docs/dispatch-integration.md');
    const optional = doc.slice(doc.indexOf('- **Optional:**'), doc.indexOf('- `hostMemFreeBytes` is what'));
    assert.ok(optional.length > 20, 'the Optional bullet is found');
    for (const key of OPTIONAL_FIELDS) assert.ok(optional.includes(`\`${key}\``), `Optional list names ${key}`);
    const example = doc.slice(doc.lastIndexOf('```json', doc.indexOf('- **Required:**')), doc.indexOf('- **Required:**'));
    const keys = [...example.matchAll(/"([A-Za-z0-9]+)":/g)].map(m => m[1]);
    assert.ok(keys.includes('runnerContractVersion'), 'the example body shows the contract version');
    for (const key of keys) assert.ok(HEARTBEAT_FIELDS.includes(key), `example key ${key} is accepted`);
  });

  test('docs/proxy-integration.md heartbeats example shows only accepted fields, the new ones included', () => {
    const doc = read('docs/proxy-integration.md');
    const section = doc.slice(doc.indexOf('#### Consumer Heartbeats (LIN-1952)'), doc.indexOf('#### Old Wire-Name Counts'));
    const keys = exampleFieldKeys(section);
    assert.ok(keys.includes('runnerContractVersion'), 'the example shows the contract version');
    for (const key of keys) assert.ok(HEARTBEAT_FIELDS.includes(key), `example key ${key} is accepted`);
  });
});
