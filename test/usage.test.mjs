import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModels } from '../src/model/models.mjs';
import {
  createModelUsageTracker,
  modelUsageFields,
  normalizeUsage,
} from '../src/model/model-usage.mjs';

test('provider input conventions and unknown fields remain distinct', () => {
  const raw = {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 },
    output_tokens: 10,
    output_tokens_details: { reasoning_tokens: 4 },
    total_tokens: 110,
  };
  assert.deepEqual(modelUsageFields(raw), raw);
  assert.deepEqual(normalizeUsage('codex', raw), {
    input: 100,
    general: undefined,
    read: 40,
    write: 30,
    output: 10,
    reasoning: 4,
    total: 110,
    cacheMismatch: false,
  });
  assert.equal(normalizeUsage('codex', { ...raw, input_tokens: 50 }).cacheMismatch, true);
  assert.equal(normalizeUsage('codex', {}).total, undefined);
  assert.equal(
    normalizeUsage('claude', {
      input_tokens: 5,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 20,
      output_tokens: 3,
    }).total,
    38,
  );
  assert.equal(normalizeUsage('claude', { input_tokens: 5 }).input, undefined);
});

test('summary distinguishes no calls, missing usage and observed zero', () => {
  const log = [];
  const tracker = createModelUsageTracker({ log: (line) => log.push(line) });
  assert.match(tracker.summary(), /모델 호출 없음/);
  tracker.record({
    agent: 'codex',
    mode: 'development',
    requestedModel: 'mock',
    complete: false,
  });
  tracker.record({
    agent: 'codex',
    mode: 'development',
    requestedModel: 'mock',
    responseModel: 'actual-model',
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    },
    complete: true,
  });
  assert.match(tracker.summary(), /actual-model \(응답\)/);
  assert.match(tracker.summary(), /mock \(요청\)/);
  const summary = tracker.summary();
  assert.match(summary, /\| \*\*전체\*\* \| 2 \| 1 \| 1 \| 0 \| 0 \|/);
  assert.doesNotMatch(tracker.summary(), /0 \(부분\)/);
  assert.equal(log.length, 2);
});

test('Claude interrupted stream records latest cumulative usage once', async () => {
  const logs = [];
  const tracker = createModelUsageTracker({ log: (line) => logs.push(line) });
  const events = [
    {
      type: 'message_start',
      message: {
        model: 'actual-claude',
        usage: {
          input_tokens: 5,
          cache_creation_input_tokens: 10,
          cache_read_input_tokens: 20,
          output_tokens: 1,
        },
      },
    },
    { type: 'message_delta', delta: {}, usage: { output_tokens: 3 } },
    { type: 'message_delta', delta: {}, usage: { output_tokens: 7 } },
  ];
  const models = createModels({
    limits: {
      turns: 4,
      reviewTurns: 4,
      idleTimeout: 5000,
      requestTimeout: 15000,
      inputBytes: 50000,
      outputTokens: 800,
    },
    keys: { claude: 'mock' },
    modelNames: { claude: 'mock' },
    log: () => {},
    usageTracker: tracker,
    request: async () =>
      new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  });
  await assert.rejects(
    models.run({
      agent: 'claude',
      mode: 'review',
      instructions: 'Review',
      context: 'Test',
      inspect: () => '',
    }),
  );
  assert.equal(logs.length, 1);
  const record = JSON.parse(logs[0]);
  assert.equal(record.complete, false);
  assert.equal(record.requireResult, false);
  assert.equal(record.normalized.total, 42);
  assert.equal(record.normalized.output, 7);
  assert.match(tracker.summary(), /42 \(잠정\)/);
});

test('retry and terminal response are separate attempts', async () => {
  const logs = [];
  const tracker = createModelUsageTracker({ log: (line) => logs.push(line) });
  let requests = 0;
  const models = createModels({
    limits: {
      turns: 4,
      reviewTurns: 4,
      idleTimeout: 5000,
      requestTimeout: 15000,
      inputBytes: 50000,
      outputTokens: 800,
    },
    keys: { codex: 'mock' },
    modelNames: { codex: 'mock' },
    log: () => {},
    usageTracker: tracker,
    sleep: async () => {},
    request: async () => {
      if (++requests === 1) return Response.json({}, { status: 429 });
      return Response.json({
        status: 'completed',
        model: 'actual-codex',
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 20, cache_write_tokens: 50 },
          output_tokens: 10,
          total_tokens: 110,
        },
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify({
                  status: 'pass',
                  verdict: 'approve',
                  summary: '검토 완료',
                  findings: [],
                }),
              },
            ],
          },
        ],
      });
    },
  });
  const result = await models.run({
    agent: 'codex',
    mode: 'review',
    instructions: 'Review',
    context: 'Test',
    inspect: () => '',
  });
  assert.equal(result.status, 'pass');
  assert.equal(logs.length, 2);
  assert.equal(JSON.parse(logs[0]).hasUsage, false);
  assert.equal(JSON.parse(logs[0]).requireResult, false);
  assert.equal(JSON.parse(logs[1]).normalized.total, 110);
  const summary = tracker.summary();
  assert.match(summary, /\| \*\*전체\*\* \| 2 \| 1 \| 1 \| 0 \| 100 \|/);
  assert.match(summary, /\| 110 \| 20.0% \| 0 \|/);
  assert.doesNotMatch(summary, /110 \(부분\)/);
});

test('summary groups different providers and roles without double counting', () => {
  const tracker = createModelUsageTracker({ log: () => {} });
  tracker.record({
    agent: 'codex',
    mode: 'review',
    requestedModel: 'mock',
    responseModel: 'actual-codex',
    complete: true,
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 },
      output_tokens: 10,
      total_tokens: 110,
    },
  });
  tracker.record({
    agent: 'claude',
    mode: 'development',
    requestedModel: 'mock',
    responseModel: 'actual-claude',
    complete: true,
    usage: {
      input_tokens: 20,
      cache_creation_input_tokens: 30,
      cache_read_input_tokens: 50,
      output_tokens: 5,
    },
  });
  const summary = tracker.summary();
  assert.match(summary, /OpenAI · 리뷰 · actual-codex/);
  assert.match(summary, /Anthropic · 개발 · actual-claude/);
  assert.match(
    summary,
    /\| \*\*전체\*\* \| 2 \| 2 \| 0 \| 0 \| 200 \| 20 \(부분\) \| 90 \| 60 \| 15 \| 미확인 \| 215 \| 45.0% \| 0 \|/,
  );
});

test('known usage with a missing cache field remains partial', () => {
  const tracker = createModelUsageTracker({ log: () => {} });
  const common = {
    agent: 'codex',
    mode: 'review',
    requestedModel: 'mock',
    complete: true,
  };
  tracker.record({
    ...common,
    usage: {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 10,
    },
  });
  tracker.record({
    ...common,
    usage: { input_tokens: 100, output_tokens: 10 },
  });
  const summary = tracker.summary();
  assert.match(summary, /40 \(부분\)/);
  assert.match(summary, /\| 220 \| 미확인 \| 0 \|/);
});
