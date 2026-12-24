import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { run } from '../src/pipeline.ts';
import { planFor } from '../src/session.ts';
import { reconcile } from '../src/reconcile.ts';
import { GitHub } from '../src/github/client.ts';
import { decode } from '../src/github/journal.ts';
import { project } from './fixtures.mjs';
import {
  key,
  now,
  state,
  grant,
  comment,
  directFixture,
  handoverFixture,
  handoff,
} from './reconciliation-fixtures.mjs';

// #71: known v2 observations are diagnostic baselines, not required defects.
// Only the named difference may change. Safety checks below apply to both outcomes.
function compare(t, actual, v2, v3) {
  const gap = !isDeepStrictEqual(actual, v3);
  t.diagnostic(JSON.stringify({ actual, v2, v3, gap }));
  if (gap) assert.deepEqual(actual, v2);
}

// Count GitHub API mutations independently of model calls. Keep status writes
// visible without treating every progress update as a new development attempt.
function observe(api) {
  const writes = { status: 0, dispatch: 0, other: 0 };
  const call = api.call;
  api.call = async (path, method = 'GET', ...args) => {
    if (method !== 'GET') {
      if (path.endsWith('/dispatches')) writes.dispatch++;
      else if (/^\/issues\/(?:7\/comments|comments\/(1|32))$/.test(path)) writes.status++;
      else writes.other++;
    }
    return call(path, method, ...args);
  };
  return writes;
}

for (const same of [true, false]) {
  test('늦은 재개 · ' + (same ? '기존 PR 인계' : '별도 PR 완료'), async (t) => {
    const f = same ? handoverFixture() : directFixture();
    if (!same) {
      Object.assign(f.prev, { pullNumber: 18, status: 'ci_failed' });
      f.engine.state = 'closed';
      f.api.writer = async (name) => name === 'writer';
    }
    const original = comment(f.prev);
    let current = original;
    const waiting = { ...state, issue: 19, status: 'waiting_dependency', head: undefined };
    const { list, call } = f.api;
    const history = [];
    f.api.list = async (p) => {
      if (p === '/issues/17/comments') return [current];
      if (p === '/issues/17/events' && !same) return [grant];
      if (p === '/issues/19/comments') return [comment(waiting)];
      if (p === '/issues/19/events') return [{ ...grant, actor: f.ci?.actor ?? grant.actor }];
      if (p.startsWith('/actions/workflows/')) return history;
      if (p.startsWith('/issues?'))
        return p === '/issues?state=open&labels=ai%3Adevelop' ? [f.next] : [];
      return list(p);
    };
    f.api.call = async (p, m, b) => {
      if (p === '/issues/comments/32') {
        if (m === 'PATCH') current = { ...current, body: b.body };
        return current;
      }
      if (p.endsWith('/dispatches')) {
        assert.equal(b.inputs.issue, '19');
        history.push({
          display_title: 'AI 자동 개발 · 이슈 #19',
          head_branch: f.policy.base,
          status: 'queued',
        });
        return;
      }
      return call(p, m, b);
    };
    const writes = observe(f.api);
    const scan = () => reconcile(f.api, f.policy, key, now, state.policy, undefined, true);
    const initial = await f.check();
    assert.equal(initial.ready, true);
    waiting.plan = initial.plan;
    // Verify the very same signed successor can actually be dispatched before the late request.
    await scan();
    assert.equal(writes.dispatch, 1);
    history.length = 0;
    writes.dispatch = 0;
    let models = 0;
    const result = await run(
      {
        config: f.policy,
        repo: f.api,
        pub: f.api,
        key,
        issue: 17,
        runId: 144,
        attempt: 1,
        resume: true,
        policySHA: state.policy,
      },
      'develop',
      {
        snapshot: () => {
          throw Error('unexpected checkout');
        },
        request: async () => {
          models++;
          assert.fail('late resume');
        },
      },
    );
    const saved = decode(current.body, state.repo, 17, key);
    assert.equal(result, undefined);
    assert.equal(current.body, original.body);
    assert.deepEqual(saved.counts, f.prev.counts);
    assert.equal(saved.updatedAt, f.prev.updatedAt);
    // Keeping an interruption is not proof. Re-read CI or the closing PR on every scan.
    if (same) f.ci.conclusion = 'failure';
    else f.direct.merged = false;
    assert.equal((await f.check()).ready, false);
    await scan();
    assert.equal(writes.dispatch, 0);
    if (same) f.ci.conclusion = 'success';
    else f.direct.merged = true;
    assert.equal((await f.check()).ready, true);
    await scan();
    await scan();
    assert.equal(models, 0);
    assert.deepEqual(writes, { status: 0, other: 0, dispatch: 1 });
    t.diagnostic(JSON.stringify({ models, writes, ready: true }));
  });
}

