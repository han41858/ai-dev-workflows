import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModels } from '../src/model/models.mjs';
import { readConfig } from './fixtures.mjs';
import { hash } from '../src/policy.ts';
const pass = {
  status: 'pass',
  reasonDetailCode: 'none',
  verdict: 'approve',
  findings: [],
  summary: '확인 완료',
};
const codex = (v) =>
  Response.json({
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(v) }] }],
  });
const claude = (v) =>
  Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(v) }] });
const stream = (events) =>
  new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
function harness(agent, responses, limits = {}, override = {}) {
  const bodies = [],
    rows = [];
  const m = createModels({
    keys: { codex: 'test', claude: 'test' },
    modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
    limits: {
      ...JSON.parse(readConfig('manual')).limits,
      codexEffort: 'medium',
      reviewTurns: 3,
      ...limits,
    },
    log: () => {},
    sleep: async () => {},
    usageTracker: { record: (row) => rows.push(row) },
    request: async (_url, { body, signal }) => {
      bodies.push(JSON.parse(body));
      const next = responses.shift();
      return typeof next === 'function' ? next(signal) : next;
    },
    ...override,
  });
  return {
    bodies,
    rows,
    go: () => {
      m.verify();
      return m.run({
        mode: 'review',
        agent,
        instructions: '규칙',
        context: '요청',
        inspect: () => '확인',
      });
    },
  };
}
test('Claude 서명 분할, 도구 JSON 조각과 이전 메시지를 보존하고 최종 턴에는 결과만 받는다', async () => {
  const delta = (index, delta) => ({ type: 'content_block_delta', index, delta });
  const start = (index, content_block) => ({ type: 'content_block_start', index, content_block });
  const events = [
    { type: 'message_start', message: { model: 'actual-claude', usage: { input_tokens: 20 } } },
    start(0, { type: 'thinking', thinking: '', signature: '' }),
    delta(0, { type: 'thinking_delta', thinking: 'fixture' }),
    ...['part1', 'part2'].map((signature) => delta(0, { type: 'signature_delta', signature })),
    { type: 'content_block_stop', index: 0 },
    start(1, { type: 'tool_use', id: 'a', name: 'read_diff', input: {} }),
    ...['{"line":', '1}'].map((partial_json) =>
      delta(1, { type: 'input_json_delta', partial_json }),
    ),
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ];
  const { go, bodies, rows } = harness('claude', [stream(events), claude(pass)]);
  assert.deepEqual(await go(), pass);
  const [a, b] = bodies;
  assert.equal(
    hash(JSON.stringify([a.system, a.tools, ...a.messages])),
    hash(JSON.stringify([b.system, b.tools, b.messages[0]])),
  );
  assert.equal(b.messages[1].content[0].signature, 'part1part2');
  assert.deepEqual(b.messages[1].content[1].input, { line: 1 });
  assert.match(a.messages[0].content, /남은 API/);
  assert.match(b.messages.at(-1).content.at(-1).text, /최종/);
  assert.equal(b.tool_choice.type, 'none');
  assert.equal(rows[0].responseModel, 'actual-claude');
  assert.equal(rows[0].usage.output_tokens, 7);
});
test('Codex는 암호화 추론, 도구와 처음 요청을 보존하고 턴별 지시를 갱신한다', async () => {
  const output = [
    { type: 'reasoning', encrypted_content: 'fixture' },
    { type: 'function_call', name: 'read_diff', arguments: '{"line":1}', call_id: 'r' },
  ];
  const { go, bodies } = harness('codex', [
    stream([{ type: 'response.completed', response: { status: 'completed', output } }]),
    codex(pass),
  ]);
  await go();
  const [a, b] = bodies;
  assert.deepEqual(b.tools, a.tools);
  assert.deepEqual(b.input.slice(0, 4), [...a.input.slice(0, -1), ...output]);
  assert.match(a.input.at(-1).content, /남은 API/);
  assert.match(b.input.at(-1).content, /최종/);
  assert.equal(b.tool_choice, 'none');
});
test('지적이 비어 있는 변경 요청에서 형식 교정으로 승인할 수 없다', async () => {
  const { go, bodies } = harness('codex', [
    codex({ ...pass, status: 'changes_requested' }),
    codex(pass),
    codex(pass),
  ]);
  await assert.rejects(go(), /보존/);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1].input.at(-2).content, /changes_requested/);
});
test('결제 오류는 재시도하지 않으며, 일시적 실패와 성공 시도는 따로 집계한다', async () => {
  const quota = harness('codex', [
    Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }),
  ]);
  await assert.rejects(quota.go(), { code: 'provider_quota' });
  assert.equal(quota.rows.length, 1);
  const retry = harness('codex', [
    Response.json({ error: { type: 'overloaded_error' } }, { status: 503 }),
    codex(pass),
  ]);
  await retry.go();
  assert.deepEqual(
    retry.rows.map((row) => [row.attempt, row.complete]),
    [
      [1, false],
      [2, true],
    ],
  );
  assert.deepEqual(retry.bodies[0], retry.bodies[1]);
});
test('입력 초과와 모델 누락은 요청 전 거부, 출력 한도와 끊긴 스트림은 재시도하지 않는다', async () => {
  const small = harness('claude', [], { inputBytes: 3 });
  await assert.rejects(small.go(), (error) => {
    assert.equal(error.code, 'input_limit');
    assert.equal(error.limit, 3);
    assert.ok(Number.isSafeInteger(error.size) && error.size > 3);
    return true;
  });
  assert.equal(small.bodies.length, 0);
  assert.throws(() => harness('codex', [], {}, { modelNames: { codex: 'a' } }).go(), {
    code: 'missing_model',
  });
  const output = harness('claude', [Response.json({ stop_reason: 'max_tokens' })]);
  await assert.rejects(output.go(), (error) => {
    assert.equal(error.code, 'output_limit');
    assert.equal(error.outputLimitReached, true);
    assert.ok(Number.isSafeInteger(error.limit) && error.limit > 0);
    return true;
  });
  const lost = harness('claude', [
    stream([{ type: 'message_start', message: { usage: { input_tokens: 3 } } }]),
  ]);
  await assert.rejects(lost.go(), /스트림 종료/);
  assert.equal(lost.rows.length, 1);
  assert.equal(lost.rows[0].usage.input_tokens, 3);
  assert.equal(lost.rows[0].complete, false);
});
for (const agent of ['codex', 'claude']) {
  test(agent + ' 출력 한도 신호가 있으면 완전한 JSON도 무효로 보고 사용량은 기록한다', async () => {
    const data = await (agent === 'codex' ? codex(pass) : claude(pass)).json();
    const limits = { outputTokens: 1000 };
    const cut = Response.json({
      ...data,
      usage: { output_tokens: 17 },
      ...(agent === 'codex'
        ? { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
        : { stop_reason: 'max_tokens' }),
    });
    const run = harness(agent, [cut], limits);
    await assert.rejects(run.go(), { code: 'output_limit', limit: limits.outputTokens });
    assert.equal(run.bodies.length, 1);
    assert.equal(run.rows.length, 1);
    assert.equal(run.rows[0].usage.output_tokens, 17);
  });
}

test('응답 대기 제한은 진행 중인 호출도 중단한다', async () => {
  const wait = (signal) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const slow = harness('claude', [wait], { idleTimeout: 10 });
  await assert.rejects(slow.go(), /대기 시간 초과/);
  assert.equal(slow.rows.length, 1);
});

test('형식 교정에서 운영 차단을 개선 권고로 낮추거나 판단 보류를 승인으로 바꾸지 않는다', async () => {
  const f = {
    path: 'a.ts',
    line: 1,
    defect: '결함',
    evidence: '근거',
    impact: '영향',
    fix: '조치',
  };
  for (const broken of [
    { ...pass, verdict: 'hold' },
    { ...pass, findings: [{ ...f, level: 'operational' }] },
  ]) {
    const { go } = harness('codex', [
      codex(broken),
      codex({ ...pass, findings: [{ ...f, level: 'improvement' }] }),
    ]);
    await assert.rejects(
      go(),
      (error) => error.code === 'invalid_result' && /보존/.test(error.message),
    );
  }
});

test('반복된 형식 오류는 invalid_result로 중단하고 일반 런타임 오류는 가리지 않는다', async () => {
  const bad = harness('codex', [
    Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{invalid' }] }],
    }),
    Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{still-invalid' }] }],
    }),
  ]);
  await assert.rejects(bad.go(), { code: 'invalid_result' });

  const boom = harness(
    'codex',
    [
      Response.json({
        status: 'completed',
        output: [
          { type: 'function_call', name: 'read_diff', arguments: '{"line":1}', call_id: 'r1' },
        ],
      }),
    ],
    {},
    {
      request: async () => {
        throw new TypeError('bug');
      },
    },
  );
  await assert.rejects(boom.go(), { code: 'provider_transport' });

  // Also confirm a non-FormatError thrown by usage tracking bypasses format correction and invalid_result.
  const runtimeModels = createModels({
    keys: { codex: 'test', claude: 'test' },
    modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
    limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium', reviewTurns: 3 },
    log: () => {},
    sleep: async () => {},
    request: async () =>
      Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '{}' }] }],
      }),
    usageTracker: {
      record: () => {
        throw new TypeError('tracker-bug');
      },
    },
  });
  await assert.rejects(
    runtimeModels.run({
      mode: 'review',
      agent: 'codex',
      instructions: '규칙',
      context: '요청',
      inspect: () => '확인',
    }),
    (error) => error instanceof TypeError && error.message === 'tracker-bug',
  );
});

