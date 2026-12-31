import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModels } from '../src/model/models.mjs';
import { fixture } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';

const secret = 'PRIVATE_PROVIDER_TEXT';
const edit = {
  path: 'src/sum.mjs',
  before: 'a + b;',
  after: 'a + b;\nexport const subtract = (a, b) => a - b;',
};
const noop = { ...edit, after: edit.before };
const done = (edits) => ({
  status: 'completed',
  reasonDetailCode: 'none',
  title: '✨ 계산: 뺄셈 추가',
  summary: secret,
  edits,
});
const partial = (edits) => ({ ...done(edits), status: 'in_progress', title: '' });
const hold = { ...done([]), status: 'needs_human', reasonDetailCode: 'missing_context' };
const { edits: _edits, ...missing } = done([edit]);
const broken = '{"summary":"' + secret;
const raw = (value) => (typeof value === 'string' ? value : JSON.stringify(value));

function develop(agent, replies, limits = {}) {
  const bodies = [];
  const model = createModels({
    keys: { codex: 'test', claude: 'test' },
    modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
    limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium', ...limits },
    log: () => {},
    sleep: async () => {},
    request: async (_url, { body }) => {
      const text = raw(replies[bodies.length]);
      bodies.push(JSON.parse(body));
      return Response.json(
        agent === 'codex'
          ? {
              status: 'completed',
              output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
            }
          : { stop_reason: 'end_turn', content: [{ type: 'text', text }] },
      );
    },
  });
  const go = () =>
    model.run({
      mode: 'development',
      agent,
      instructions: '규칙',
      context: '요청',
      inspect: () => '확인',
    });
  return { bodies, go };
}
// The feedback is the last user message (Codex) or the start of the last user turn (Claude).
const feedback = (agent, body) =>
  agent === 'codex' ? body.input.at(-2).content : body.messages.at(-1).content;

const failures = [
  ['빈 편집', done([]), 'empty_edits', /적용할 편집이 없습니다/],
  ['내용이 같은 편집', done([noop, noop]), 'no_effective_change', /내용을 바꾸지 않습니다/],
  ['필수 필드 누락', missing, 'missing_field', /JSON 형식/],
  ['잘못된 JSON', broken, 'invalid_json', /유효한 JSON/],
];
for (const agent of ['codex', 'claude'])
  for (const [label, bad, type, message] of failures) {
    test(agent + ' ' + label + ' · 한 번만 교정하고 반복되면 오류 유형을 남긴다', async () => {
      const fixed = develop(agent, [bad, done([edit])]);
      assert.deepEqual((await fixed.go()).edits, [edit]);
      assert.equal(fixed.bodies.length, 2);
      const note = feedback(agent, fixed.bodies[1]);
      assert.match(note, message);
      assert.doesNotMatch(note, new RegExp(secret));

      const repeated = develop(agent, [bad, bad, done([edit])]);
      await assert.rejects(repeated.go(), (error) => {
        assert.equal(error.code, 'invalid_result');
        assert.equal(error.resultError, type);
        assert.match(error.message, message);
        assert.doesNotMatch(error.message, new RegExp(secret));
        assert.deepEqual(error.progress, { submissions: 0, edits: 0, paths: [] });
        return true;
      });
      assert.equal(repeated.bodies.length, 2);
    });
  }

test('형식 교정 뒤 빈 편집을 받아도 추가로 교정하지 않고 마지막 오류 유형으로 중단한다', async () => {
  const run = develop('codex', [broken, done([]), done([edit])]);
  await assert.rejects(run.go(), { code: 'invalid_result', resultError: 'empty_edits' });
  assert.equal(run.bodies.length, 2);
});

test('마지막 턴의 응답 오류는 교정 요청 없이 유형을 남긴다', async () => {
  for (const [, bad, type] of failures) {
    const run = develop('claude', [bad, done([edit])], { turns: 1 });
    await assert.rejects(run.go(), { code: 'invalid_result', resultError: type });
    assert.equal(run.bodies.length, 1);
  }
});

