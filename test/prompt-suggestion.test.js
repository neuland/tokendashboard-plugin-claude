'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { inSandboxAsync, readQueue } = require('./helpers.js');
const { collectSuggestionCall, entryId } = require('../hook.js');

// A prompt suggestion (ADR-020) is never in the transcript; it is recognized by the cache the
// next turn's first call reads: E's whole context plus E's output.

const MODEL = 'claude-opus-5';

const userPrompt = text => JSON.stringify({ type: 'user', message: { content: text } });

const assistant = (id, u, { model = MODEL, stopReason = 'end_turn' } = {}) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: `2026-11-18T10:00:00.000Z#${id}`,
    message: {
      id,
      model,
      stop_reason: stopReason,
      usage: {
        input_tokens: 1,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        ...u,
      },
    },
  });

// E: read 10,000 from the cache, wrote 2,000, answered with 300 tokens.
const lastCallOfTurn1 = (opts = {}) =>
  assistant('msg-e', { cache_read_input_tokens: 10000, cache_creation_input_tokens: 2000, output_tokens: 300 }, opts);
const firstCallOfTurn2 = (cacheRead, opts = {}) =>
  assistant('msg-n', { cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 50, output_tokens: 40 }, opts);

const transcript = (...turn2) => [userPrompt('turn 1'), lastCallOfTurn1(), userPrompt('turn 2'), ...turn2];
const ORIGIN_OF_TURN_2 = 2;

test('collectSuggestionCall', async t => {
  await t.test('reconstructs the suggestion when the next call reads E\'s context plus its output', () => {
    // given
    const lines = transcript(firstCallOfTurn2(12300));

    // when
    const call = collectSuggestionCall(lines, ORIGIN_OF_TURN_2);

    // then
    assert.equal(call.callKey, 'msg-e#suggestion');
    assert.equal(call.model, MODEL);
    assert.equal(call.timestamp, '2026-11-18T10:00:00.000Z#msg-e');
    assert.deepEqual(call.usage, {
      input_tokens: 506,
      output_tokens: 20,
      cache_read_input_tokens: 12000,
      cache_creation_input_tokens: 300,
      ephemeral_5m_input_tokens: 0,
      ephemeral_1h_input_tokens: 300,
    });
  });

  await t.test('returns null when no suggestion is recognizable', () => {
    // given / when / then
    assert.equal(collectSuggestionCall(transcript(firstCallOfTurn2(12000)), ORIGIN_OF_TURN_2), null, 'no suggestion ran');
    assert.equal(collectSuggestionCall(transcript(firstCallOfTurn2(0)), ORIGIN_OF_TURN_2), null, 'cache expired');
    assert.equal(collectSuggestionCall(transcript(firstCallOfTurn2(12300, { model: 'claude-sonnet-5' })), ORIGIN_OF_TURN_2), null, 'model change');
    assert.equal(collectSuggestionCall(transcript(), ORIGIN_OF_TURN_2), null, 'no next call yet');
    assert.equal(collectSuggestionCall([userPrompt('turn 1'), firstCallOfTurn2(12300)], 0), null, 'no previous call');
    assert.equal(
      collectSuggestionCall([userPrompt('turn 1'), lastCallOfTurn1({ stopReason: 'tool_use' }), userPrompt('turn 2'), firstCallOfTurn2(12300)], ORIGIN_OF_TURN_2),
      null,
      'previous turn did not end with end_turn',
    );
    assert.equal(
      collectSuggestionCall([userPrompt('turn 1'), assistant('msg-e', { cache_read_input_tokens: 10000 }), userPrompt('turn 2'), firstCallOfTurn2(10000)], ORIGIN_OF_TURN_2),
      null,
      'E without output is undecidable',
    );
  });
});

function writeTranscript(home, lines) {
  const transcriptPath = path.join(home, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, lines.join('\n') + '\n');
  return { transcript_path: transcriptPath, session_id: 's1' };
}

test('capture writes the previous turn\'s prompt suggestion as a call of its own', async () => {
  await inSandboxAsync(async (hook, home) => {
    // given
    const hookData = writeTranscript(home, transcript(firstCallOfTurn2(12300)));

    // when
    await hook.capture(hookData);

    // then
    const ids = readQueue(hook).map(r => r.entry_id).sort();
    assert.deepEqual(ids, [entryId('s1', 'msg-e#suggestion'), entryId('s1', 'msg-n')].sort());
  });
});

test('catchUpCapture writes the same suggestion record as capture', async () => {
  await inSandboxAsync(async (hook, home) => {
    // given
    const hookData = writeTranscript(home, transcript(firstCallOfTurn2(12300)));

    // when
    await hook.catchUpCapture(hookData);

    // then
    const ids = readQueue(hook).map(r => r.entry_id);
    assert.ok(ids.includes(entryId('s1', 'msg-e#suggestion')));
    assert.equal(ids.length, 3);
  });
});
