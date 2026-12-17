import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/pipeline.ts';
import { decode } from '../src/github/journal.ts';
import { project } from './fixtures.mjs';

for (const name of ['manual', 'automatic']) {
  test(name + ' · 실제 Git 게시, 재진입, 교차 리뷰, 머지와 종료', async (t) => {
    const { local: l, rt, hooks } = project(t, name);
    l.failAfter = 'pr';
    let state = await run(rt, 'develop', hooks);
    assert.equal(state.status, 'waiting_merge');
    assert.equal(l.modelCalls, 2);
    assert.match(l.reports[0].body, /⚪ 미확인.*필수 CI/);
    assert.equal(l.pr.draft, false);
    assert.match(l.git('show', 'ai/issue-7:src/sum.mjs'), /subtract/);
    l.ci = 'waiting';
    assert.equal((await run(rt, 'complete', hooks)).status, 'waiting_ci');
    rt.runId++;
    assert.equal((await run(rt, 'develop', hooks)).head, state.head);
    assert.equal(l.modelCalls, 2);
    l.ci = 'pass';
    if (name === 'manual') {
      const manual = await run(rt, 'complete', hooks);
      assert.equal(manual.reasonCode, 'manual_merge');
      assert.equal(l.mergeCount, 0);
      await rt.repo.call('/pulls/8/merge', 'PUT', { sha: state.head });
      l.failAfter = 'close';
    } else l.failAfter = 'merge';
    const done = await run(rt, 'complete', hooks);
    assert.equal(done.status, 'completed');
    assert.equal(l.reports.length, 1);
    assert.match(l.reports[0].body, /🟢 검증 통과.*필수 CI/);
    assert.equal(l.prCount, 1);
    assert.equal(l.mergeCount, 1);
    assert.equal(l.closeCount, 1);
    assert.equal(l.issue.state_reason, 'completed');
    assert.equal(decode(l.comment.body, rt.config.repository, 7, rt.key).status, 'completed');
    assert.equal(await run(rt, 'develop', hooks), undefined);
  });
}
test('대기 중에는 기준을 유지하고 머지 차례에만 새 HEAD를 재검증한다', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  const old = await run(rt, 'develop', hooks);
  l.advance();
  assert.equal((await run(rt, 'develop', hooks)).base, old.base);
  const fresh = await run(rt, 'complete', hooks);
  assert.equal(fresh.status, 'waiting_ci');
  assert.notEqual(fresh.head, old.head);
  assert.equal(l.modelCalls, 3);
  assert.equal(l.prCount, 1);
  assert.equal(l.mergeCount, 0);
  assert.equal(fresh.reviewed, fresh.validated);
  assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
});
for (const [after, expected, pauses] of [
  [['unknown', 'unknown', 'pass'], 'completed', 2],
  [['unknown', 'unknown', 'unknown', 'unknown'], 'merge_ci', 3],
  [['failed'], 'merge_ci', 0],
  [['waiting'], 'merge_ci', 0],
]) {
  test(
    '머지 직후 CI 판정 ' + after.join('→') + ' · 확인 불가만 제한적으로 다시 조회',
    async (t) => {
      const { local: l, rt, hooks } = project(t, 'automatic');
      assert.equal((await run(rt, 'develop', hooks)).status, 'waiting_merge');
      const waits = [];
      const queue = [...after];
      rt.repo.ci = async () => (l.mergeCount ? (queue.shift() ?? after.at(-1)) : 'pass');
      const done = await run(rt, 'complete', { ...hooks, pause: async (ms) => waits.push(ms) });
      assert.equal(l.mergeCount, 1);
      assert.deepEqual(waits, Array(pauses).fill(5000));
      if (expected === 'completed') {
        assert.equal(done.status, 'completed');
        assert.equal(l.closeCount, 1);
      } else {
        assert.equal(done.status, 'needs_human');
        assert.equal(done.reasonCode, 'merge_ci');
        assert.equal(l.closeCount, 0);
      }
    },
  );
}
test('사람 확인 상태에서 늦은 CI 성공이 작업을 재개하지 않는다', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  l.failAfter = 'comment';
  hooks.runner = (_dir, _image, stage) => ({ ok: stage.name === 'format', diagnosis: 'failed' });
  const logs = t.mock.method(console, 'error', () => {});
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'baseline_failed');
  const halts = logs.mock.calls
    .map((call) => JSON.parse(call.arguments[0]))
    .filter((line) => line.event === 'automation_halt');
  assert.deepEqual(halts, [
    {
      event: 'automation_halt',
      stage: 'develop',
      phase: s.phase,
      issue: s.issue,
      status: 'needs_human',
      code: 'baseline_failed',
    },
  ]);
  logs.mock.restore();
  assert.equal(l.prCount, 0);
  assert.equal(await run(rt, 'complete', hooks), undefined);
  assert.equal(l.modelCalls, 1);
});
test('머지 차례에 수동 머지 전환, 이어서 중단', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  await run(rt, 'develop', hooks);
  l.issue.labels.push({ name: 'ai:manual-merge' });
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  l.issue.labels.push({ name: 'ai:stop' });
  assert.equal((await run(rt, 'complete', hooks)).status, 'stopped');
  assert.equal(l.mergeCount, 0);
});