test('응답 구조가 잘못되면 추가 호출 없이 응답 구성 오류로 중단한다', async (t) => {
  const codex = (output) => ({ status: 'completed', output });
  const claude = (content, stop_reason = 'end_turn') => ({ stop_reason, content });
  const text = (value) => [{ type: 'message', content: value }];
  const codexCall = {
    type: 'function_call',
    call_id: 'a',
    name: 'read_diff',
    arguments: '{"line":1}',
  };
  const claudeCall = { type: 'tool_use', id: 'a', name: 'read_diff', input: { line: 1 } };
  for (const [agent, reply] of [
    ['codex', codex({ secret })],
    ['codex', codex(secret)],
    ['codex', codex([null])],
    ['codex', codex([secret])],
    ['codex', codex(text({ secret }))],
    ['codex', codex(text([null]))],
    ['codex', codex(text([{ type: 'output_text', text: { secret } }]))],
    ['codex', codex(null)],
    ['codex', codex(undefined)],
    ['codex', codex([[]])],
    ['codex', codex([{}])],
    ['codex', codex([{ type: 7 }])],
    ['codex', codex([{ type: '' }])],
    ['codex', codex(text(null))],
    ['codex', codex(text(undefined))],
    ['codex', codex(text([[]]))],
    ['codex', codex(text([{ text: secret }]))],
    ['codex', codex([{ type: 'function_call', name: 'read_diff', arguments: '{}' }])],
    ['codex', codex([{ type: 'function_call', call_id: 'a', arguments: '{}' }])],
    ['codex', codex([{ type: 'function_call', call_id: 'a', name: 'read_diff', arguments: {} }])],
    ['codex', null],
    ['claude', claude({ secret })],
    ['claude', claude({ secret }, 'tool_use')],
    ['claude', claude([null])],
    ['claude', claude([{ type: 'text', text: { secret } }])],
    ['claude', claude(null)],
    ['claude', claude(undefined)],
    ['claude', claude(null, 'tool_use')],
    ['claude', claude([[]])],
    ['claude', claude([{}])],
    ['claude', claude([{ type: 'tool_use', name: 'read_diff', input: {} }], 'tool_use')],
    ['claude', claude([{ type: 'tool_use', id: 'a', input: {} }], 'tool_use')],
    // Valid arguments, so only the damaged identifier or input can stop the tool.
    ...['', '  '].flatMap((blank) => [
      ['codex', codex([{ ...codexCall, call_id: blank }])],
      ['codex', codex([{ ...codexCall, name: blank }])],
      ['claude', claude([{ ...claudeCall, id: blank }], 'tool_use')],
      ['claude', claude([{ ...claudeCall, name: blank }], 'tool_use')],
    ]),
    ...[undefined, null, [], '{"line":1}'].map((input) => [
      'claude',
      claude([{ ...claudeCall, input }], 'tool_use'),
    ]),
    ['claude', null],
  ])
    for (const mode of ['development', 'review']) {
      let calls = 0;
      let inspected = 0;
      const inspect = () => (inspected++, '');
      const model = createModels({
        keys: { codex: 'test', claude: 'test' },
        modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
        limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium' },
        log: () => {},
        request: async () => (calls++, Response.json(reply)),
      });
      const run = model.run({ mode, agent, instructions: '', context: '', inspect });
      await assert.rejects(run, (error) => {
        assert.equal(error.code, 'invalid_result', JSON.stringify(reply));
        assert.equal(error.resultError, 'invalid_response');
        assert.doesNotMatch(error.message, new RegExp(secret));
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(inspected, 0);
    }
});

test('추론 블록의 선택 필드가 비어 있어도 정상 응답으로 처리한다', async () => {
  const text = JSON.stringify(done([edit]));
  const replies = {
    codex: {
      status: 'completed',
      output: [
        { type: 'reasoning', id: 'r', summary: [], content: null, encrypted_content: 'x' },
        { type: 'message', content: [{ type: 'output_text', text }] },
      ],
    },
    claude: {
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: '', signature: 'x' },
        { type: 'text', text },
      ],
    },
  };
  for (const [agent, reply] of Object.entries(replies)) {
    const model = createModels({
      keys: { codex: 'test', claude: 'test' },
      modelNames: { codex: 'openai-test', claude: 'anthropic-test' },
      limits: { ...JSON.parse(readConfig('manual')).limits, codexEffort: 'medium' },
      log: () => {},
      request: async () => Response.json(reply),
    });
    const mode = 'development';
    const run = await model.run({ mode, agent, instructions: '', context: '', inspect: () => '' });
    assert.deepEqual(run.edits, [edit]);
  }
});

test('마지막 턴의 정상 중간 제출은 형식 교정 실패로 남기지 않는다', async () => {
  for (const agent of ['codex', 'claude']) {
    const run = develop(agent, [done([]), partial([edit])], { turns: 2 });
    await assert.rejects(run.go(), (error) => {
      assert.equal(error.code, 'budget_exhausted');
      assert.equal(error.resultError, undefined);
      return true;
    });
    assert.equal(run.bodies.length, 2);
  }
});

