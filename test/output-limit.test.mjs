import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './v2-pipeline.ts';
import { project } from './fixtures.mjs';

const first = {
  path: 'src/sum.mjs',
  before: 'a + b;',
  after: 'a + b;\nexport const subtract = (a, b) => a - b;',
};
// Its anchor exists only after the first edit has been applied.
const second = {
  path: 'src/sum.mjs',
  before: 'export const subtract = (a, b) => a - b;',
  after: 'export const subtract = (a, b) => a - b;\nexport const negate = (a) => -a;',
};
const partial = (edits) => ({ status: 'in_progress', title: '', summary: '작성 중', edits });
const done = (edits) => ({
  status: 'completed',
  title: '✨ 계산: 뺄셈 추가',
  summary: '뺄셈 지원',
  edits,
});
// Replace chosen model responses with one the provider cut at the output limit.
function truncateAt(hooks, local, calls) {
  const request = hooks.request;
  hooks.request = async (url, opts) => {
    const response = await request(url, opts);
    if (!calls.includes(local.modelCalls)) return response;
    return Response.json(
      url.includes('openai')
        ? {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [
              { type: 'message', content: [{ type: 'output_text', text: '{"status":"comp' }] },
            ],
          }
        : { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"status":"comp' }] },
    );
  };
}
function summaryFile(t, local) {
  const path = join(local.dir, '.git', 'limit-summary');
  const old = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path;
  t.after(() => {
    if (old === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = old;
  });
  return () => readFileSync(path, 'utf8');
}

for (const name of ['manual', 'automatic']) {
  test(name + ' · 중간 제출한 편집을 누적해 완료 시 한 번에 검증하고 게시한다', async (t) => {
    const { local, rt, hooks } = project(t, name);
    const bodies = [];
    local.respond = (dev, _result, body) => {
      if (!dev) return;
      bodies.push(body);
      if (bodies.length === 1) return partial([first]);
      if (bodies.length === 2) return partial([second]);
      return done([]);
    };
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.status, 'waiting_merge');
    assert.equal(local.modelCalls, 4);
    assert.equal(local.prCount, 1);
    assert.match(bodies[1], /in_progress로 제출한 편집 1개는 순서대로 누적됐습니다/);
    assert.match(bodies[2], /in_progress로 제출한 편집 2개는 순서대로 누적됐습니다/);
    const file = local.git('show', 'ai/issue-7:src/sum.mjs');
    assert.match(file, /subtract/);
    assert.match(file, /negate/);
    assert.ok(s.validated && s.reviewed === s.validated);
  });
}

test('출력이 잘리면 중간 제출도 적용하지 않고 한도 종류와 확인된 진행 범위를 알린다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const summary = summaryFile(t, local);
  const log = t.mock.method(console, 'error', () => {});
  let checks = 0;
  hooks.runner = () => (checks++, { ok: true, ms: 1 });
  local.respond = (dev) =>
    dev
      ? partial([
          first,
          { path: 'src/new.mjs', before: null, after: 'export const x = 1;' },
          { path: '../outside`@x', before: 'a', after: 'b' },
        ])
      : undefined;
  truncateAt(hooks, local, [2]);
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'output_limit');
  assert.equal(s.phase, 'development');
  assert.equal(local.modelCalls, 2);
  assert.match(
    s.reason,
    /출력 토큰 한도에 도달했습니다\. 출력 한도 중단입니다\(입력 초과가 아닙니다\)/,
  );
  assert.match(s.reason, /잘린 응답과 그 전의 중간 제출은 적용하거나 게시하지 않았습니다/);
  assert.match(
    s.reason,
    /확인된 진행 범위 — 중간 제출 1회, 편집 3개\(`src\/sum\.mjs`\), 새 파일 또는 표시할 수 없는 경로 2개\./,
  );
  assert.match(s.reason, /남은 작업은 잘린 응답에서 확인할 수 없습니다/);
  assert.match(s.reason, /승인 범위와 누적 한도는 바뀌지 않습니다/);
  assert.doesNotMatch(s.reason, /outside|new\.mjs/);
  for (const text of [local.comment.body, summary()]) assert.ok(text.includes(s.reason));
  assert.equal(checks, 0);
  assert.equal(local.prCount, 0);
  assert.equal(await rt.repo.head('ai/issue-7'), null);
  assert.doesNotMatch(local.git('show', 'main:src/sum.mjs'), /subtract/);
  const logs = log.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  assert.match(logs, /"event":"automation_halt".*"code":"output_limit"/);
  assert.doesNotMatch(logs, /sum\.mjs|outside/);
});

