import test from 'node:test';
import assert from 'node:assert/strict';
import { createModels } from '../src/model/models.mjs';
import { createModelUsageTracker } from '../src/model/model-usage.mjs';
import { explorer } from '../src/workspace.ts';
import { parsePolicy } from '../src/policy.ts';
import { readConfig } from './fixtures.mjs';

const privateText = '비공개"\\\n자료';
const policy = parsePolicy(readConfig('manual'));
const inspect = explorer('examples/manual', policy, '가\n나\n다\n라');
test('파일과 diff의 선택 범위, 기본값, 끝과 잘림', () => {
  for (const name of ['read_file', 'read_diff']) {
    const read = (line, count) => inspect(name, { path: 'src/sum.mjs', line, count });
    assert.equal(read(1), read(1, null));
    assert.equal(read(1, 1), read(1).split('\n')[0]);
    assert.equal(read(-1, 2), read(1).split('\n').at(-1));
    assert.equal(read(999, 1), '');
    for (const n of [0, -1, 151, 1.2, '3']) assert.throws(() => read(1, n));
  }
  assert.equal(inspect('read_diff', { line: 3, count: 2 }), '3 다\n4 라');
  const long = explorer('examples/manual', policy, 'x'.repeat(25000));
  assert.equal(long('read_diff', { line: 1, count: 1 }).length, 24000);
  const many = explorer('examples/manual', policy, 'x\n'.repeat(200));
  assert.equal(many('read_diff', { line: 1 }).split('\n').length, 150);
});

function scenario(agent, mode, inputBytes, replies, lookup = inspect) {
  const logs = [],
    bodies = [];
  const tracker = createModelUsageTracker({ log: (s) => logs.push(JSON.parse(s)) });
  const m = createModels({
    keys: { [agent]: 'fake' },
    modelNames: { [agent]: 'fixture' },
    limits: { ...policy.limits, turns: 8, reviewTurns: 8, inputBytes, outputTokens: 1000 },
    log: () => {},
    usageTracker: tracker,
    request: async (_, { body }) => {
      bodies.push(body);
      const value = replies.shift();
      if (value instanceof Response) return value;
      const calls = Array.isArray(value);
      const text = JSON.stringify(value);
      return Response.json(
        agent === 'codex'
          ? {
              status: 'completed',
              output: calls
                ? value.map(([name, args], i) => ({
                    type: 'function_call',
                    call_id: String(i),
                    name,
                    arguments: JSON.stringify(args),
                  }))
                : [{ type: 'message', content: [{ type: 'output_text', text }] }],
            }
          : {
              stop_reason: calls ? 'tool_use' : 'end_turn',
              content: calls
                ? value.map(([name, input], i) => ({
                    type: 'tool_use',
                    name,
                    input,
                    id: String(i),
                  }))
                : [{ type: 'text', text }],
            },
      );
    },
  });
  return {
    logs,
    bodies,
    tracker,
    go: () => m.run({ agent, mode, instructions: '규칙', context: privateText, inspect: lookup }),
  };
}
const hold = { status: 'needs_human', summary: privateText, reasonDetailCode: 'none' };
for (const [agent, mode, extra] of [
  ['claude', 'review', { verdict: 'hold', findings: [] }],
  ['codex', 'development', { title: '', edits: [] }],
]) {
  test(agent + ' 입력 경계와 형식 교정', async () => {
    const end = { ...hold, ...extra };
    const near = scenario(agent, mode, 12000, [{ ...end, summary: '' }, end]);
    assert.equal((await near.go()).status, 'needs_human');
    const size = Buffer.byteLength(near.bodies[0]);
    assert.ok(near.logs.every((r) => !r.requireResult));
    assert.match(near.bodies[0], /안내 추가 전 입력 여유/);
    const note = near.bodies[0].match(/ \(안내 추가 전 입력 여유 [0-9]+B\)/)[0];
    const bare = size - Buffer.byteLength(note);
    assert.ok(note.includes(String(12000 - bare)));
    const omitted = scenario(agent, mode, bare + 1, [end]);
    await omitted.go();
    assert.equal(omitted.logs[0].inputBudget.remaining, 1);
    assert.doesNotMatch(omitted.bodies[0], /입력 여유/);
    assert.equal(omitted.logs[0].requireResult, false);
    const failedCorrection = scenario(agent, mode, bare + 120, [{ ...end, summary: '' }]);
    await assert.rejects(failedCorrection.go(), { code: 'input_limit' });
    assert.equal(failedCorrection.bodies.length, 1);
    assert.equal(failedCorrection.logs[1].inputBudget.correction, true);
    assert.equal(near.logs[0].inputBudget.size, size);
    assert.equal(near.logs[1].inputBudget.correction, true);
    assert.ok(near.logs[1].inputBudget.correctionBytes > 0);
    const exact = scenario(agent, mode, bare, [end]);
    await exact.go();
    assert.equal(exact.logs[0].inputBudget.remaining, 0);
    const blocked = scenario(agent, mode, bare - 1, []);
    await assert.rejects(blocked.go(), { code: 'input_limit', size: bare, limit: bare - 1 });
    assert.equal(blocked.bodies.length, 0);
    assert.equal(blocked.logs[0].event, 'model_input_blocked');
    assert.match(blocked.tracker.summary(), /모델 호출 없음/);
  });
  test(agent + ' 복수 조회량과 중복, 부분 중복 구분', async () => {
    const diff = (line, count) => ['read_diff', { line, count }];
    const run = scenario(agent, mode, 100000, [
      [
        diff(1, 2),
        diff(1, 2),
        diff(2, 2),
        diff(4, 1),
        ['search_text', { query: privateText, offset: 0 }],
      ],
      { ...hold, ...extra },
    ]);
    await run.go();
    const [first, second] = run.logs;
    assert.equal(first.requireResult, false);
    const body = JSON.parse(run.bodies[0]);
    const tool = body.tools.find((t) => t.name === 'read_file');
    assert.ok((tool.parameters ?? tool.input_schema).properties.count);
    const b = second.inputBudget;
    assert.equal(b.size, Buffer.byteLength(run.bodies[1]));
    assert.equal(b.growth, b.size - first.inputBudget.size);
    assert.ok(b.responseBytes > 0);
    assert.equal(b.tools.read_diff.calls, 4);
    assert.equal(b.tools.read_diff.repeatCalls, 1);
    assert.equal(b.tools.read_diff.repeatBytes, Buffer.byteLength('1 가\n2 나'));
    assert.equal(b.tools.read_diff.overlapCalls, 1);
    assert.equal(b.tools.read_diff.overlapBytes, Buffer.byteLength('2 나'));
    assert.doesNotMatch(JSON.stringify(run.logs), /비공개|자료|가|규칙/);
  });
}

