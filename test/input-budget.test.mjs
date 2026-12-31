import test from 'node:test';
import assert from 'node:assert/strict';
import { createModels } from '../src/model/models.mjs';
import { inputMeter, inputReserve } from '../src/model/input-budget.mjs';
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

function scenario(agent, mode, inputBytes, replies, lookup = inspect, revision = false) {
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
    go: () =>
      m.run({ agent, mode, instructions: '규칙', context: privateText, inspect: lookup, revision }),
  };
}
const hold = { status: 'needs_human', summary: privateText, reasonDetailCode: 'none' };
const outputHint = / \(출력 상한 [^)]+\)/g;
for (const agent of ['codex', 'claude']) {
  test(
    agent + ' 개발 첫 요청과 도구 결과 다음 요청에 출력 상한과 분할 안내를 전달한다',
    async () => {
      const run = scenario(agent, 'development', 100000, [
        [['read_diff', { line: 1, count: 1 }]],
        { ...hold, title: '', edits: [] },
      ]);
      assert.equal((await run.go()).status, 'needs_human');
      assert.equal(run.bodies.length, 2);
      for (const [index, serialized] of run.bodies.entries()) {
        const body = JSON.parse(serialized);
        const guidance =
          agent === 'codex'
            ? body.input.at(-1).content
            : index === 0
              ? body.messages.at(-1).content
              : body.messages.at(-1).content.at(-1).text;
        assert.equal(agent === 'codex' ? body.max_output_tokens : body.max_tokens, 1000);
        assert.match(guidance, /출력 상한 1000토큰/);
        assert.ok(guidance.includes(`이번 요청 포함 개발 ${8 - index}회`));
        assert.match(guidance, /in_progress로 먼저 제출/);
      }
      assert.equal(run.logs[1].inputBudget.tools.read_diff.calls, 1);
    },
  );
}
for (const [agent, mode, extra] of [
  ['claude', 'review', { verdict: 'hold', findings: [] }],
  ['codex', 'development', { title: '', edits: [] }],
]) {
  test(agent + ' 재리뷰 요청에만 엄격한 수정분 조회 스키마를 한 번 포함한다', async () => {
    const end = { ...hold, verdict: 'hold', findings: [] };
    const first = scenario(agent, 'review', 100000, [end]);
    const revision = scenario(agent, 'review', 100000, [end], inspect, true);
    await first.go();
    await revision.go();
    const { tools } = JSON.parse(revision.bodies[0]);
    const added = tools.filter((t) => t.name === 'read_revision_diff');
    assert.equal(added.length, 1);
    assert.deepEqual(
      tools.filter((t) => t.name !== 'read_revision_diff'),
      JSON.parse(first.bodies[0]).tools,
    );
    const [tool] = added;
    assert.equal(tool.strict, true);
    if (agent === 'codex') assert.equal(tool.type, 'function');
    assert.deepEqual(agent === 'codex' ? tool.parameters : tool.input_schema, {
      type: 'object',
      properties: {
        line: { type: 'integer' },
        count: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
      },
      required: ['line', 'count'],
      additionalProperties: false,
    });
  });
  test(agent + ' 재리뷰 수정분은 전체 변경과 별도로 중복량과 예산을 계산한다', async () => {
    const lookup = explorer('examples/manual', policy, '가\n나\n라', {
      head: 'head',
      revisionDiff: '가\n나\n다',
    });
    assert.throws(() => lookup('read_revision_diff', { line: 1, count: 151 }), RangeError);
    assert.equal(inspect('read_revision_diff', { line: 1 }), '조회할 수 없습니다.');
    const reads = [
      ['read_diff', { line: 1, count: 2 }],
      ['read_revision_diff', { line: 1, count: 2 }],
      ['read_revision_diff', { line: 2, count: 2 }],
    ];
    const end = { ...hold, verdict: 'hold', findings: [] };
    const run = scenario(agent, 'review', 100000, [reads, end], lookup, true);
    await run.go();
    const b = run.logs[1].inputBudget;
    assert.equal(b.size, Buffer.byteLength(run.bodies[1]));
    assert.equal(b.tools.read_revision_diff.calls, 2);
    assert.equal(b.tools.read_revision_diff.overlapBytes, Buffer.byteLength('2 나'));
    assert.equal(b.tools.read_revision_diff.repeatCalls, 0);
    const first = scenario(agent, 'review', 100000, [reads, end], lookup);
    await first.go();
    assert.equal(first.logs[1].inputBudget.tools.read_revision_diff, undefined);
    assert.match(first.bodies[1], /알 수 없는 도구/);
  });
  test(agent + ' 입력 경계와 형식 교정', async () => {
    const end = { ...hold, ...extra };
    const near = scenario(agent, mode, 12000, [{ ...end, summary: '' }, end]);
    assert.equal((await near.go()).status, 'needs_human');
    const size = Buffer.byteLength(near.bodies[0]);
    assert.ok(near.logs.every((r) => !r.requireResult));
    assert.match(near.bodies[0], /안내 추가 전 입력 여유/);
    const note = near.bodies[0].match(/ \(안내 추가 전 입력 여유 [0-9]+B\)/)[0];
    assert.ok(note.includes(String(12000 - size + Buffer.byteLength(note))));
    const bare = Buffer.byteLength(near.bodies[0].replace(note, '').replace(outputHint, ''));
    const omitted = scenario(agent, mode, bare + 1, [end]);
    await omitted.go();
    assert.equal(omitted.logs[0].inputBudget.remaining, 1);
    assert.doesNotMatch(omitted.bodies[0], /입력 여유|출력 상한/);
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

const big = () => explorer('examples/manual', policy, 'a'.repeat(18000) + '\n' + 'b'.repeat(24000));
const readA = [['read_diff', { line: 1, count: 1 }]];
const readB = [['read_diff', { line: -1, count: 1 }]];
const finish = {
  status: 'needs_human',
  title: '',
  summary: '확인 필요',
  reasonDetailCode: 'none',
  edits: [],
};
const omitted = /이전 조회 결과 생략/g;
// Every tool call keeps exactly one result, and every result still points at a call.
function paired(agent, body) {
  const v = JSON.parse(body);
  const [calls, results] =
    agent === 'codex'
      ? [
          v.input.filter((i) => i.type === 'function_call').length,
          v.input.filter((i) => i.type === 'function_call_output').length,
        ]
      : [
          v.messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .filter((b) => b.type === 'tool_use').length,
          v.messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .filter((b) => b.type === 'tool_result').length,
        ];
  return calls === results && calls;
}
for (const reads of [[readB], [readA, readB]]) {
  test(`Claude 선택 안내는 조회 ${reads.length}건의 예비 공간을 침범하기 전에 제거한다`, async () => {
    const replies = () => [...reads, finish];
    const roomy = scenario('claude', 'development', 400000, replies(), big());
    await roomy.go();
    const bare = roomy.bodies
      .at(-1)
      .replace(outputHint, '')
      .replaceAll(/ \(안내 추가 전 입력 여유 [0-9]+B\)/g, '');
    const size = Buffer.byteLength(bare);
    let limit = size + 8096;
    while (limit !== size + inputReserve({ inputBytes: limit, outputTokens: 1000 }))
      limit = size + inputReserve({ inputBytes: limit, outputTokens: 1000 });

    const run = scenario('claude', 'development', limit, replies(), big());
    assert.equal((await run.go()).status, 'needs_human');
    assert.match(run.bodies[0], /출력 상한 1000토큰/);
    const last = run.bodies.at(-1);
    assert.doesNotMatch(last, /출력 상한|이전 조회 결과 생략|입력 여유가 최종 제출/);
    assert.equal(JSON.parse(last).tool_choice, undefined);
    assert.equal(paired('claude', last), reads.length);
    assert.ok(last.includes('b'.repeat(23000)));
    if (reads.length === 2) assert.ok(last.includes('a'.repeat(18000)));
    assert.equal(run.logs.at(-1).inputBudget.compactedResults, 0);
  });
}

for (const agent of ['codex', 'claude']) {
  test(agent + ' 누적 이력이 큰 교정 요청은 오래된 조회 결과를 줄여 전송한다', async () => {
    const replies = () => [readB, readA, readA, { ...finish, summary: '' }, finish];
    const roomy = scenario(agent, 'development', 400000, replies(), big());
    await roomy.go();
    assert.ok(roomy.bodies.every((body) => !omitted.test(body)));
    assert.equal(roomy.logs.at(-1).inputBudget.compactedResults, 0);
    const correction = Buffer.byteLength(roomy.bodies[4]);
    assert.ok(correction > 60000);

    const run = scenario(agent, 'development', 70000, replies(), big());
    assert.equal((await run.go()).status, 'needs_human');
    assert.equal(run.bodies.length, 5);
    assert.ok(run.bodies.every((body) => Buffer.byteLength(body) <= 70000));
    // Without the reduction the fourth request alone would not have left room for a correction.
    assert.ok(Buffer.byteLength(roomy.bodies[3]) > 70000 - 8096);
    // The repeated lookup goes before the older, unique one.
    assert.equal(run.bodies[3].match(omitted).length, 1);
    assert.ok(run.bodies[3].includes('b'.repeat(23000)));
    assert.equal(run.bodies[3].split('a'.repeat(18000)).length, 2);
    assert.match(run.bodies[4], /출력 형식만 수정하세요/);
    assert.ok(run.bodies[4].includes('a'.repeat(18000)));
    for (const [i, body] of run.bodies.entries()) assert.equal(paired(agent, body), Math.min(i, 3));
    const last = run.logs.at(-1).inputBudget;
    assert.equal(last.compactedResults, 1);
    assert.ok(last.compactedBytes > 17000 && last.compactedBytes < 18004);
    assert.ok(run.logs.every((row) => row.event === 'model_usage_attempt'));
    assert.doesNotMatch(JSON.stringify(run.logs), /aaaa|bbbb/);
  });

  test(
    agent + ' 줄일 조회 결과가 없으면 탐색을 멈추고 최종 제출과 교정 공간을 남긴다',
    async () => {
      const run = scenario(
        agent,
        'development',
        30000,
        [readB, { ...finish, summary: '' }, finish],
        big(),
      );
      assert.equal((await run.go()).status, 'needs_human');
      assert.equal(run.bodies.length, 3);
      const second = JSON.parse(run.bodies[1]);
      assert.deepEqual(second.tool_choice, agent === 'codex' ? 'none' : { type: 'none' });
      assert.match(run.bodies[1], /입력 여유가 최종 제출과 형식 교정에 필요한 공간보다 적습니다/);
      assert.ok(run.bodies[1].includes('b'.repeat(23000)));
      assert.doesNotMatch(run.bodies[1], omitted);
      // The first request, before any lookup, is never restricted by the reserve.
      assert.equal(JSON.parse(run.bodies[0]).tool_choice, undefined);
    },
  );
}

test('필수 자료만으로 상한을 넘으면 추가 호출 없이 초과량과 다음 조치를 알린다', async () => {
  const lookup = explorer('examples/manual', policy, '한'.repeat(25000));
  const calls = [
    ['read_diff', { line: 1 }],
    ['read_diff', { line: 1, count: 150 }],
  ];
  const run = scenario('claude', 'development', 100000, [calls, finish], lookup);
  const error = await run.go().catch((e) => e);
  assert.equal(error.code, 'input_limit');
  assert.equal(run.bodies.length, 1);
  assert.equal(error.limit, 100000);
  assert.ok(error.size > 100000);
  assert.ok(
    error.message.includes(
      `입력 ${error.size}바이트가 상한 100000바이트를 ${error.size - 100000}바이트 초과해 전송하지 않았습니다(출력 잘림이 아닙니다).`,
    ),
  );
  assert.match(
    error.message,
    /이슈를 독립적으로 검증 가능한 단위로 나누어 새로 승인하거나 프로젝트 지침 크기를 줄인 뒤 재개하세요\. 승인된 이슈의 제목과 본문은 고치지 마세요\. 줄일 수 있는 이전 조회 결과가 없습니다\.$/,
  );
  assert.doesNotMatch(error.message, /한한/);
  assert.equal(run.logs.at(-1).event, 'model_input_blocked');
});

test('독립 리뷰는 조회 결과를 줄이거나 판정 시점을 앞당기지 않는다', async () => {
  const end = {
    status: 'needs_human',
    verdict: 'hold',
    summary: '확인 필요',
    reasonDetailCode: 'none',
    findings: [],
  };
  const run = scenario('codex', 'review', 50000, [readB, readA, readA, end], big());
  await assert.rejects(run.go(), { code: 'input_limit' });
  assert.equal(run.bodies.length, 3);
  assert.ok(
    run.bodies.every((body) => !omitted.test(body) && JSON.parse(body).tool_choice === undefined),
  );
});

test('열 번 조회한 뒤의 형식 교정 요청도 상한 안에서 전송한다', async () => {
  // Shaped like the reported run: ten lookups of about 34 KB under a 350,000-byte limit.
  const line = '한'.repeat(11500);
  const lookup = explorer('examples/manual', policy, Array(10).fill(line).join('\n'));
  const reads = Array.from({ length: 10 }, (_, i) => [['read_diff', { line: i + 1, count: 1 }]]);
  const replies = () => [...reads, { ...finish, summary: '' }, finish];
  const make = (inputBytes) => {
    const logs = [],
      bodies = [];
    const m = createModels({
      keys: { claude: 'fake' },
      modelNames: { claude: 'fixture' },
      limits: { ...policy.limits, turns: 14, inputBytes, outputTokens: 24000 },
      log: () => {},
      usageTracker: createModelUsageTracker({ log: (s) => logs.push(JSON.parse(s)) }),
      request: async (_, { body }) => {
        bodies.push(body);
        const value = queue.shift();
        const calls = Array.isArray(value);
        return Response.json({
          stop_reason: calls ? 'tool_use' : 'end_turn',
          content: calls
            ? value.map(([name, input], i) => ({ type: 'tool_use', name, input, id: String(i) }))
            : [{ type: 'text', text: JSON.stringify(value) }],
        });
      },
    });
    const queue = replies();
    return {
      logs,
      bodies,
      go: () =>
        m.run({
          agent: 'claude',
          mode: 'development',
          instructions: '규칙',
          context: 'x'.repeat(20000),
          inspect: lookup,
        }),
    };
  };
  const before = make(2000000);
  await before.go();
  assert.ok(Buffer.byteLength(before.bodies[11]) > 350000);
  const run = make(350000);
  assert.equal((await run.go()).status, 'needs_human');
  assert.equal(run.bodies.length, 12);
  assert.ok(run.bodies.every((body) => Buffer.byteLength(body) <= 350000));
  assert.match(run.bodies[11], /출력 형식만 수정하세요/);
  assert.ok(run.bodies[11].includes('10 ' + line));
  assert.ok(run.bodies[11].includes('x'.repeat(20000)));
  assert.equal(paired('claude', run.bodies[11]), 10);
  assert.ok(run.logs.every((row) => row.event === 'model_usage_attempt'));
  assert.ok(run.logs.at(-1).inputBudget.compactedResults >= 3);
});

for (const agent of ['codex', 'claude']) {
  test(agent + ' 최종 제출 안내는 그 전에 전송할 수 있던 요청을 막지 않는다', async () => {
    const roomy = scenario(agent, 'development', 400000, [readB, finish], big());
    await roomy.go();
    // Size the request without the optional output notes, including those in Claude's history.
    const limit = Buffer.byteLength(roomy.bodies[1].replace(outputHint, ''));
    assert.equal(JSON.parse(roomy.bodies[1]).tool_choice, undefined);
    const run = scenario(agent, 'development', limit, [readB, finish], big());
    assert.equal((await run.go()).status, 'needs_human');
    assert.equal(run.bodies.length, 2);
    assert.ok(Buffer.byteLength(run.bodies[1]) <= limit);
    assert.deepEqual(
      JSON.parse(run.bodies[1]).tool_choice,
      agent === 'codex' ? 'none' : { type: 'none' },
    );
    assert.match(run.bodies[1], /지금 최종 구조화 결과를 반환하세요\./);
    assert.doesNotMatch(run.bodies[1], /입력 여유가 최종 제출과 형식 교정에/);
    assert.ok(run.bodies[1].includes('b'.repeat(23000)));
    assert.ok(run.logs.every((row) => row.event === 'model_usage_attempt'));
    // Below the minimum, even omitting optional guidance cannot save the request.
    const smallest = Buffer.byteLength(
      run.bodies[1].replace(outputHint, '').replaceAll(/ \(안내 추가 전 입력 여유 [0-9]+B\)/g, ''),
    );
    const tight = scenario(agent, 'development', smallest - 1, [readB, finish], big());
    await assert.rejects(tight.go(), { code: 'input_limit' });
    assert.equal(tight.bodies.length, 1);
  });
}

// Drives the meter directly. Each call reports only what that call added to the counters.
function metered() {
  const meter = inputMeter('', 1);
  const size = Buffer.byteLength;
  const read = () => structuredClone(meter.snapshot(false)(0, 0).tools);
  return {
    read,
    call(name, args, result) {
      const before = read()[name];
      meter.tool(name, args, result, result, true);
      const after = read()[name];
      const added = (key) => after[key] - (before?.[key] ?? 0);
      const [repeatCalls, repeatBytes, overlapCalls, overlapBytes] = [
        'repeatCalls',
        'repeatBytes',
        'overlapCalls',
        'overlapBytes',
      ].map(added);
      assert.equal(added('bytes'), size(result));
      assert.ok(repeatBytes + overlapBytes <= size(result), '중복량이 반환량을 넘지 않는다');
      assert.ok(repeatCalls + overlapCalls <= 1, '한 호출은 한 종류로만 센다');
      return [repeatCalls, repeatBytes, overlapCalls, overlapBytes];
    },
  };
}
const none = [0, 0, 0, 0];
const file = (line, count) => ({ path: 'a.txt', line, count });
const size = Buffer.byteLength;

test('중복 집계: 동일 범위, 부분 겹침, 서로 다른 범위를 UTF-8 바이트로 구분한다', () => {
  const source = '가나\nabc\n12 숫자로 시작\n\n끝😀';
  const lookup = explorer('examples/manual', policy, source);
  const { call, read } = metered();
  const at = (line, count) =>
    call('read_diff', { line, count }, lookup('read_diff', { line, count }));
  assert.deepEqual(at(1, 2), none);
  assert.deepEqual(at(3, 1), none);
  // Only line 2 and 3 were returned before. The newline between rows is not counted.
  assert.deepEqual(at(2, 3), [0, 0, 1, size('2 abc') + size('3 12 숫자로 시작')]);
  // Same request again, after a partial overlap: the whole result, newlines included.
  assert.deepEqual(at(2, 3), [1, size('2 abc\n3 12 숫자로 시작\n4 '), 0, 0]);
  assert.deepEqual(at(5, 1), none);
  // The same rows through other arguments are an overlap, counted once per row.
  assert.deepEqual(at(-1, 1), [0, 0, 1, size('5 끝😀')]);
  assert.deepEqual(at(1, null), [0, 0, 1, size(lookup('read_diff', { line: 1 })) - 4]);
  assert.deepEqual(at(1, 150), [1, size(lookup('read_diff', { line: 1 })), 0, 0]);
  assert.deepEqual(at(99, 1), none);
  assert.deepEqual(at(99, 1), [1, 0, 0, 0]);
  assert.equal(read().read_diff.repeatCalls, 3);
});

test('중복 집계: 내용이 바뀐 줄은 길이가 같아도 세지 않는다', () => {
  const { call } = metered();
  assert.deepEqual(call('read_file', file(1, 2), '1 가나\n2 abc'), none);
  // Other arguments, same length, different text.
  assert.deepEqual(call('read_file', file(1, 1), '1 다라'), none);
  // Same arguments, one of two rows changed: still a repeated call, one duplicate row.
  assert.deepEqual(call('read_file', file(1, 2), '1 마바\n2 abc'), [1, 5, 0, 0]);
  assert.deepEqual(call('read_file', file(1, 2), '1 xx\n2 yy'), [1, 0, 0, 0]);
  // Rows of a changed repeat are remembered, and an earlier version still counts.
  assert.deepEqual(call('read_file', file(2, 1), '2 yy'), [0, 0, 1, 4]);
  assert.deepEqual(call('read_file', file(-1, 1), '2 abc'), [0, 0, 1, 5]);
  assert.deepEqual(call('read_file', file(1, 2), '1 가나\n2 abc'), [
    1,
    size('1 가나\n2 abc'),
    0,
    0,
  ]);
  // Another file or tool never shares rows.
  assert.deepEqual(call('read_file', { ...file(1, 2), path: 'b.txt' }, '1 가나'), none);
  assert.deepEqual(call('read_diff', { line: 1, count: 2 }, '1 가나'), none);
});

test('중복 집계: 한 결과 안에서 되풀이된 줄은 이전 반환과의 중복이 아니다', () => {
  const { call } = metered();
  assert.deepEqual(call('read_file', file(1, 2), '1 가\n1 가'), none);
  assert.deepEqual(call('read_file', file(1, 1), '1 가'), [0, 0, 1, 5]);
});

test('중복 집계: 검색과 목록은 같은 요청의 같은 결과만 센다', () => {
  for (const name of ['search_text', 'list_files']) {
    const { call } = metered();
    assert.deepEqual(call(name, { query: '가', offset: 0 }, 'a:1 가'), none);
    assert.deepEqual(call(name, { query: '가', offset: 0 }, 'a:1 가'), [1, size('a:1 가'), 0, 0]);
    assert.deepEqual(call(name, { query: '가', offset: 80 }, 'a:1 가'), none);
    assert.deepEqual(call(name, { query: '가', offset: 0 }, 'b:1 나'), [1, 0, 0, 0]);
  }
});

test('중복 집계: 글자 수 상한에서 잘린 마지막 줄은 실제 반환한 접두부만 센다', () => {
  for (const [char, prefix] of [
    ['한', ''],
    ['😀', ''],
    // An odd offset makes the cap split a surrogate pair.
    ['😀', 'a'],
  ]) {
    const first = 'x'.repeat(17999);
    const long = prefix + char.repeat(25000);
    const lookup = explorer('examples/manual', policy, first + '\n' + long);
    const get = (line, count) => lookup('read_diff', { line, count });
    const both = get(1, 2),
      alone = get(2, 1);
    assert.equal(both.length, 24000);
    assert.equal(alone.length, 24000);
    const cut = both.split('\n')[1];
    // Whole characters shared by the two UTF-8 results.
    const [a, b] = [Buffer.from(cut), Buffer.from(alone)];
    let shared = 0;
    while (shared < a.length && a[shared] === b[shared]) shared++;
    for (const order of [
      [both, alone],
      [alone, both],
    ]) {
      const { call } = metered();
      assert.deepEqual(call('read_diff', { line: 1 }, order[0]), none);
      assert.deepEqual(call('read_diff', { line: 2 }, order[1]), [0, 0, 1, shared]);
    }
  }
  // Cut inside the line number: there is no complete row to compare.
  const { call } = metered();
  assert.deepEqual(call('read_file', file(9, 2), '9 a\n1'), none);
  assert.deepEqual(call('read_file', file(1, 1), '1 b'), none);
});

test('중복 집계: 합성 조회 이력에서 줄 단위로 다시 센 값과 일치한다', () => {
  let seed = 127;
  const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ['가', '나다', 'ab', '12 ', '😀', ''];
  const lines = Array.from({ length: 12 }, () => words[pick(6)] + '|' + pick(3) + '|');
  const { call, read } = metered();
  const rows = new Set(),
    results = new Map();
  let total = 0,
    expected = 0;
  for (let i = 0; i < 400; i++) {
    if (pick(5) === 0) lines[pick(12)] = words[pick(6)] + '|' + pick(3) + '|';
    const args = { path: 'a', line: pick(12) + 1, count: pick(6) + 1 };
    const result = explorer('examples/manual', policy, lines.join('\n'))('read_diff', args);
    const key = args.line + ':' + args.count;
    const same = results.get(key)?.has(result);
    const known = result.split('\n').filter((row) => rows.has(row));
    const bytes = same ? size(result) : known.reduce((sum, row) => sum + size(row), 0);
    assert.deepEqual(
      call('read_file', args, result),
      results.has(key) ? [1, bytes, 0, 0] : [0, 0, +(bytes > 0), bytes],
    );
    results.set(key, (results.get(key) ?? new Set()).add(result));
    for (const row of result.split('\n')) rows.add(row);
    total += size(result);
    expected += bytes;
  }
  const stats = read().read_file;
  assert.equal(stats.bytes, total);
  assert.equal(stats.repeatBytes + stats.overlapBytes, expected);
  assert.ok(expected < total);
});

test('중복 집계: 생략된 이전 결과를 다시 조회해도 실행 누적 기준의 반복으로 센다', async () => {
  const run = scenario('codex', 'development', 70000, [readA, readB, readB, readA, finish], big());
  await run.go();
  const last = run.logs.at(-1).inputBudget;
  assert.ok(last.compactedResults > 0);
  const { calls, bytes, repeatCalls, repeatBytes, overlapBytes } = last.tools.read_diff;
  assert.deepEqual([calls, repeatCalls, overlapBytes], [4, 2, 0]);
  assert.equal(repeatBytes, 24000 + 18002);
  assert.equal(bytes, repeatBytes * 2);
  // Counters keep their names and types, and no returned text leaves the run.
  assert.deepEqual(Object.keys(last.tools.read_diff), [
    'calls',
    'bytes',
    'jsonBytes',
    'repeatCalls',
    'repeatBytes',
    'overlapCalls',
    'overlapBytes',
  ]);
  assert.ok(Object.values(last.tools.read_diff).every(Number.isSafeInteger));
  assert.doesNotMatch(JSON.stringify(run.logs), /aaaa|bbbb/);
});
