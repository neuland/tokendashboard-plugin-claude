'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { collectCalls, entryId } = require('../hook.js');

// Build an assistant transcript line. usage fields default to 0 so tests only
// specify what they care about. stop_reason defaults to a finalized value;
// pass null to model a non-finalized streaming artifact.
function assistant(id, model, usage = {}, timestamp = null, stop_reason = 'end_turn') {
  return JSON.stringify({
    type: 'assistant',
    timestamp,
    message: {
      id,
      model,
      stop_reason,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...usage,
      },
    },
  });
}

// Like assistant(), but with an `iterations` array on usage. `iterations` entries model
// the per-sub-call breakdown of a single API call: executor sub-calls (`type:'message'`)
// plus the advisor's own billed call (`type:'advisor_message'` with its own model). The
// flat top-level usage still describes only the executor (advisor tokens are NOT in it).
function assistantWithIterations(id, model, usage, iterations) {
  const obj = JSON.parse(assistant(id, model, usage));
  obj.message.usage.iterations = iterations;
  return JSON.stringify(obj);
}

const zeroUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  ephemeral_5m_input_tokens: 0,
  ephemeral_1h_input_tokens: 0,
};

test('yields one call per billed API call, never a sum (ADR-019)', () => {
  // given — two separate billed calls for the same model
  const lines = [
    assistant('id-1', 'claude-opus-4-8', { input_tokens: 100, output_tokens: 10 }, '2026-06-22T10:00:00.000Z'),
    assistant('id-2', 'claude-opus-4-8', { input_tokens: 200, output_tokens: 20 }, '2026-06-22T10:01:00.000Z'),
  ];

  // when
  const calls = collectCalls(lines);

  // then
  assert.deepEqual(calls, [
    {
      callKey: 'id-1',
      model: 'claude-opus-4-8',
      usage: { ...zeroUsage, input_tokens: 100, output_tokens: 10 },
      timestamp: '2026-06-22T10:00:00.000Z',
    },
    {
      callKey: 'id-2',
      model: 'claude-opus-4-8',
      usage: { ...zeroUsage, input_tokens: 200, output_tokens: 20 },
      timestamp: '2026-06-22T10:01:00.000Z',
    },
  ]);
});

test('dedupes streaming artifacts sharing a message.id (last wins, first position kept)', () => {
  // given — one billed call written 3x as streaming snapshots: input/cache constant,
  // output_tokens grows; a second call starts between two of its artifacts
  const lines = [
    assistant('id-1', 'claude-opus-4-8', { input_tokens: 500, output_tokens: 5, cache_read_input_tokens: 1000 }),
    assistant('id-1', 'claude-opus-4-8', { input_tokens: 500, output_tokens: 30, cache_read_input_tokens: 1000 }),
    assistant('id-2', 'claude-opus-4-8', { input_tokens: 7 }),
    assistant('id-1', 'claude-opus-4-8', { input_tokens: 500, output_tokens: 80, cache_read_input_tokens: 1000 }),
  ];

  // when
  const calls = collectCalls(lines);

  // then — one call per id, output from the final artifact, transcript order by first artifact
  assert.deepEqual(calls.map(c => c.callKey), ['id-1', 'id-2']);
  assert.deepEqual(calls[0].usage, { ...zeroUsage, input_tokens: 500, output_tokens: 80, cache_read_input_tokens: 1000 });
});

test('flattens the ephemeral cache-write breakdown beside the unchanged total (ADR-014)', () => {
  // given — one call reporting both a 5-minute and a 1-hour ephemeral cache write
  const lines = [
    assistant('id-1', 'claude-opus-4-8', {
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 },
    }),
  ];

  // when
  const [call] = collectCalls(lines);

  // then
  assert.deepEqual(call.usage, {
    ...zeroUsage,
    cache_creation_input_tokens: 300,
    ephemeral_5m_input_tokens: 200,
    ephemeral_1h_input_tokens: 100,
  });
});

test('defaults absent ephemeral cache-write parts to 0', () => {
  // given — one call without cache_creation, one reporting only the 5-minute part
  const lines = [
    assistant('id-1', 'claude-opus-4-8', { input_tokens: 5 }),
    assistant('id-2', 'claude-opus-4-8', { cache_creation_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 200 } }),
  ];

  // when
  const calls = collectCalls(lines);

  // then — no error, no NaN
  assert.deepEqual(calls.map(c => [c.usage.ephemeral_5m_input_tokens, c.usage.ephemeral_1h_input_tokens]), [[0, 0], [200, 0]]);
});

test('honors startIdx (ignores lines before the turn origin)', () => {
  // given — an older call precedes the current turn
  const lines = [
    assistant('old', 'claude-opus-4-8', { input_tokens: 999 }),
    assistant('new', 'claude-opus-4-8', { input_tokens: 1 }),
  ];

  // when
  const calls = collectCalls(lines, 1);

  // then
  assert.deepEqual(calls.map(c => c.callKey), ['new']);
});

test('skips non-assistant, malformed, and incomplete entries', () => {
  // given — only the last line is a complete assistant entry
  const lines = [
    'not json at all',
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { model: 'x', usage: {} } }), // no id
    JSON.stringify({ type: 'assistant', message: { id: 'y', usage: {} } }), // no model
    assistant('ok', 'claude-opus-4-8', { input_tokens: 7 }),
  ];

  // when
  const calls = collectCalls(lines);

  // then
  assert.deepEqual(calls.map(c => [c.callKey, c.usage.input_tokens]), [['ok', 7]]);
});

