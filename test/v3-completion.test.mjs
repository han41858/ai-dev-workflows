import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { signedComment } from '../src/github/journal.ts';
import { hash, proof } from '../src/policy.ts';
import { completion } from '../src/v3/completion.ts';
import {
  base,
  head,
  merged,
  key,
  now,
  comment,
  completed,
  directFixture,
  handoverFixture,
} from './reconciliation-fixtures.mjs';

const policy = hash('config'),
  order = hash('order');
function setup(t, f = handoverFixture()) {
  t.mock.timers.enable({ apis: ['Date'], now: now - 600000 });
  Object.assign(f.prev, { policy, parentOrder: order });
  f.policy.closeParent = true;
  const { list } = f.api;
  let rows = [];
  f.api.list = async (path) =>
    path === '/issues/17/comments' ? structuredClone(rows) : list(path);
  const journal = new CheckpointJournal(
    {
      ...f.api,
      call: async (path, method, payload) => {
        if (method) rows = [{ ...comment(f.prev), body: payload.body }];
        return structuredClone(rows[0]);
      },
    },
    17,
    key,
  );
  return {
    ...f,
    save: () => journal.save(f.prev),
    sign: async (change) => {
      const record = await journal.load();
      change(record);
      rows[0].body = signedComment(f.prev, key, undefined, record);
    },
    legacy: (otherKey = key) => {
      rows = [comment(f.prev, otherKey)];
    },
    check: (use = 'dependency', expected = order) =>
      completion(f.api, f.policy, key, policy, 17, use, expected),
  };
}
async function dependencyOnly(f, source) {
  assert.deepEqual(await f.check(), { source, allowed: true });
  for (const use of ['confirm_sequence', 'close_parent', 'resume', 'review', 'merge'])
    assert.equal((await f.check(use)).allowed, false, use);
}

test('기존 PR 인계는 늦은 재개 후에도 원래 중단 시점·HEAD를 사용하며 선행 조건만 충족한다', async (t) => {
  const f = setup(t);
  await f.save();
  await dependencyOnly(f, 'handover');
  t.mock.timers.setTime(now + 1000);
  Object.assign(f.prev, {
    runId: 19,
    status: 'needs_human',
    reasonCode: 'pr_changed',
    head: f.engine.head.sha,
  });
  await f.save();
  await dependencyOnly(f, 'handover');
  f.jobs[0].conclusion = 'failure';
  assert.equal((await f.check()).allowed, false);
  f.jobs[0].conclusion = 'success';
  f.api.writer = async () => false;
  assert.equal((await f.check()).allowed, false);
});
test('새 작업 후 다시 중단하면 과거 인계를 재사용하지 않는다', async (t) => {
  const f = setup(t);
  await f.save();
  t.mock.timers.setTime(now + 1000);
  Object.assign(f.prev, { runId: 19, status: 'developing' });
  await f.save();
  f.prev.status = 'needs_human';
  await f.save();
  assert.equal((await f.check()).allowed, false);
});
test('기록 없는 GitHub 완료와 중단 후 별도 PR은 설정된 선행 확인에만 사용한다', async (t) => {
  const f = setup(t, directFixture());
  await dependencyOnly(f, 'github');
  f.prev.pullNumber = 18;
  await f.save();
  assert.equal((await f.check()).allowed, false);
  f.engine.state = 'closed';
  await dependencyOnly(f, 'direct');
  t.mock.timers.setTime(now + 1000);
  f.prev.runId++;
  await f.save();
  await dependencyOnly(f, 'direct');
  f.policy.dependencies.githubCompletion = false;
  assert.equal((await f.check()).allowed, false);
});
test('v2 서명 인계는 마지막 저장 이후의 사실만 인정하고 손상된 서명은 우회하지 않는다', async (t) => {
  const f = setup(t);
  f.legacy();
  await dependencyOnly(f, 'handover');
  f.prev.updatedAt = new Date(now + 1000).toISOString();
  f.legacy();
  assert.equal((await f.check()).allowed, false);
  f.legacy('y'.repeat(32));
  await assert.rejects(f.check(), { code: 'state_incompatible' });
});
function automatic(t) {
  const f = setup(t, directFixture());
  Object.assign(f.prev, {
    status: 'completed',
    pullNumber: 18,
    mergedSha: merged,
    validated: proof(base, head),
    reviewed: proof(base, head),
  });
  Object.assign(f.engine, completed);
  f.api.ci = async () => 'pass';
  return f;
}
test('서명된 자동 완료에만 순서 재확정과 상위 종료용 하위 증빙을 허용한다', async (t) => {
  const f = automatic(t);
  await f.save();
  for (const use of ['dependency', 'confirm_sequence', 'close_parent'])
    assert.deepEqual(await f.check(use), { source: 'engine', allowed: true });
  assert.equal((await f.check('close_parent', hash('changed'))).allowed, false);
  f.policy.closeParent = false;
  assert.equal((await f.check('close_parent')).allowed, false);
  for (const use of ['resume', 'review', 'merge'])
    assert.equal((await f.check(use)).allowed, false);
});
for (const legacy of [true, false])
  test(
    (legacy ? 'v2' : 'v3') + ' 자동 완료의 검증 실패는 유효한 별도 PR로 대체하지 않는다',
    async (t) => {
      const f = automatic(t);
      if (legacy) f.legacy();
      else await f.save();
      assert.equal((await f.check()).allowed, true);
      f.api.closingPulls = async () => assert.fail('fallback');
      f.api.head = async () => head;
      const call = f.api.call;
      f.api.call = async (p) => (p.startsWith('/compare/') ? { status: 'diverged' } : call(p));
      assert.equal((await f.check()).allowed, false);
      f.api.head = async () => merged;
      f.api.ci = async () => 'unknown';
      assert.equal((await f.check()).allowed, false);
      f.api.ci = async () => 'pass';
      f.engine.merge_commit_sha = head;
      assert.equal((await f.check()).allowed, false);
    },
  );