test('검증된 후보의 단계별 증거를 리뷰어에게만 제공한다', async (t) => {
  const { rt, hooks } = project(t, 'automatic');
  const requests = [];
  const request = hooks.request;
  hooks.request = async (url, opts) => {
    requests.push(JSON.stringify(JSON.parse(opts.body)).replaceAll('\\', ''));
    return request(url, opts);
  };
  const s = await run(rt, 'develop', hooks);
  assert.doesNotMatch(requests[0], /candidateValidation/);
  for (const value of ['candidateValidation', s.base, s.head, 'node --test', 'passed'])
    assert.ok(requests[1].includes(value), value);
});

test('소진된 실행의 독립 리뷰는 서명된 동일 후보에만 한 번 더 허용한다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  rt.config.limits.attempts = 1;
  local.respond = (dev, result) =>
    dev ? result : { status: 'needs_human', verdict: 'hold', summary: '확인 요청', findings: [] };
  const blocked = await run(rt, 'develop', hooks);
  assert.equal(blocked.reasonCode, 'review_blocked');
  const retry = { ...rt, runId: 124, resume: true, reviewHead: blocked.head };
  await assert.rejects(run({ ...retry, resume: false }, 'develop', hooks), {
    code: 'manual_input',
  });
  await assert.rejects(run({ ...retry, reviewHead: '0'.repeat(40) }, 'develop', hooks), {
    code: 'review_candidate',
  });
  assert.equal(local.modelCalls, 2);
  const limit = rt.config.limits.requests;
  rt.config.limits.requests = blocked.counts.requests;
  const before = local.comment.body;
  await assert.rejects(run(retry, 'develop', hooks), { code: 'review_candidate' });
  assert.equal(local.comment.body, before);
  rt.config.limits.requests = limit;
  local.respond = undefined;
  const s = await run(retry, 'develop', hooks);
  assert.equal(s.reviewed, blocked.validated);
  assert.equal(s.counts.development_runs, 1);
  assert.equal(s.counts.manual_review, 1);
  assert.equal(s.counts.requests, 3);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  assert.equal(local.mergeCount, 0);
});