for (const agent of ['codex', 'claude']) {
  test(agent + ' 부분 JSON은 무효이며 교정 후 수락된 편집만 이어서 적용한다', async () => {
    const tail = { ...edit, before: edit.after, after: edit.after + '\n// 이어진 변경' };
    const cut = JSON.stringify(partial([tail])).slice(0, -1);
    const run = develop(agent, [partial([edit]), cut, done([tail])]);
    assert.deepEqual((await run.go()).edits, [edit, tail]);
    assert.equal(run.bodies.length, 3);
    assert.match(feedback(agent, run.bodies[2]), /유효한 JSON/);
  });
}

test('교정 뒤 정상 중간 제출을 받으면 이후 한도 중단에 이전 오류 유형을 남기지 않는다', async () => {
  const settled = develop('codex', [done([]), partial([edit]), partial([])], { turns: 3 });
  await assert.rejects(settled.go(), (error) => {
    assert.equal(error.code, 'budget_exhausted');
    assert.equal(error.resultError, undefined);
    return true;
  });
});

test('중간 제출에 편집이 있으면 빈 완료 제출을 허용하고 없으면 빈 편집으로 구분한다', async () => {
  const saved = develop('codex', [partial([edit]), done([])]);
  assert.deepEqual((await saved.go()).edits, [edit]);
  assert.equal(saved.bodies.length, 2);
  // An empty in_progress response only continues. It is neither an error nor a submission.
  const none = develop('codex', [partial([]), done([]), done([])]);
  await assert.rejects(none.go(), (error) => {
    assert.equal(error.resultError, 'empty_edits');
    assert.equal(error.progress.submissions, 0);
    return true;
  });
  assert.equal(none.bodies.length, 3);
  const same = develop('codex', [partial([noop]), done([]), done([])]);
  await assert.rejects(same.go(), { resultError: 'no_effective_change' });
  const mixed = develop('codex', [partial([noop]), done([edit])]);
  assert.deepEqual((await mixed.go()).edits, [noop, edit]);
});

test('편집 없는 사람 확인 요청은 교정하지 않고 교정 응답으로도 받을 수 있다', async () => {
  const direct = develop('codex', [hold]);
  assert.equal((await direct.go()).status, 'needs_human');
  assert.equal(direct.bodies.length, 1);
  const after = develop('codex', [done([]), hold]);
  const result = await after.go();
  assert.equal(result.status, 'needs_human');
  assert.equal(result.reasonDetailCode, 'missing_context');
});

// The production journal keeps no free text, so check what the public comment finally says.
async function halted(f, code) {
  const c = await f.read();
  assert.equal(c.execution.status, 'needs_human');
  assert.equal(c.execution.reasonCode, code);
  assert.equal(c.execution.reservation, undefined);
  const comment = f.local.comment.body.split('<!--')[0];
  const blob = Buffer.from(f.local.comment.body.match(/-ai-state:([^ ]+)/)[1], 'base64');
  assert.doesNotMatch(comment + blob, new RegExp(secret));
  return { c, comment };
}
for (const [label, bad, type, reason] of [
  ['빈 편집', done([]), 'empty_edits', /빈 편집/],
  ['내용이 같은 편집', done([noop]), 'no_effective_change', /실제 변경 없음/],
  ['필수 필드 누락', missing, 'missing_field', /필수 필드 누락/],
  ['잘못된 JSON', broken, 'invalid_json', /JSON 해석 오류/],
])
  test('실행 기록 · ' + label + ' 유형을 공개 댓글에 남기고 게시하지 않는다', async (t) => {
    const f = fixture(t);
    const log = t.mock.method(console, 'error', () => {});
    let checks = 0;
    f.hooks.runner = () => (checks++, { ok: true, ms: 1 });
    const request = f.hooks.request;
    f.hooks.request = async (...args) => {
      const response = await (await request(...args)).json();
      return Response.json({
        ...response,
        output: [{ type: 'message', content: [{ type: 'output_text', text: raw(bad) }] }],
      });
    };
    await f.run();
    const { c, comment } = await halted(f, 'invalid_result');
    assert.match(comment, reason);
    assert.equal(c.resultError, type);
    assert.equal(c.execution.failureKind, 'model_step');
    assert.equal(c.usage.requests, 2);
    assert.equal(c.usage.repairs ?? 0, 0);
    assert.equal(checks, 0);
    assert.equal(f.local.prCount, 0);
    assert.equal(await f.rt.repo.head('ai/issue-7'), null);
    const line = log.mock.calls.map((v) => v.arguments[0]).find((v) => /automation_halt/.test(v));
    assert.equal(JSON.parse(line).resultError, type);
  });

