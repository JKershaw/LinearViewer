// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * LIN-2984: a failing stream handler is not mistaken for a malformed chunk.
 *
 * Both server-side OpenRouter stream loops in lib/openrouter.js (getRecommendationStream's
 * and requestChatOnce's, which streamChat drives) wrapped `JSON.parse(data)` AND the
 * caller's `onEvent` dispatch in one `try` with a bare `catch {}` meant to skip malformed
 * chunks. An exception thrown by the handler was swallowed too, and the stream carried on
 * as if the frame had been malformed: a handler that failed on every frame gave the caller
 * a normal, complete, silently lossy response.
 *
 * The fix scopes the parse alone (`parseSseData`): a chunk that is not JSON, or is JSON but
 * not an object, is skipped as before; a handler failure propagates out of the call (the
 * LIN-2980 ruling, and what the same handlers already did when they threw outside the loop).
 *
 * Per site:
 * - a throwing handler rejects the call with its own error, and no `done` fires;
 * - a malformed chunk (`{not json`) and a non-object chunk (`null`) are still skipped.
 *
 * The transport is the `setFetchImpl` seam, so the real loops run. Nothing touches the network.
 *
 * Run with: node scripts/run-unit-tests.mjs tests/unit/lin-2984-sse-parse-scope.test.js
 */
process.env.NODE_ENV = 'test';

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { getRecommendationStream, streamChat, setFetchImpl, setLlmCallRecorder, parseSseData } from '../../lib/openrouter.js';

// A started leaf: no code route settles it, so the routing call is made (as in
// tests/unit/lin-3597-recommend-stream-stall.test.js).
const ISSUE = {
  id: 'iss-2984', identifier: 'LIN-2984', title: 'A leaf task', description: 'Do the thing.',
  url: 'https://linear.app/test/issue/LIN-2984', state: { name: 'In Progress', type: 'started' },
  labels: [], createdAt: '2026-09-22T00:00:00.000Z',
};
const CONTEXT = { parent: null, siblings: [], project: { description: '' }, children: [], comments: [], focusedChild: null };
const MSGS = [{ role: 'user', content: 'hi' }];

const content = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`;
const stop = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 12 } })}\n\n`;
const MALFORMED = 'data: {not json\n\n';
const NON_OBJECT = 'data: null\n\n';

const enc = new TextEncoder();
function transport(blocks) {
  return async () => ({ ok: true, body: (async function* () { for (const b of blocks) yield enc.encode(b); })() });
}

const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
let savedProxy;
beforeEach(() => {
  savedProxy = Object.fromEntries(PROXY_KEYS.map(k => [k, process.env[k]]));
  for (const k of PROXY_KEYS) delete process.env[k]; // both loops stream only with no proxy
  setLlmCallRecorder(() => {});
});
afterEach(() => {
  setFetchImpl(null);
  setLlmCallRecorder(null);
  for (const [k, v] of Object.entries(savedProxy)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('parseSseData: the one parse both loops skip on', () => {
  test('an object parses; not-JSON and non-object JSON are null; it never throws', () => {
    assert.deepEqual(parseSseData('{"a":1}'), { a: 1 });
    assert.equal(parseSseData('{not json'), null);
    assert.equal(parseSseData('null'), null);
    assert.equal(parseSseData('42'), null);
    assert.equal(parseSseData('"text"'), null);
  });
});

describe('getRecommendationStream: onEvent failures are not absorbed as malformed chunks (LIN-2984)', () => {
  test('a delta handler that throws rejects the call with its own error, and no done fires', async () => {
    setFetchImpl(transport([content('## Reasoning\n→ **research**\n'), content('Look into it.\n**Next:** plan'), stop, 'data: [DONE]\n\n']));
    const boom = new Error('handler boom');
    const events = [];
    await assert.rejects(
      getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: 'unlisted/model' }, (type, data) => {
        events.push(type);
        if (type === 'delta') throw boom;
      }),
      (err) => err === boom,
    );
    assert.equal(events.filter(t => t === 'delta').length, 1, 'the stream stopped at the first failing delta');
    assert.ok(!events.includes('done'), 'no done fired');
  });

  test('a malformed chunk and a non-object chunk are still skipped', async () => {
    setFetchImpl(transport([MALFORMED, content('## Reasoning\n→ **research**\n'), NON_OBJECT, content('Look into it.\n**Next:** plan'), stop, 'data: [DONE]\n\n']));
    const events = [];
    const structured = await getRecommendationStream(ISSUE, CONTEXT, { apiKey: 'k', model: 'unlisted/model' }, (type, data) => events.push([type, data]));
    const reasoning = events.filter(([t, d]) => t === 'delta' && d.section === 'reasoning').map(([, d]) => d.content).join('');
    assert.match(reasoning, /Look into it\./, 'the chunk after each bad one still streamed');
    assert.ok(events.some(([t]) => t === 'done'), 'the call finished normally');
    assert.ok(structured, 'the structured recommendation came back');
  });
});

describe('streamChat (requestChatOnce): onEvent failures are not absorbed as malformed chunks (LIN-2984)', () => {
  test('a live token handler that throws rejects the call with its own error, and no done fires', async () => {
    setFetchImpl(transport([content('one '), content('two'), stop, 'data: [DONE]\n\n']));
    const boom = new Error('token handler boom');
    const events = [];
    await assert.rejects(
      streamChat(MSGS, { apiKey: 'k', model: 'unlisted/model', allowPartial: true }, (type) => {
        events.push(type);
        if (type === 'token') throw boom;
      }),
      (err) => err === boom,
    );
    assert.deepEqual(events, ['token'], 'the stream stopped at the first failing token');
  });

  test('a malformed chunk and a non-object chunk are still skipped', async () => {
    setFetchImpl(transport([MALFORMED, content('one '), NON_OBJECT, content('two'), stop, 'data: [DONE]\n\n']));
    const tokens = [];
    const out = await streamChat(MSGS, { apiKey: 'k', model: 'unlisted/model', allowPartial: true }, (type, data) => {
      if (type === 'token') tokens.push(data.token);
    });
    assert.deepEqual(tokens, ['one ', 'two']);
    assert.equal(out.text, 'one two');
    assert.equal(out.finishReason, 'stop');
  });
});