test('기존 엔진 PR 없이 별도 PR로 완료한 기록도 재개로 덮지 않는다', async () => {
  const f = directFixture();
  const writes = observe(f.api);
  assert.equal((await f.check()).ready, true);
  const result = await run(
    {
      config: f.policy,
      repo: f.api,
      pub: f.api,
      key,
      issue: 17,
      runId: 145,
      attempt: 1,
      resume: true,
      policySHA: state.policy,
    },
    'develop',
  );
  assert.equal(result, undefined);
  assert.deepEqual(writes, { status: 0, other: 0, dispatch: 0 });
});

for (const pending of [false, true]) {
  test(
    '같은 HEAD로 머지된 엔진 PR은 ' +
      (pending ? '미확정 머지 대조 뒤 ' : '') +
      '필수 CI를 확인하고 완료한다',
    async (t) => {
      const { local, rt, hooks } = project(t, 'automatic');
      rt.config.dependencies = { githubCompletion: true };
      hooks.runner = () => ({ ok: true });
      const s = await run(rt, 'develop', hooks);
      await rt.repo.call('/pulls/8/merge', 'PUT', { sha: s.head });
      Object.assign(local.issue, { state: 'closed', state_reason: 'completed' });
      local.comment.body = comment(
        {
          ...s,
          status: 'needs_human',
          pending: pending ? { kind: 'merge', sha: s.head } : undefined,
        },
        rt.key,
      ).body;
      let checks = 0;
      rt.repo.ci = async (_config, sha, n) => {
        assert.equal(sha, s.head);
        assert.equal(n, 8);
        checks++;
        return 'pass';
      };
      const result = await run(
        { ...rt, resume: true, runId: 124, triggerLabel: undefined },
        'develop',
        hooks,
      );
      assert.equal(checks, 1);
      assert.equal(result.status, 'completed');
      assert.equal(result.pending, undefined);
      assert.deepEqual(result.counts, s.counts);
      assert.deepEqual([local.modelCalls, local.mergeCount, local.closeCount], [2, 1, 0]);
    },
  );
}

test('선행 관계 · 같은 집합의 반환 순서만 변경', async (t) => {
  const f = directFixture();
  const { list, call } = f.api;
  const other = { ...f.child, number: 22, node_id: 'I22' };
  const deps = [f.child, other];
  f.api.list = async (p) => (p === '/issues/19/dependencies/blocked_by' ? deps : list(p));

  f.api.closingPulls = async (node) => (node === f.child.node_id ? [21] : [23]);

  f.api.call = async (p) =>
    p === '/pulls/23'
      ? { ...f.direct, number: 23, body: 'Closes #22' }
      : p === '/issues/22'
        ? other
        : call(p);
  const writes = observe(f.api);
  const first = await f.check();
  assert.equal(first.ready, true);
  const check = () =>
    planFor(f.api, f.policy, key, { issue: 19, policy: state.policy, plan: first.plan }, f.next);
  deps.reverse();
  const result = await check().then(
    (p) => p.ready,
    (e) => e.code,
  );
  compare(t, result, 'sequence_changed', true);
  deps.pop();
  await assert.rejects(check(), { code: 'sequence_changed' });
  assert.deepEqual(writes, { status: 0, dispatch: 0, other: 0 });
});

