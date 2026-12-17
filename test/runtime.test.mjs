import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Halt } from '../src/policy.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStructured, estimateCost } from '../src/model/runtime.mjs';
import { createModelUsageTracker, normalizeUsage } from '../src/model/model-usage.mjs';

const options = {
  provider: 'xai',
  model: 'grok-test',
  key: 'dummy-key',
  instructions: 'task',
  input: 'evidence',
  schema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  },
  validate: (v) => v?.ok === true && Object.keys(v).length === 1,
};
const usage = {
  input_tokens: 32,
  input_tokens_details: { cached_tokens: 8 },
  output_tokens: 9,
  output_tokens_details: { reasoning_tokens: 110 },
  total_tokens: 151,
};
const answer = {
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] },
  ],
  usage,
};
for (const [provider, url] of Object.entries({
  openai: 'https://api.openai.com/v1/responses',
  anthropic: 'https://api.anthropic.com/v1/messages',
  xai: 'https://api.x.ai/v1/responses',
})) {
  test(provider + ' 단일 키와 고정 주소, 도구 없는 구조화 요청', async () => {
    const result = await runStructured({
      ...options,
      provider,
      request: async (endpoint, init) => {
        assert.equal(endpoint, url);
        assert.equal(init.redirect, 'error');
        const body = JSON.parse(init.body);
        assert.equal(body.tools, undefined);
        if (provider === 'anthropic') {
          assert.equal(init.headers['x-api-key'], options.key);
          assert.deepEqual(body.output_config.format.schema, options.schema);
          return Response.json({
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: '{"ok":true}' }],
          });
        }
        assert.equal(init.headers.authorization, 'Bearer ' + options.key);
        assert.equal(body.store, false);
        assert.deepEqual(body.text.format.schema, options.schema);
        return Response.json(answer);
      },
    });
    assert.deepEqual(result.value, { ok: true });
  });
}
test('xAI 응답의 캐시·추론 토큰과 과금 추정치를 중복 없이 집계', () => {
  const rates = { input: 2, read: 0.5, output: 6 };
  const counts = normalizeUsage('xai', usage);
  assert.equal(counts.read, 8);
  assert.equal(counts.total, 151);
  assert.equal(counts.output, 9);
  assert.equal(counts.reasoning, 110);
  assert.equal(estimateCost('xai', usage, rates), 766 / 1e6);
  assert.equal(estimateCost('xai', { ...usage, total_tokens: 41 }, rates), undefined);
  assert.equal(estimateCost('xai', {}, rates), undefined);
  assert.equal(
    estimateCost(
      'openai',
      { ...usage, total_tokens: 41, output_tokens_details: { reasoning_tokens: 4 } },
      rates,
    ),
    106 / 1e6,
  );
  assert.equal(
    estimateCost(
      'anthropic',
      {
        input_tokens: 10,
        cache_creation_input_tokens: 1,
        cache_read_input_tokens: 4,
        output_tokens: 3,
      },
      { ...rates, write: 2.5 },
    ),
    42.5 / 1e6,
  );
});
test('xAI 429와 완료 이벤트를 시도별로 기록하고 민감한 원문은 제외', async () => {
  const logs = [],
    rows = [];
  const result = await runStructured({
    ...options,
    usageTracker: createModelUsageTracker({ log: (s) => logs.push(s) }),
    afterCall: (r) => rows.push(r),
    request: async () =>
      rows.length === 0
        ? Response.json(
            { error: { message: 'private' } },
            { status: 429, headers: { 'retry-after': '0' } },
          )
        : new Response(
            'data: ' + JSON.stringify({ type: 'response.completed', response: answer }) + '\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          ),
  });
  assert.deepEqual(
    rows.map((r) => [r.agent, r.attempt, r.complete]),
    [
      ['xai', 1, false],
      ['xai', 2, true],
    ],
  );
  assert.equal(result.usage.total_tokens, 151);
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(''), /private|dummy-key|evidence/);
});
test('설정·입력 한도 위반 시 전송 전 중단', async () => {
  let calls = 0;
  for (const patch of [
    { provider: 'constructor' },
    { key: ' ' },
    { model: '' },
    { limits: { inputBytes: 10 } },
    { limits: { outputTokens: 0 } },
    { validate: null },
  ]) {
    await assert.rejects(
      runStructured({
        ...options,
        ...patch,
        request: async () => {
          calls++;
        },
      }),
    );
  }
  assert.equal(calls, 0);
});
test('도구 호출, 불완전한 응답, 형식 오류, 검증 실패를 공개하지 않는다', async () => {
  for (const patch of [
    { status: 'incomplete' },
    { output: [...answer.output, { type: 'function_call' }] },
    ...['private', '{"ok":false}'].map((text) => ({
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    })),
  ]) {
    await assert.rejects(
      runStructured({ ...options, request: async () => Response.json({ ...answer, ...patch }) }),
      (e) => e.code === 'invalid_result' && !e.message.includes('private'),
    );
  }
});

test('비용 한도 훅이 재시도 전에 중단하고 시도 이력에는 실제 전송만 포함한다', async () => {
  let checks = 0;
  const rows = [];
  await assert.rejects(
    runStructured({
      ...options,
      beforeCall: (info) => {
        assert.deepEqual(Object.keys(info).sort(), ['inputBytes', 'model', 'provider']);
        if (++checks === 2) throw new Error('budget');
      },
      afterCall: (row) => rows.push(row),
      request: async () => Response.json({}, { status: 503, headers: { 'retry-after': '0' } }),
    }),
    /budget/,
  );
  assert.equal(checks, 2);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].httpStatus, 503);
});

test('불명확한 캐시 쓰기와 xAI 총량 누락은 비용 미확인으로 남긴다', () => {
  const rates = { input: 2, read: 0.5, output: 6, write: 3 };
  assert.equal(
    estimateCost(
      'openai',
      {
        ...usage,
        input_tokens_details: { cached_tokens: 2, cache_write_tokens: 4 },
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 41,
      },
      rates,
    ),
    undefined,
  );
  assert.equal(normalizeUsage('xai', { ...usage, total_tokens: undefined }).total, undefined);
  assert.equal(estimateCost('xai', { ...usage, total_tokens: undefined }, rates), undefined);
});

test('체크아웃과 node_modules 경로에서 공통 실행기를 불러온다', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'model-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'node_modules', 'ai-dev-workflows', 'src');
  cpSync(new URL('../src/', import.meta.url), src, { recursive: true });
  const installed = await import(pathToFileURL(join(src, 'model', 'runtime.mjs')).href);
  const request = async () => Response.json(answer);
  for (const run of [runStructured, installed.runStructured]) {
    assert.deepEqual((await run({ ...options, request })).value, { ok: true });
  }
});

test('공급자 오류는 기존 Halt 타입과 공식 표시명을 사용한다', async () => {
  for (const [provider, name] of Object.entries({
    openai: 'OpenAI',
    anthropic: 'Anthropic',
    xai: 'xAI',
  })) {
    await assert.rejects(
      runStructured({
        ...options,
        provider,
        request: async () => Response.json({}, { status: 401 }),
      }),
      (err) =>
        err instanceof Halt &&
        err.code === 'provider_401' &&
        err.message.startsWith(name + ' API HTTP 401'),
    );
  }
});