test('잘린 줄의 실제 중복량만 집계하고 증가량으로 탐색을 제한하지 않는다', async () => {
  const lookup = explorer('examples/manual', policy, 'a'.repeat(18000) + '\n' + 'b'.repeat(24000));
  const calls = [
    ['read_diff', { line: 1, count: 2 }],
    ['read_diff', { line: -1, count: 1 }],
  ];
  const run = scenario(
    'codex',
    'review',
    90000,
    [calls, { ...hold, verdict: 'hold', findings: [] }],
    lookup,
  );
  await run.go();
  const [a, b] = run.logs;
  assert.equal(a.requireResult, false);
  assert.equal(b.requireResult, false);
  assert.ok(b.inputBudget.remaining > 30000);
  assert.equal(b.inputBudget.tools.read_diff.overlapBytes, 24000 - 18003);
  assert.equal(JSON.parse(run.bodies[1]).tool_choice, undefined);
});

test('여러 조회로 상한을 넘긴 후속 요청은 사용량 집계에서 제외한다', async () => {
  const lookup = explorer('examples/manual', policy, '한'.repeat(25000));
  const calls = [
    ['read_diff', { line: 1 }],
    ['read_diff', { line: 1, count: 150 }],
  ];
  const run = scenario('claude', 'development', 100000, [calls], lookup);
  await assert.rejects(run.go(), { code: 'input_limit' });
  assert.equal(run.bodies.length, 1);
  assert.equal(run.logs[0].event, 'model_usage_attempt');
  assert.equal(run.logs[1].event, 'model_input_blocked');
  assert.equal(run.logs[1].inputBudget.tools.read_diff.repeatCalls, 1);
  assert.ok(run.logs[1].inputBudget.remaining < 0);
});

