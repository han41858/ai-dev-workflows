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
test('사람 확인 상태에서 늦은 CI 성공이 작업을 재개하지 않는다', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  l.failAfter = 'comment';
  hooks.runner = (_dir, _image, stage) => ({ ok: stage.name === 'format', diagnosis: 'failed' });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'baseline_failed');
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
