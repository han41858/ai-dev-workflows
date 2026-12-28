import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';
import { run } from './v2-pipeline.ts';
import { decode } from './v2-journal.ts';

test('선택 변수 없이 신규 승인만 시작하고 미승인 요청은 모델을 호출하지 않는다', async (t) => {
  const f = fixture(t);
  await f.run('issue', { triggerLabel: undefined });
  assert.equal(f.local.modelCalls, 0);
  assert.equal((await f.run()).action, 'queue_merge');
});
test('기존 v2는 서명과 사용량을 바꾸지 않고 실행을 거절한다', async (t) => {
  const f = fixture(t);
  const s = await run(f.rt, 'develop', f.hooks);
  const before = f.local.comment.body;
  await assert.rejects(f.run(), { code: 'checkpoint_legacy' });
  assert.equal(before, f.local.comment.body);
  assert.equal(f.local.modelCalls, s.counts.requests);
  assert.equal(f.local.mergeCount, 0);
});
test('응답 유실 뒤 v3의 미확정 머지만 대조하고 v2로 재실행하지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  const { repo, key } = f.rt,
    call = repo.call;
  let lost = false;
  repo.call = async (p, ...a) => {
    if (lost && p === '/pulls/8') throw Error('lost');
    const value = await call(p, ...a);
    if (p === '/pulls/8/merge') {
      lost = true;
      throw Error('lost');
    }
    return value;
  };
  await assert.rejects(f.run('merge'));
  lost = false;
  const pending = await f.read();
  assert.equal(pending.execution.pending.kind, 'merge');
  await f.run('followup');
  const c = await f.read();
  assert.equal(c.execution.status, 'completed');
  assert.equal(c.execution.reservation, undefined);
  assert.equal(c.usage.requests, pending.usage.requests);
  assert.equal(c.evidence.reviewed, pending.evidence.reviewed);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  const before = f.local.comment.body;
  assert.throws(() => decode(before, repo.repo, 7, key), { code: 'state_incompatible' });
  assert.equal(f.local.comment.body, before);
});
for (const moved of [false, true])
  test(
    'v3 격리 검사 · ' + (moved ? '기준 변경' : '정상') + ' API 요청과 머지 차례 측정',
    async (t) => {
      const f = fixture(t);
      const { repo } = f.rt,
        call = repo.call;
      const paths = {};
      let calls = 0,
        writes = 0;
      repo.call = async (p, m = 'GET', ...a) => {
        calls++;
        paths[p.split('?')[0]] = (paths[p.split('?')[0]] ?? 0) + 1;
        if (m !== 'GET') writes++;
        return call(p, m, ...a);
      };
      await f.run();
      if (moved) f.local.advance();
      const start = performance.now(),
        before = calls;
      await f.run('merge');
      const elapsed = performance.now() - start,
        turn = calls - before;
      await f.run('followup');
      if (moved) {
        assert.equal(f.local.modelCalls, 3);
        assert.equal(f.local.mergeCount, 0);
      } else {
        assert.equal(f.local.modelCalls, 2);
        assert.equal(f.local.mergeCount, 1);
        assert.equal(f.local.closeCount, 1);
      }
      assert.ok(calls <= (moved ? 184 : 176), 'v3 calls=' + calls);
      assert.equal(paths['/issues/7'], 21);
      assert.ok(paths['/contents/.github/ai-development.json'] <= (moved ? 3 : 5));
      assert.equal(paths['/actions/runs/91/artifacts'], undefined);
      for (const path of [
        '/branches/main',
        '/issues/7/events',
        '/issues/7/sub_issues',
        '/issues/7/parent',
        '/issues/7/dependencies/blocked_by',
      ])
        assert.ok(paths[path] <= (moved ? 15 : 14), path + '=' + paths[path]);
      t.diagnostic(
        JSON.stringify({
          moved,
          calls,
          paths,
          writes,
          turn,
          elapsed,
          merges: f.local.mergeCount,
        }),
      );
    },
  );

test('대조에서 기존 v2를 다시 실행하지 않는다', async (t) => {
  const { handoff } = await import('./reconciliation-fixtures.mjs');
  const { reconcileV3 } = await import('../src/reconcile.ts');
  const f = fixture(t);
  const { repo, key, config, policySHA } = f.rt;
  await run(f.rt, 'develop', f.hooks);
  f.local.ci = 'waiting';
  await run(f.rt, 'complete', f.hooks);
  f.local.ci = 'pass';
  const { posted } = handoff(f);
  const scan = () =>
    reconcileV3(repo, config, key, policySHA, () => {}, Date.now(), { automatic: true });
  await scan();
  await scan();
  assert.equal(posted.length, 0);
});