test('empty input yields no calls', () => {
  // given / when / then
  assert.deepEqual(collectCalls([]), []);
});

test('makes every advisor_message iteration a call of its own model, separate from the executor', () => {
  // given — one executor (Haiku) API call that consulted the advisor (Opus). The flat
  // usage is the executor's; the advisor's billing is only in iterations[].
  const lines = [
    assistantWithIterations(
      'id-1',
      'claude-haiku-4-5',
      { input_tokens: 9, output_tokens: 2561, cache_creation_input_tokens: 11523, cache_read_input_tokens: 72989 },
      [
        { type: 'message', input_tokens: 8, output_tokens: 1907 },
        {
          type: 'advisor_message',
          model: 'claude-opus-4-8',
          input_tokens: 58878,
          output_tokens: 5926,
          cache_creation_input_tokens: 900,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 900 },
        },
        { type: 'message', input_tokens: 1, output_tokens: 654 },
      ],
    ),
  ];

  // when
  const calls = collectCalls(lines);

  // then — executor keeps only its flat totals (executor iterations add nothing);
  // the advisor is its own call
  assert.deepEqual(calls.map(c => [c.callKey, c.model]), [
    ['id-1', 'claude-haiku-4-5'],
    ['id-1#advisor0', 'claude-opus-4-8'],
  ]);
  assert.deepEqual(calls[0].usage, {
    ...zeroUsage,
    input_tokens: 9,
    output_tokens: 2561,
    cache_creation_input_tokens: 11523,
    cache_read_input_tokens: 72989,
  });
  assert.deepEqual(calls[1].usage, {
    ...zeroUsage,
    input_tokens: 58878,
    output_tokens: 5926,
    cache_creation_input_tokens: 900,
    ephemeral_1h_input_tokens: 900,
  });
});

test('numbers several advisor iterations of one call by advisor order, skipping executor iterations', () => {
  // given — the advisor was consulted twice inside one executor call
  const lines = [
    assistantWithIterations('id-1', 'claude-haiku-4-5', { input_tokens: 9 }, [
      { type: 'message', input_tokens: 1 },
      { type: 'advisor_message', model: 'claude-opus-4-8', input_tokens: 100 },
      { type: 'message', input_tokens: 1 },
      { type: 'advisor_message', model: 'claude-opus-4-8', input_tokens: 200 },
    ]),
  ];

  // when
  const calls = collectCalls(lines);

  // then
  assert.deepEqual(calls.map(c => [c.callKey, c.usage.input_tokens]), [
    ['id-1', 9],
    ['id-1#advisor0', 100],
    ['id-1#advisor1', 200],
  ]);
});

test('counts an advisor iteration once per message.id across streaming artifacts', () => {
  // given — one billed call written 3x as streaming snapshots (shared message.id); the
  // advisor iteration is constant across them, exactly like input/cache fields
  const advisorIter = { type: 'advisor_message', model: 'claude-opus-4-8', input_tokens: 100, output_tokens: 5 };
  const lines = [
    assistantWithIterations('id-1', 'claude-haiku-4-5', { input_tokens: 9, output_tokens: 1 }, [advisorIter]),
    assistantWithIterations('id-1', 'claude-haiku-4-5', { input_tokens: 9, output_tokens: 40 }, [advisorIter]),
    assistantWithIterations('id-1', 'claude-haiku-4-5', { input_tokens: 9, output_tokens: 80 }, [advisorIter]),
  ];

  // when
  const calls = collectCalls(lines);

  // then
  assert.deepEqual(calls.map(c => [c.callKey, c.usage.output_tokens]), [['id-1', 80], ['id-1#advisor0', 5]]);
});

test('keeps a same-model advisor iteration apart from its executor call', () => {
  // given — an advisor of the executor's own model
  const lines = [
    assistantWithIterations('id-1', 'claude-opus-4-8', { input_tokens: 9 },
      [{ type: 'advisor_message', model: 'claude-opus-4-8', input_tokens: 500 }]),
  ];

  // when
  const calls = collectCalls(lines);

  // then — two calls with distinct idempotency keys
  assert.deepEqual(calls.map(c => [c.callKey, c.model, c.usage.input_tokens]), [
    ['id-1', 'claude-opus-4-8', 9],
    ['id-1#advisor0', 'claude-opus-4-8', 500],
  ]);
  assert.notEqual(entryId('sess', calls[0].callKey), entryId('sess', calls[1].callKey));
});

// --- Idempotency key (ADR-019) ---

test('derives a deterministic entryId per call, apart from every per-turn key up to 0.8.1', () => {
  // given/when/then — same input same key; different session or call different key; the
  // literal hash pins the `call|` format so a change can't slip through unnoticed
  assert.equal(entryId('s', 'msg_1'), entryId('s', 'msg_1'));
  assert.notEqual(entryId('s', 'msg_1'), entryId('s', 'msg_2'));
  assert.notEqual(entryId('s', 'msg_1'), entryId('t', 'msg_1'));
  assert.equal(entryId('s', 'msg_1'), require('crypto').createHash('sha1').update('call|s|msg_1').digest('hex'));
});