test('잘못된 count는 읽기 전에 거부하고 파일별 중복량을 분리한다', async () => {
  const calls = [0, 1, 2].map((count) => ['read_file', { path: 'private-path', line: 1, count }]);
  calls.push(['read_file', { path: 'other', line: 1, count: 1 }]);
  let reads = 0;
  const run = scenario(
    'claude',
    'development',
    100000,
    [calls, { ...hold, title: '', edits: [] }],
    (_name, args) => {
      reads++;
      return args.count === 2 ? '1 A\n2 B' : '1 A';
    },
  );
  await run.go();
  assert.equal(reads, 3);
  const stats = run.logs[1].inputBudget.tools.read_file;
  assert.equal(stats.calls, 4);
  assert.equal(stats.overlapCalls, 1);
  assert.equal(stats.overlapBytes, 3);
  assert.doesNotMatch(JSON.stringify(run.logs), /private-path|other/);
});

for (const agent of ['codex', 'claude']) {
  test(agent + ' 엄격한 범위 인자와 기존 호출, 재시도, 실행 분리', async () => {
    const end = { ...hold, verdict: 'hold', findings: [] };
    const file = { line: 1, path: 'src/sum.mjs' };
    const calls = [
      ['read_file', file],
      ['read_file', { ...file, count: null }],
      ['read_file', { ...file, count: 150 }],
      ['read_diff', { line: 1, count: 1 }],
      ['read_diff', { line: 999 }],
      ['read_diff', { line: 999 }],
      ['read_file', { path: '.github/hidden', line: 1, count: 1 }],
      ...[-1, 0, 151, '2', 1.1].map((count) => ['read_diff', { line: 2, count }]),
      ['read_diff', { line: 1, count: 1, extra: 1 }],
      ['list_files', { query: 'a', offset: 0, count: null }],
    ];
    let reads = 0;
    const run = scenario(
      agent,
      'review',
      100000,
      [
        calls,
        Response.json({}, { status: 503, headers: { 'retry-after': '0' } }),
        end,
        [calls[0]],
        end,
      ],
      (name, args) => {
        reads++;
        return inspect(name, args);
      },
    );
    await run.go();
    await run.go();
    assert.equal(reads, 8);
    const tools = JSON.parse(run.bodies[0]).tools;
    for (const t of tools) {
      const schema = t.parameters ?? t.input_schema;
      assert.equal(schema.required.includes('count'), ['read_file', 'read_diff'].includes(t.name));
      assert.deepEqual(schema.required, Object.keys(schema.properties));
    }
    const [, a, b, c, d] = run.logs;
    assert.equal(a.attempt, 1);
    assert.equal(b.attempt, 2);
    assert.equal(a.inputBudget.tools.read_file.repeatCalls, 2);
    assert.equal(a.inputBudget.tools.read_diff.repeatBytes, 0);
    assert.ok(a.inputBudget.newToolBytes > 0);
    assert.equal(b.inputBudget.newToolBytes, 0);
    assert.equal(b.inputBudget.historyToolBytes, a.inputBudget.newToolBytes);
    assert.equal(c.inputBudget.runSequence, 2);
    assert.equal(d.inputBudget.tools.read_file.repeatCalls, 0);
    assert.match(run.bodies[1], /조회할 수 없습니다/);
    assert.doesNotMatch(JSON.stringify(run.logs), /sum.mjs|hidden|비공개/);
  });
}

test('Claude 대화에 남은 안내만으로 초과하면 도구 결과를 보존하고 안내를 뺀다', async () => {
  const replies = () => [
    [['read_diff', { line: 1, count: 2 }]],
    { ...hold, verdict: 'hold', findings: [] },
  ];
  const baseline = scenario('claude', 'review', 100000, replies());
  await baseline.go();
  const original = baseline.bodies[1].replaceAll(/ \(안내 추가 전 입력 여유 [0-9]+B\)/g, '');
  const run = scenario('claude', 'review', Buffer.byteLength(original), replies());
  await run.go();
  assert.match(run.bodies[0], /입력 여유/);
  assert.equal(run.bodies[1], original);
  assert.equal(run.logs[1].inputBudget.remaining, 0);
});

test('리뷰 전용 파일도 후보의 허용 구간만 반환한다', () => {
  const config = { ...policy, reviewReadOnly: ['checks/private.ts'] };
  const args = { path: 'checks/private.ts', line: 2, count: 1 };
  const dir = 'examples/manual';
  assert.equal(explorer(dir, config, '')('read_file', args), '조회할 수 없습니다.');
  const review = explorer(dir, config, '', {
    head: 'candidate',
    work: {
      reviewText: (head, path) => {
        assert.equal(head, 'candidate');
        assert.equal(path, args.path);
        return 'a\nb\nc';
      },
    },
  });
  assert.equal(review('read_file', args), '2 b');
  assert.equal(review('read_file', { ...args, path: 'checks/other.ts' }), '조회할 수 없습니다.');
});