for (const [name, change] of Object.entries({
  pending: (f) => (f.prev.pending = { kind: 'merge', sha: head }),
  stopped: (f) => (f.prev.status = 'stopped'),
  stop: (f) => (f.child.labels = [{ name: 'ai:stop' }]),
  not_planned: (f) => (f.child.state_reason = 'not_planned'),
  scope: (f) => (f.child.body = 'changed'),
  policy: (f) => (f.prev.policy = hash('changed')),
  conflicting_merge: (f) => (f.prev.mergedSha = merged),
  invalid_sha: (f) => (f.engine.merge_commit_sha = 'bad'),
  chronology: (f) => (f.events[1].created_at = new Date(now - 700000).toISOString()),
}))
  test('인계 차단 · ' + name, async (t) => {
    const f = setup(t);
    change(f);
    await f.save();
    assert.equal((await f.check()).allowed, false);
  });

test('서명된 실행에 남은 미확정 예약은 인계로 덮어쓰지 않는다', async (t) => {
  const f = setup(t);
  await f.save();
  await f.sign((r) => (r.execution.reservation = { kind: 'push' }));
  assert.equal((await f.check()).allowed, false);
});

test('승인된 PR이나 중단 증빙이 달라지면 다른 PR로 우회하지 않는다', async (t) => {
  const f = setup(t);
  await f.save();
  await f.sign((r) => (r.interruptions[0].pullNumber = 21));
  assert.equal((await f.check()).allowed, false);
  await f.sign((r) => (r.interruptions = []));
  assert.equal((await f.check()).allowed, false);
});

test('자동 완료 표식만으로는 독립 리뷰 누락이나 잘못된 HEAD를 보충하지 않는다', async (t) => {
  const f = automatic(t);
  await f.save();
  await f.sign((r) => delete r.evidence.reviewed);
  assert.equal((await f.check()).allowed, false);
  await f.sign((r) =>
    Object.assign(r.evidence, {
      head: 'x',
      validated: proof(base, 'x'),
      reviewed: proof(base, 'x'),
    }),
  );
  f.engine.head = { ...f.engine.head, sha: 'x' };
  assert.equal((await f.check()).allowed, false);
});
test('GitHub 종료 근거가 열려 있거나 머지 SHA가 잘못되면 승인하지 않는다', async (t) => {
  const f = setup(t, directFixture());
  f.direct.state = 'open';
  assert.equal((await f.check()).allowed, false);
  Object.assign(f.direct, { state: 'closed', merge_commit_sha: 'bad' });
  assert.equal((await f.check()).allowed, false);
});
test('진행 중인 선행은 중단 이력 오류 대신 완료 대기를 표시한다', async (t) => {
  const f = setup(t);
  f.prev.status = 'developing';
  await f.save();
  assert.match((await f.check()).reason, /엔진 완료를 기다리고/);
});