test('중간 제출 없이 잘리면 확인된 진행 범위가 없다고 알린다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  truncateAt(hooks, local, [1]);
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'output_limit');
  assert.match(s.reason, /잘린 응답은 적용하거나 게시하지 않았습니다/);
  assert.match(s.reason, /확인된 진행 범위 — 없음\(온전한 중간 제출이 없었습니다\)/);
  assert.equal(local.prCount, 0);
});

test('마지막 허용 턴까지 중간 제출만 하면 적용 없이 진행 범위와 함께 중단한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.turns = 2;
  local.respond = (dev, _result, body) => {
    if (!dev) return;
    if (local.modelCalls === 1) return partial([first]);
    assert.match(body, /이번 요청 포함 개발 1회 · 추가 편집 \d+개/);
    assert.match(body, /in_progress로 끝내지 말고/);
    return partial([second]);
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.equal(local.modelCalls, 2);
  assert.match(
    s.reason,
    /호출 한도 안에 수정안을 완성하지 못했습니다\. 중간 제출은 적용하거나 게시하지 않았습니다/,
  );
  assert.match(
    s.reason,
    /확인된 진행 범위 — 중간 제출 1회, 편집 1개\(`src\/sum\.mjs`\)\. 남은 작업은 확인할 수 없습니다/,
  );
  assert.equal(local.prCount, 0);
  assert.equal(await rt.repo.head('ai/issue-7'), null);
});

test('누적 편집이 상한을 넘으면 이전 제출을 유지한 채 이번 응답만 교정하게 한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.edits = 1;
  const bodies = [];
  local.respond = (dev, _result, body) => {
    if (!dev) return;
    bodies.push(body);
    return bodies.length === 1 ? partial([first]) : bodies.length === 2 ? done([second]) : done([]);
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'waiting_merge');
  assert.match(bodies[2], /누적 edits 2개 제출\(이전 중간 제출 1개 포함\), 최대 1개입니다/);
  const file = local.git('show', 'ai/issue-7:src/sum.mjs');
  assert.match(file, /subtract/);
  assert.doesNotMatch(file, /negate/);
});

test('리뷰 응답이 잘리면 판정으로 기록하지 않고 후보와 PR을 유지한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  truncateAt(hooks, local, [2]);
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'output_limit');
  assert.equal(s.phase, 'review');
  assert.match(
    s.reason,
    /출력 한도 중단입니다\(입력 초과가 아닙니다\)\. 잘린 리뷰 응답은 판정으로 기록하지 않았습니다/,
  );
  assert.equal(local.prCount, 1);
  assert.equal(s.reviewed, undefined);
  assert.equal(local.reports.length, 0);
});

for (const name of ['manual', 'automatic']) {
  test(
    name + ' · 중간 제출 뒤 입력 상한을 넘으면 초과량과 진행 범위를 알리고 게시하지 않는다',
    async (t) => {
      // Measure the first request, then leave too little room for the submission to join it.
      const probe = project(t, name);
      let size;
      probe.local.respond = (dev, _result, body) => {
        if (dev) size ??= Buffer.byteLength(body);
      };
      await run(probe.rt, 'develop', probe.hooks);

      const { local, rt, hooks } = project(t, name);
      const summary = summaryFile(t, local);
      rt.config.limits.inputBytes = size + 4000;
      local.respond = (dev) =>
        dev ? partial([{ ...first, after: first.after + '\n// ' + 'x'.repeat(20000) }]) : undefined;
      const s = await run(rt, 'develop', hooks);
      assert.equal(s.status, 'needs_human');
      assert.equal(s.reasonCode, 'input_limit');
      assert.equal(local.modelCalls, 1);
      const [, over, limit, excess] = s.reason.match(
        /입력 (\d+)바이트가 상한 (\d+)바이트를 (\d+)바이트 초과/,
      );
      assert.equal(Number(limit), size + 4000);
      assert.equal(Number(over) - Number(limit), Number(excess));
      assert.match(s.reason, /출력 잘림이 아닙니다/);
      assert.match(s.reason, /중간 제출은 적용하거나 게시하지 않았습니다/);
      assert.match(s.reason, /확인된 진행 범위 — 중간 제출 1회, 편집 1개\(`src\/sum\.mjs`\)\./);
      assert.match(s.reason, /나누어 .*승인/);
      assert.doesNotMatch(s.reason, /xxxx/);
      for (const text of [local.comment.body, summary()]) assert.ok(text.includes(s.reason));
      assert.equal(local.prCount, 0);
      assert.equal(await rt.repo.head('ai/issue-7'), null);
    },
  );
}