test('응답 프로토콜 형식 오류는 모든 경로에서 invalid_result로 변환하고 개발 진행 범위를 첨부한다', async () => {
  const cases = [
    [
      'codex',
      Response.json({ status: 'incomplete', output: [] }),
      { reviewTurns: 3, turns: 3 },
      'Codex incomplete',
    ],
    [
      'codex',
      Response.json({
        status: 'completed',
        output: [
          { type: 'function_call', name: 'read_diff', arguments: '{"line":1}', call_id: 'r1' },
        ],
      }),
      { reviewTurns: 1, turns: 1 },
      'Codex finalOutput tool call',
    ],
    [
      'codex',
      Response.json({
        status: 'completed',
        output: [{ type: 'function_call', name: 'read_diff', arguments: '{broken', call_id: 'r2' }],
      }),
      { reviewTurns: 3, turns: 3 },
      'Codex malformed tool args',
    ],
    [
      'claude',
      Response.json({ stop_reason: 'tool_use', content: [] }),
      { reviewTurns: 3, turns: 3 },
      'Claude empty tool_use',
    ],
    [
      'claude',
      Response.json({ stop_reason: 'end_turn', content: [{ type: 'unknown_block' }] }),
      { reviewTurns: 3, turns: 3 },
      'Claude unknown block',
    ],
    [
      'claude',
      Response.json({ stop_reason: 'refusal', content: [] }),
      { reviewTurns: 3, turns: 3 },
      'Claude refusal',
    ],
  ];
  for (const [agent, badResponse, limits, label] of cases) {
    const review = harness(agent, [badResponse.clone()], limits);
    await assert.rejects(review.go(), { code: 'invalid_result' }, 'review: ' + label);
    assert.equal(review.bodies.length, 1, 'review no retry: ' + label);

    if (limits.turns === 1) {
      const devSingle = createModels({
        keys: { codex: 'test', claude: 'test' },
        modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
        limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium', ...limits },
        log: () => {},
        sleep: async () => {},
        request: async () => badResponse.clone(),
      });
      await assert.rejects(
        devSingle.run({
          mode: 'development',
          agent,
          instructions: '규칙',
          context: '요청',
          inspect: () => '확인',
        }),
        (error) => error.code === 'invalid_result' && error.progress?.submissions === 0,
        'development finalOutput: ' + label,
      );
      continue;
    }

    const inProgress = {
      status: 'in_progress',
      title: '',
      summary: '중간 편집',
      reasonDetailCode: 'none',
      edits: [{ path: 'a.ts', before: 'old', after: 'new' }],
    };
    const queue = [agent === 'codex' ? codex(inProgress) : claude(inProgress), badResponse.clone()];
    const dev = createModels({
      keys: { codex: 'test', claude: 'test' },
      modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
      limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium', ...limits },
      log: () => {},
      sleep: async () => {},
      request: async () => queue.shift(),
    });
    await assert.rejects(
      dev.run({
        mode: 'development',
        agent,
        instructions: '규칙',
        context: '요청',
        inspect: () => '확인',
      }),
      (error) => {
        assert.equal(error.code, 'invalid_result', label);
        assert.deepEqual(error.progress, { submissions: 1, edits: 1, paths: ['a.ts'] }, label);
        return true;
      },
      'development: ' + label,
    );
  }
});