test('실행 기록 · 요청 한도로 교정하지 못하면 한도와 응답 오류 유형을 함께 남긴다', async (t) => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  f.rt.config.limits.requests = 2;
  f.local.respond = () => done([]);
  await f.run();
  const { c, comment } = await halted(f, 'budget_exhausted');
  assert.equal(c.resultError, 'empty_edits');
  assert.match(comment, /모델 요청.* · 교정하지 못한 응답 · 빈 편집/);
  assert.equal(c.usage.requests, 1);
  assert.equal(f.local.prCount, 0);
});

test('실행 기록 · 사람 확인 요청은 응답 오류와 구분해 보류한다', async (t) => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  f.local.respond = () => hold;
  await f.run();
  const { c, comment } = await halted(f, 'developer_blocked');
  assert.equal(c.execution.reasonDetailCode, 'missing_context');
  assert.equal(c.resultError, undefined);
  assert.match(comment, /필요한 정보가 부족/);
  assert.equal(c.usage.requests, 1);
});

test('실행 기록 · 서로 상쇄되는 편집은 변경 없음으로 중단하고 게시하지 않는다', async (t) => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  f.local.respond = () => done([edit, { ...edit, before: edit.after, after: edit.before }]);
  await f.run();
  const { c, comment } = await halted(f, 'no_change');
  assert.match(comment, /실제 변경 없음/);
  assert.equal(c.usage.requests, 1);
  assert.equal(f.local.prCount, 0);
});

const finding = {
  path: 'src/sum.mjs',
  level: 'blocker',
  line: 1,
  defect: '음수 처리 누락',
  impact: '오답',
  evidence: '근거',
  fix: '처리 추가',
};
for (const [label, edits, code, requests] of [
  ['빈 편집', [], 'invalid_result', 4],
  ['상쇄되는 편집', [edit, { ...edit, before: edit.after, after: edit.before }], 'no_change', 3],
  [
    '기준으로 되돌리는 편집',
    [{ ...edit, before: edit.after, after: edit.before }],
    'empty_diff',
    3,
  ],
])
  test('리뷰 보완 · 기존 후보가 있어도 ' + label + '은 보완 성공이나 게시가 아니다', async (t) => {
    const f = fixture(t);
    t.mock.method(console, 'error', () => {});
    let head;
    f.local.respond = (dev, result) => {
      if (!dev)
        return { ...result, status: 'changes_requested', verdict: 'minor', findings: [finding] };
      if (f.local.modelCalls === 1) return result;
      head ??= f.local.git('rev-parse', 'ai/issue-7');
      return done(edits);
    };
    await f.run();
    const { c } = await halted(f, code);
    assert.equal(c.usage.requests, requests);
    assert.deepEqual(c.execution.lastRepair, {
      phase: 'review',
      reason: 'changes_requested',
      result: 'interrupted',
    });
    assert.equal(c.evidence.head, head);
    assert.equal(f.local.git('rev-parse', 'ai/issue-7'), head);
    assert.equal(c.evidence.reviewed, undefined);
    assert.equal(f.local.mergeCount, 0);
  });

test('검사 보완 · 실패한 후보는 적용되지 않으므로 빈 편집을 교정하고 다시 제출받는다', async (t) => {
  const f = fixture(t);
  let runs = 0;
  f.hooks.runner = (_dir, _image, step) => ({
    // Fail the first candidate only. The baseline check that follows passes.
    ok: step.name !== 'test' || ++runs !== 1,
    diagnosis: 'test exit 1',
  });
  const bodies = [];
  f.local.respond = (dev, result, body) => {
    if (!dev) return result;
    bodies.push(body);
    return bodies.length === 2 ? done([]) : done([edit]);
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.status, 'waiting_merge');
  assert.equal(c.execution.lastRepair.result, 'passed');
  assert.equal(c.usage.requests, 4);
  assert.equal(c.usage.repairs, 1);
  assert.match(bodies[2], /previousCandidate가 있으면 이전 후보의 편집도 적용되지 않았습니다/);
  assert.equal(f.local.prCount, 1);
});