test('CI 실패 시도 대조, 개발 메모 격리, 수정 후 새 HEAD 검증과 재리뷰', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const first = await run(rt, 'develop', hooks);
  local.ci = 'failed';
  assert.equal((await run(rt, 'complete', hooks)).status, 'ci_failed');
  const retry = { ...rt, resume: true, runId: 125, ciAttempt: '42/2', note: 'operator-example' };
  let attempt = 1;
  rt.repo.ciRun = async (c, sha, pr) => {
    assert.equal(sha, first.head);
    assert.equal(pr, 8);
    return { id: 42, run_attempt: attempt, status: 'completed', conclusion: 'failure' };
  };
  await assert.rejects(run(retry, 'develop', hooks), { code: 'ci_attempt' });
  const list = rt.repo.list;
  rt.repo.list = async (path, ...args) =>
    path === '/actions/runs/43/attempts/1/jobs'
      ? []
      : path === '/actions/runs/42/attempts/2/jobs'
        ? ['failure', 'success'].map((conclusion, i) => ({
            name: 'CI-job-' + i,
            conclusion,
            head_sha: first.head,
            run_attempt: 2,
            steps: [
              { name: 'compile', conclusion: 'failure' },
              { name: 'ignored', conclusion: 'success' },
            ],
          }))
        : list(path, ...args);
  attempt = 2;
  local.respond = (dev, result, body) => {
    assert.equal(body.includes(retry.note), dev);
    if (dev) {
      assert.match(body, /failedCI/);
      assert.match(body, /CI-job-0/);
      assert.match(body, /compile/);
      assert.doesNotMatch(body, /CI-job-1|ignored/);
      result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    }
    return result;
  };
  const fixed = await run(retry, 'develop', hooks);
  assert.equal(fixed.status, 'waiting_merge');
  assert.notEqual(fixed.head, first.head);
  assert.equal(fixed.reviewed, fixed.base + ':' + fixed.head);
  assert.equal(fixed.counts.manual_ci, 1);
  assert.equal(fixed.lastNote.runId, 125);
  assert.match(local.comment.body, /개발 메모/);
  assert.doesNotMatch(local.comment.body, /operator-example/);
  assert.equal(fixed.counts.requests, 4);
  assert.equal(local.mergeCount, 0);
  assert.equal((await run(rt, 'complete', hooks)).status, 'ci_failed');
  rt.repo.ciRun = async () => ({
    id: 43,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
  });
  assert.equal(
    (await run({ ...retry, ciAttempt: '43/1' }, 'develop', hooks)).reasonCode,
    'budget_exhausted',
  );
  assert.equal(local.modelCalls, 4);
});

test('검사 통과 뒤에도 변경 요청이 있으면 수정하고 새 후보를 다시 리뷰한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  let reviews = 0;
  local.respond = (dev, result, body) => {
    if (dev && reviews) {
      assert.match(body, /괄호 누락/);
      assert.doesNotMatch(body, /선택적 리팩터링/);
    }
    if (dev && reviews)
      result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    if (!dev) {
      assert.match(body, /candidateValidation/);
      if (++reviews === 1)
        return {
          status: 'changes_requested',
          verdict: 'minor',
          summary: '수정 요청',
          findings: [
            {
              path: 'src/sum.mjs',
              line: 2,
              level: 'blocker',
              defect: '괄호 누락',
              impact: '가독성',
              evidence: '식 확인',
              fix: '괄호 추가',
            },
            {
              path: 'src/sum.mjs',
              line: 2,
              level: 'suggestion',
              defect: '선택적 리팩터링',
              impact: '유지보수',
              evidence: '식 확인',
              fix: '추출',
            },
          ],
        };
    }
    return result;
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(reviews, 2);
  assert.equal(local.reports.length, 1);
  assert.match(local.reports[0].body, /🟢 현재 상태로 머지 권고.*<details>.*괄호 누락/s);
  assert.ok(local.reports[0].body.includes(s.head));
  assert.equal(local.modelCalls, 4);
  assert.equal(s.counts.repairs, 1);
  assert.equal(s.reviewed, s.base + ':' + s.head);
});

test('추가 수정 도중 CI가 다시 실행되면 수정한 트리를 게시하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  const s = await run(rt, 'develop', hooks);
  local.ci = 'failed';
  await run(rt, 'complete', hooks);
  const list = rt.repo.list;
  rt.repo.list = async (path, ...args) => (path.endsWith('/jobs') ? [] : list(path, ...args));
  let attempt = 1;
  rt.repo.ciRun = async () => ({
    id: 42,
    run_attempt: attempt,
    status: 'completed',
    conclusion: 'failure',
  });
  local.respond = (dev, result) => {
    attempt++;
    result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    return result;
  };
  await assert.rejects(run({ ...rt, resume: true, ciAttempt: '42/1' }, 'develop', hooks), {
    code: 'ci_candidate',
  });
  const rejected = await run(
    { ...rt, resume: true, ciAttempt: '42/1', note: '실패 요약' },
    'develop',
    hooks,
  );
  assert.equal(rejected.reasonCode, 'ci_attempt');
  assert.equal(local.git('rev-parse', 'ai/issue-7'), s.head);
  assert.equal(rejected.counts.manual_ci, 1);
});
