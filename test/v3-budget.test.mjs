import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './v2-pipeline.ts';
import { decode } from './v2-journal.ts';
import { project } from './fixtures.mjs';

function fixture(t, requests, name = 'automatic') {
  const { local, rt, hooks } = project(t, name);
  rt.config.limits.requests = requests;
  hooks.runner = () => ({ ok: true });
  const start = (extra = {}) => run({ ...rt, ...extra }, 'develop', hooks);
  const saved = () => decode(local.comment.body, rt.config.repository, rt.issue, rt.key);
  return { local, hooks, start, saved };
}

function stopped(f, count) {
  const s = f.saved();
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.match(s.reason, /독립 리뷰/);
  assert.equal(s.counts.requests ?? 0, count);
  assert.equal(f.local.modelCalls, count);
  assert.equal(s.counts.review ?? 0, 0);
  assert.equal(s.pending, undefined);
  assert.equal(s.reviewed, undefined);
  assert.equal(s.head, undefined);
  assert.equal(f.local.prCount, 0);
  assert.equal(f.local.mergeCount, 0);
}

test('첫 요청 전 제출과 리뷰를 모두 감당할 수 없으면 호출하지 않는다', async (t) => {
  const f = fixture(t, 1);
  await f.start();
  stopped(f, 0);
});

for (const name of ['automatic', 'manual']) {
  test(name + ' · 남은 두 번은 도구 없이 최종 제출과 독립 리뷰에 쓴다', async (t) => {
    const f = fixture(t, 2, name);
    const choices = [];
    f.local.respond = (_, result, body) => {
      choices.push(JSON.parse(body).tool_choice);
      return result;
    };
    const s = await f.start();
    assert.equal(s.status, 'waiting_merge');
    assert.ok(s.validated);
    assert.equal(s.reviewed, s.validated);
    assert.equal(s.counts.requests, 2);
    assert.equal(s.counts.review, 1);
    assert.deepEqual(
      choices,
      name === 'automatic' ? ['none', { type: 'none' }] : [{ type: 'none' }, 'none'],
    );
  });
}

for (const repair of [false, true]) {
  test(
    (repair ? '3회 한도에서 검사 실패 후 보완' : '첫 개발') +
      ' 중 중간 제출은 리뷰 몫을 쓰지 않는다',
    async (t) => {
      const f = fixture(t, repair ? 3 : 2);
      let checks = 0;
      f.hooks.runner = (_, i, step) => ({
        ok: step.name !== 'test' || ++checks !== 1,
        diagnosis: 'test exit 1',
      });
      f.local.respond = (_, result) =>
        f.local.modelCalls === (repair ? 2 : 1) ? { ...result, status: 'in_progress' } : result;
      await f.start();
      stopped(f, repair ? 2 : 1);
      assert.match(f.saved().reason, /중간 제출 1회, 편집 1개/);
      assert.equal(f.saved().counts.repairs ?? 0, Number(repair));
      // A failed candidate also runs the unchanged baseline.
      assert.equal(checks, repair ? 2 : 0);
    },
  );
}

for (const limit of [2, 3]) {
  test('형식 교정 전 리뷰 예산 확인 · ' + limit + '회', async (t) => {
    const f = fixture(t, limit);
    f.local.respond = (_, result) =>
      f.local.modelCalls === 1
        ? { ...result, summary: '' }
        : f.local.modelCalls === 2
          ? { title: result.title, summary: result.summary }
          : result;
    const s = await f.start();
    if (limit === 2) stopped(f, 1);
    else {
      assert.equal(s.status, 'waiting_merge');
      assert.equal(s.counts.requests, 3);
      assert.equal(s.counts.review, 1);
    }
  });
}

test('도구 결과를 본 뒤 마지막 개발 요청에서는 도구를 끄고 리뷰를 보장한다', async (t) => {
  const f = fixture(t, 3);
  const request = f.hooks.request;
  const bodies = [];
  f.hooks.request = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const response = await request(url, opts);
    if (bodies.length !== 1) return response;
    return Response.json({
      status: 'completed',
      output: [
        {
          type: 'function_call',
          call_id: 'one',
          name: 'list_files',
          arguments: '{"query":"sum","offset":0}',
        },
      ],
    });
  };
  const s = await f.start();
  assert.equal(s.status, 'waiting_merge');
  assert.equal(s.counts.requests, 3);
  assert.equal(bodies[0].tool_choice, undefined);
  assert.equal(bodies[1].tool_choice, 'none');
  assert.match(bodies[1].input.find((i) => i.type === 'function_call_output').output, /sum.mjs/);
  assert.equal(s.counts.review, 1);
});

test('응답 유실 뒤 수동 재개해도 선차감한 요청은 복원하지 않는다', async (t) => {
  const f = fixture(t, 2);
  const request = f.hooks.request;
  f.hooks.request = async (...args) => {
    await request(...args);
    throw new Error('lost response');
  };
  await f.start();
  assert.equal(f.saved().reasonCode, 'provider_transport');
  assert.equal(f.saved().counts.requests, 1);
  f.hooks.request = request;
  await f.start({ runId: 124, resume: true, triggerLabel: undefined });
  stopped(f, 1);
});

test('도구 허용 요청을 재전송할 예산이 없으면 HTTP 재시도도 차감 전에 차단한다', async (t) => {
  const f = fixture(t, 3);
  const request = f.hooks.request;
  f.hooks.request = async (...args) => {
    await request(...args);
    return Response.json({}, { status: 503, headers: { 'retry-after': '0' } });
  };
  await f.start();
  stopped(f, 1);
  assert.match(f.saved().reason, /도구 사용/);
});

test('중간 제출과 교정을 이어도 실제 요청과 관측 토큰을 모두 누적한다', async (t) => {
  const f = fixture(t, 4);
  f.local.respond = (dev, result) => {
    if (!dev) return result;
    if (f.local.modelCalls === 1) return { ...result, status: 'in_progress' };
    if (f.local.modelCalls === 2) return { ...result, summary: '', edits: [] };
    return { title: result.title, summary: result.summary };
  };
  const request = f.hooks.request;
  f.hooks.request = async (...args) => {
    const response = await request(...args);
    return Response.json({
      ...(await response.json()),
      usage: {
        input_tokens: 12,
        output_tokens: 3,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
  };
  const s = await f.start();
  assert.equal(s.status, 'waiting_merge');
  assert.equal(s.reviewed, s.validated);
  const { counts } = f.saved();
  assert.equal(counts.requests, 4);
  assert.equal(counts.measured, 4);
  assert.equal(counts.codex_observed_tokens, 45);
  assert.equal(counts.claude_observed_tokens, 15);
});
test('리뷰 도구 재시도 거부는 최종 판정 비용을 설명한다', async () => {
  const { requireModelBudget } = await import('../src/policy.ts');
  assert.throws(
    () => requireModelBudget({ counts: { requests: 2 } }, { requests: 3 }, 'review', true),
    /최종 리뷰 판정/,
  );
});