test('잘못된 응답을 검증 규칙별로 구분하고 외부 필드 이름과 값을 싣지 않는다', async () => {
  const { validateDevelopment, validateReview } = await import('../src/model/models.mjs');
  const { resultError, resultErrorMessage } = await import('../src/model/result-error.ts');
  assert.equal(resultError('invalid_fields'), 'invalid_fields');
  const good = done([edit]);
  const pass = { status: 'pass', verdict: 'approve', summary: '승인', findings: [] };
  for (const [patch, type, review] of [
    [{ [secret]: true }, 'unexpected_field'],
    [{ edits: [{ ...edit, after: 4 }] }, 'field_type'],
    [{ status: secret }, 'field_enum'],
    [{ title: secret }, 'invalid_title'],
    [{ summary: ' ' }, 'empty_summary'],
    [{ summary: 'a'.repeat(10000) }, 'summary_limit'],
    [{ edits: [edit, edit] }, 'edit_limit'],
    [{ verdict: 'minor' }, 'review_mismatch', true],
    [
      {
        findings: [
          {
            level: 'suggestion',
            path: secret,
            line: 0,
            defect: secret,
            evidence: secret,
            impact: secret,
            fix: secret,
          },
        ],
      },
      'invalid_finding',
      true,
    ],
  ]) {
    assert.throws(
      () =>
        review
          ? validateReview({ ...pass, ...patch })
          : validateDevelopment({ ...good, ...patch }, 1),
      (e) => {
        assert.equal(e.type, type);
        assert.equal(resultError(type), type);
        assert.doesNotMatch(e.message + resultErrorMessage(type), new RegExp(secret));
        return true;
      },
    );
  }
});

test('지적 필드와 제목의 길이 경계를 교정 메시지에 알린다', async () => {
  const { validateReview, validateDevelopment } = await import('../src/model/models.mjs');
  const finding = {
    path: 'a',
    level: 'suggestion',
    line: 1,
    defect: 'a',
    impact: 'a',
    evidence: 'a'.repeat(350),
    fix: 'a',
  };
  const r = { status: 'pass', summary: '승인', verdict: 'approve', findings: [finding] };
  validateReview(r);
  finding.evidence += 'a';
  assert.throws(() => validateReview(r), { type: 'finding_limit', message: /350자/ });
  assert.throws(
    () => validateDevelopment({ ...done([edit]), title: '✨ 개발: ' + '가'.repeat(100) }, 2),
    { type: 'invalid_title', message: /100자/ },
  );
});

const badEdit = { path: 'private-edit.ts', before: secret, after: 17 };
const invalid = done([edit, badEdit]);
const rejected = { rule: 'field_type', submitted: 2, excluded: 2, ineffective: 0, carried: 0 };
const empty = { rule: 'empty_edits', submitted: 0, excluded: 0, ineffective: 0, carried: 0 };
const unknown = { submitted: null, excluded: null, ineffective: null, carried: 0 };

for (const agent of ['codex', 'claude'])
  test(agent + ' 편집 진단은 응답 전체 거절, 빈 배열, 효과 없음과 미확인을 구분한다', async () => {
    for (const [replies, expected] of [
      [
        [invalid, done([])],
        [rejected, empty],
      ],
      [
        [done([]), done([])],
        [empty, empty],
      ],
      [
        [broken, done([])],
        [{ ...unknown, rule: 'invalid_json' }, empty],
      ],
      [
        [partial([noop]), done([noop]), done([])],
        [
          { rule: 'no_effective_change', submitted: 1, excluded: 0, ineffective: 2, carried: 1 },
          { rule: 'no_effective_change', submitted: 0, excluded: 0, ineffective: 1, carried: 1 },
        ],
      ],
      [[done([]), partial([edit]), invalid], [{ ...rejected, carried: 1 }]],
    ]) {
      const run = develop(agent, replies);
      await assert.rejects(run.go(), (error) => {
        assert.equal(error.code, 'invalid_result');
        assert.equal(error.resultError, expected.at(-1).rule);
        assert.deepEqual(error.editDiagnostics, expected);
        return true;
      });
      assert.equal(run.bodies.length, replies.length);
    }
  });

