import test from 'node:test';
import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { applyDelivery, inningsHighlights, scorecard } from '../src/cricket.js';
import { answerFromFacts, commentaryChoices, createAI, localAbuse, unknown } from '../src/ai.js';

const { LLM_BASE_URL: baseUrl, LLM_MODEL: model, LLM_API_KEY: apiKey } = process.env;
if (!baseUrl || !model || !apiKey) {
  throw new Error('Set LLM_BASE_URL, LLM_MODEL, and LLM_API_KEY in the process environment; this test does not load .env.');
}

let endpoint;
try { endpoint = new URL(baseUrl); }
catch { throw new Error('LLM_BASE_URL must be a valid HTTPS URL.'); }
const hostname = endpoint.hostname.toLowerCase();
if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    hostname === 'localhost' || hostname.endsWith('.localhost') ||
    (isIP(hostname) === 4 && (hostname.startsWith('127.') || hostname === '0.0.0.0')) ||
    hostname === '[::1]' || hostname === '::1') {
  throw new Error('LLM_BASE_URL must be a non-local HTTPS base URL without embedded credentials, query, or fragment.');
}

const calls = [];
const ai = createAI({
  baseUrl,
  model,
  apiKey,
  request: async (url, options) => {
    const request = JSON.parse(options.body);
    const response = await fetch(url, options);
    let output;
    if (response.ok) {
      const content = (await response.clone().json()).choices?.[0]?.message?.content;
      output = typeof content === 'string' ? content.trim() : content;
    }
    calls.push({
      status: response.status,
      input: JSON.parse(request.messages[1].content),
      output
    });
    return response;
  }
});

function assertProviderChoice(call, options) {
  assert.ok(call, 'expected a provider request');
  assert.ok(call.status >= 200 && call.status < 300, `provider returned HTTP ${call.status}`);
  assert.match(call.output, /^\d+$/, 'provider must return only a choice index');
  const index = Number(call.output);
  assert.ok(Number.isSafeInteger(index) && options[index] !== undefined, 'provider choice must be in range');
  return index;
}

test('configured remote provider keeps match output grounded and constrained', { timeout: 120_000 }, async () => {
  const first = applyDelivery(null, { batRuns: 4 }, 1);

  const commentaryOptions = commentaryChoices(first.ball);
  const commentary = await ai.commentary(first.ball);
  assert.equal(commentary.source, 'ai');
  assert.equal(commentary.text, commentaryOptions[assertProviderChoice(calls.at(-1), commentaryOptions)]);

  const card = { ...scorecard(first.state), lastBall: first.ball };
  const question = 'What is the score?';
  const answerOptions = answerFromFacts(question, card);
  const answer = await ai.ask(question, card);
  const answerCall = calls.at(-1);
  assert.equal(answer, answerOptions[assertProviderChoice(answerCall, answerOptions)]);
  assert.deepEqual(answerCall.input.options, answerOptions);

  const callsBeforeUnknown = calls.length;
  assert.equal(await ai.ask('What was the average score at this ground in 2019?', card), unknown);
  assert.equal(calls.length, callsBeforeUnknown, 'unsupported questions must not be sent to the provider');

  const callsBeforeModeration = calls.length;
  assert.equal(await ai.moderate('What a close finish; great over.'), true);
  assert.equal(calls.length, callsBeforeModeration + 1);
  assert.equal(calls.at(-1).status, 200);
  assert.equal(calls.at(-1).input.text, 'What a close finish; great over.');
  assert.equal(calls.at(-1).output, 'ALLOW');

  const blockedText = 'You are a fool.';
  assert.equal(localAbuse(blockedText), false, 'the fixture must reach the remote provider');
  const callsBeforeBlock = calls.length;
  assert.equal(await ai.moderate(blockedText), false);
  assert.equal(calls.length, callsBeforeBlock + 1, 'targeted abuse must be sent to the provider');
  assert.equal(calls.at(-1).status, 200);
  assert.equal(calls.at(-1).input.text, blockedText);
  assert.equal(calls.at(-1).output, 'BLOCK');

  let ended = first.state;
  for (let seq = 2; seq <= 11; seq++) {
    ended = applyDelivery(ended, { batRuns: 0, wicket: true }, seq).state;
  }
  const highlights = inningsHighlights(ended);
  assert.equal(highlights.length, 3);
  const summaryOptions = [
    [highlights[0], highlights[1], highlights[2]],
    [highlights[2], highlights[0], highlights[1]],
    [highlights[1], highlights[0], highlights[2]]
  ];
  const summary = await ai.summarize(highlights);
  const summaryCall = calls.at(-1);
  const choice = assertProviderChoice(summaryCall, summaryOptions);
  assert.equal(summary.source, 'ai');
  assert.deepEqual(summaryCall.input.data.inningsFacts, highlights);
  assert.deepEqual(summary.text, summaryOptions[choice]);
});
