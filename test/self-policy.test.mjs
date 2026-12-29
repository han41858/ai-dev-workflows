import test from 'node:test';
import assert from 'node:assert/strict';
import { allowed, parsePolicy, Halt } from '../src/policy.ts';
import { configuration, packageName } from '../self/config.mjs';
import { fixture } from './v3-fixture.mjs';

const image = packageName + '@sha256:' + 'b'.repeat(64);
const c = parsePolicy(JSON.stringify(configuration(image)));
test('자기 개발은 고정 실행 환경을 유지하고 엔진 소스와 기존 테스트 편집을 허용한다', () => {
  for (const ref of [
    packageName + ':latest',
    image.replace('han41858', 'untrusted'),
    image.slice(0, -1),
  ])
    assert.throws(() => configuration(ref));
  for (const p of [
    'src/policy.ts',
    'src/repair-context.ts',
    'src/model/profile.ts',
    'src/github/checkpoint.ts',
    'src/github/client.ts',
    'src/workspace.ts',
    'src/v3/execute.ts',
    'test/self-policy.test.mjs',
    'test/safety.test.mjs',
    'test/adoption.test.mjs',
    'test/boundary-runtime.test.mjs',
    'docs/operations.md',
    'README.md',
    'docs/model-runtime.md',
    'src/check-diagnosis.ts',
    'src/github/http-counts.ts',
    'src/model/input-budget.mjs',
    'test/self-report.test.mjs',
    'examples/manual/src/sum.mjs',
  ])
    assert(allowed(p, c), p);
  for (const p of [
    'action.yml',
    'scripts/adopt.ts',
    'scripts/sync/plan.ts',
    'templates/ai-development.yml',
    'self/engine.sha',
    'self/validation/check',
    'package-lock.json',
    'package.json',
    'tsconfig.json',
    'self/image.txt',
    'src/diagnostic.ts',
    'src/outcome.ts',
  ])
    assert(allowed(p, c), p);
  assert.deepEqual(c.protect, []);
  for (const p of [
    '.github/ai-development.json',
    'AGENTS.md',
    'test/../unsafe.test.mjs',
    'test/self-x.test.mjs/../policy.ts',
    'src/.env',
    'test/.git/config',
  ])
    assert(!allowed(p, c), p);
  assert.equal(c.modelProfile, 'adaptive');
  assert(c.sequential && !c.preview && !c.boundaryChecks);
  assert.deepEqual(
    [c.limits.requests, c.limits.repairs, c.limits.stageRepairs, c.limits.progressRepairs],
    [160, 6, 3, 1],
  );
});
test('자기 개발 시범 모의 실행은 독립 리뷰 후 재개해도 수동 머지를 유지한다', async (t) => {
  const f = fixture(t);
  Object.assign(f.rt.config, {
    modelProfile: c.modelProfile,
    limits: c.limits,
    sequential: c.sequential,
  });
  const hold = { name: 'ai:manual-merge' };
  f.local.issue.labels.unshift(hold);
  f.events[0].id = 2;
  f.events.unshift({ ...f.events[0], label: hold, id: 1 });
  assert.equal((await f.run()).reason, 'manual_merge');
  const state = await f.read();
  assert.equal(state.approval.models.profile, 'adaptive');
  assert.ok(state.evidence.reviewed);
  assert.equal((await f.run()).reason, 'manual_merge');
  assert.deepEqual([f.local.modelCalls, f.local.prCount, f.local.mergeCount], [2, 1, 0]);
  // Simulate a maintainer's squash merge outside the engine, leaving the hold label in place.
  const { git, pr } = f.local;
  git('merge', '--squash', pr.head.sha);
  git('commit', '-qm', 'manual pilot fixture');
  Object.assign(pr, {
    merged: true,
    merged_at: new Date().toISOString(),
    merge_commit_sha: git('rev-parse', 'HEAD'),
    state: 'closed',
  });
  await f.run('followup');
  await f.run('followup');
  assert.equal((await f.read()).execution.status, 'completed');
  assert.deepEqual([f.local.modelCalls, f.local.mergeCount, f.local.closeCount], [2, 0, 1]);
});

for (const removed of [false, true]) {
  test(
    '수동 머지 라벨 ' +
      (removed ? '제거' : '누락') +
      ' 시 GitHub가 거부한 머지를 완료로 기록하지 않는다',
    async (t) => {
      const f = fixture(t);
      f.rt.config.modelProfile = c.modelProfile;
      if (removed) {
        const label = { name: 'ai:manual-merge' };
        f.local.issue.labels.push(label);
        f.events.push({ ...f.events[0], id: 2, label });
        assert.equal((await f.run()).reason, 'manual_merge');
        f.local.issue.labels.pop();
        f.events.push({ ...f.events[1], id: 3, event: 'unlabeled' });
      }
      assert.equal((await f.run()).action, 'queue_merge');
      const call = f.rt.pub.call;
      let denied = 0;
      f.rt.pub.call = async (path, method, ...args) => {
        if (path === '/pulls/8/merge' && method === 'PUT') {
          denied++;
          throw new Halt('github_405', 'GitHub PUT HTTP 405');
        }
        return call(path, method, ...args);
      };
      await assert.rejects(f.run('merge'), { code: 'uncertain' });
      assert.equal(denied, 1);
      assert.equal(f.local.pr.merged, false);
      assert.notEqual((await f.read()).execution.status, 'completed');
      assert.equal(f.local.closeCount, 0);
    },
  );
}