test('교정 이전 제출량과 제외 규칙만 로그·실행 요약·서명 상태에 남긴다', async (t) => {
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const f = fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  const responses = [invalid, done([])];
  f.local.respond = () => responses.shift();
  await f.run();
  const { c, comment } = await halted(f, 'invalid_result');
  const trace = new EngineTrace(c.execution.runId, c.execution.attempt);
  trace.observe(c);
  const line = log.mock.calls.map((v) => v.arguments[0]).find((v) => /automation_halt/.test(v));
  assert.equal(c.resultError, 'empty_edits');
  assert.equal(c.usage.requests, 2);
  assert.equal(c.usage.repairs ?? 0, 0);
  assert.deepEqual(c.editDiagnostics, [rejected, empty]);
  assert.deepEqual(JSON.parse(line).editDiagnostics, c.editDiagnostics);
  for (const text of [comment, trace.summary()])
    assert.match(text, /field_type.*제출 2.*제외 2.*교정 후.*empty_edits.*제출 0/s);
  assert.doesNotMatch(
    line + JSON.stringify(c) + comment + trace.summary(),
    /private-edit|PRIVATE_PROVIDER_TEXT|src\/sum|a \+ b;/,
  );
});

test('교정 응답이 출력 한도에서 잘리면 편집 수를 추정하지 않는다', async (t) => {
  const f = fixture(t);
  t.mock.method(console, 'error', () => {});
  let calls = 0;
  const request = f.hooks.request;
  f.local.respond = () => done([]);
  f.hooks.request = async (...args) => {
    const r = await request(...args);
    if (++calls === 1) return r;
    return Response.json({
      ...(await r.json()),
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: raw(invalid) }] }],
    });
  };
  await f.run();
  const { c, comment } = await halted(f, 'output_limit');
  assert.equal(c.usage.requests, 2);
  assert.equal(c.resultError, 'empty_edits');
  assert.deepEqual(c.editDiagnostics, [empty, { ...unknown, rule: 'output_limit' }]);
  assert.match(comment, /교정 후.*output_limit.*미확인/);
});

test('편집 진단에는 허용된 규칙과 검증한 수만 남긴다', async () => {
  const { editDiagnostics } = await import('../src/model/result-error.ts');
  assert.deepEqual(editDiagnostics([{ ...rejected, path: secret, excluded: secret }]), [rejected]);
  for (const item of [{ rule: secret }, { carried: -1 }, { submitted: secret }])
    assert.equal(editDiagnostics([{ ...rejected, ...item }]), undefined);
  assert.equal(editDiagnostics([empty, empty, empty]), undefined);
});

for (const agent of ['codex', 'claude']) {
  const meta = { title: '✨ 계산: 기능 추가', summary: '결과 요약' };
  const five = Array.from({ length: 5 }, (_, i) => ({ ...edit, path: 'src/' + i + '.mjs' }));
  const bad = { ...done(five), title: '@bad' };
  test(agent + ' 제목만 교정하고 제출된 다섯 편집과 중간 제출을 보존한다', async () => {
    for (const replies of [
      [bad, meta],
      [partial(five.slice(0, 2)), { ...done(five.slice(2)), summary: ' ' }, meta],
    ]) {
      const run = develop(agent, replies, { edits: 5 });
      assert.deepEqual((await run.go()).edits, five);
      const body = run.bodies.at(-1);
      assert.deepEqual((body.text?.format ?? body.output_config.format).schema.required, [
        'title',
        'summary',
      ]);
      assert.equal(body.tool_choice.type ?? body.tool_choice, 'none');
    }
  });
  test(agent + ' 명확한 제목 기호만 정규화하고 실제 편집 미제출은 별도 교정한다', async () => {
    const run = develop(agent, [{ ...done([edit]), title: ':sparkles: 계산：기능 추가' }]);
    assert.equal((await run.go()).title, meta.title);
    assert.equal(run.bodies.length, 1);
    const empty = develop(agent, [{ ...bad, edits: [] }, done([edit])]);
    assert.deepEqual((await empty.go()).edits, [edit]);
    assert.match(feedback(agent, empty.bodies[1]), /적용할 편집/);
  });
  test(agent + ' 메타데이터 교정에 편집·상태를 섞거나 다시 실패하면 제출하지 않는다', async () => {
    for (const patch of [
      { edits: [noop] },
      { status: 'needs_human' },
      { summary: '' },
      { title: '✨ 수정: @금지' },
      { title: 'bad' },
    ]) {
      const run = develop(agent, [bad, { ...meta, ...patch }], { edits: 5 });
      await assert.rejects(
        run.go(),
        (e) => e.code === 'invalid_result' && !JSON.stringify(e.editDiagnostics).includes(secret),
      );
      assert.equal(run.bodies.length, 2);
    }
    await assert.rejects(develop(agent, [bad], { edits: 5, turns: 1 }).go(), {
      code: 'invalid_result',
      resultError: 'invalid_title',
    });
  });
}