for (const moved of [false, true]) {
  test('CI 실패 뒤 ' + (moved ? '다른 PR이 기준 갱신' : '같은 HEAD의 재실행 성공'), async (t) => {
    const f = project(t, 'automatic');
    const { local, rt, hooks } = f;
    hooks.runner = () => ({ ok: true });
    const candidate = await run(rt, 'develop', hooks);
    // Keep PR and HEAD fixed while only the latest run attempt or the base changes.
    const ci = { id: 34, run_attempt: 1, status: 'completed', conclusion: 'failure' };
    rt.repo.ci = GitHub.prototype.ci;
    rt.repo.ciRun = async (_, sha, pr) => {
      assert.equal(sha, candidate.head);
      assert.equal(pr, 8);
      return ci;
    };
    const list = rt.repo.list;
    rt.repo.list = async (path, ...args) =>
      path === '/actions/runs/34/attempts/2/jobs'
        ? rt.config.ci.jobs.map((name) => ({
            name,
            head_sha: candidate.head,
            run_attempt: 2,
            conclusion: 'success',
          }))
        : list(path, ...args);
    const failed = await run(rt, 'complete', hooks);
    assert.equal(failed.status, 'ci_failed');
    const models = local.modelCalls;
    const { scan, posted } = handoff(f);
    const writes = observe(rt.repo);
    const checkpoint = local.comment.body;
    if (moved) local.advance();
    else {
      Object.assign(ci, { run_attempt: 2, conclusion: 'success' });
      assert.equal(await rt.repo.ci(rt.config, candidate.head, 8), 'pass');
    }
    const retry = { ...rt, runId: 125, triggerLabel: undefined, resume: true };
    await assert.rejects(run({ ...retry, ciAttempt: '34/1', note: 'failed' }, 'develop', hooks), {
      code: moved ? 'ci_candidate' : 'ci_attempt',
    });
    if (moved) {
      assert.equal(local.pr.base.sha, await rt.repo.head(rt.config.base));
      assert.notEqual(candidate.base, local.pr.base.sha);
    }
    assert.equal(local.comment.body, checkpoint);
    await scan();
    await scan();
    const saved = decode(local.comment.body, rt.config.repository, rt.issue, rt.key);
    assert.equal(saved.pending, undefined);
    assert.equal(saved.head, candidate.head);
    assert.equal(local.modelCalls, models);
    assert.equal(local.mergeCount, 0);
    assert.equal(writes.other, 0);
    assert.equal(writes.dispatch, posted.length);
    for (const { inputs } of posted) {
      assert.equal(inputs.issue, '7');
      assert.equal(inputs.resume, 'false');
      assert.match(inputs.checkpoint, /^[a-f0-9]{64}$/);
    }
    t.diagnostic(JSON.stringify({ models: local.modelCalls - models, writes }));
    compare(t, posted.length, 0, moved ? 0 : 1);
  });
}

for (const repair of [false, true]) {
  test('호출 예산 · ' + (repair ? '검증 실패 후 보완' : '첫 개발') + ' 중 중간 제출', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    const writes = observe(rt.repo);
    const limit = repair ? 3 : 2;
    rt.config.limits.requests = limit;
    let checks = 0;
    hooks.runner = (_, i, step) => ({
      ok: step.name !== 'test' || !repair || ++checks !== 1,
      diagnosis: 'test exit 1',
    });
    local.respond = (dev, result) =>
      dev && local.modelCalls === limit - 1
        ? { ...result, status: 'in_progress', edits: [] }
        : result;
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.reasonCode, 'budget_exhausted');
    assert.equal(s.status, 'needs_human');
    assert.equal(s.pending, undefined);
    assert.equal(local.mergeCount, 0);
    assert.equal(s.counts.requests, local.modelCalls);
    assert.equal(writes.dispatch, 0);
    assert.equal(writes.other, local.prCount);
    if (local.pr) assert.equal(local.pr.draft, true);
    assert.equal(s.reviewed, undefined);
    assert.equal(s.counts.review ?? 0, 0);
    assert.equal(s.counts.repairs ?? 0, Number(repair));
    t.diagnostic(JSON.stringify({ writes, phase: s.phase }));
    compare(
      t,
      { models: local.modelCalls, prs: local.prCount },
      { models: limit, prs: 1 },
      { models: limit - 1, prs: 0 },
    );
  });
}
