import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/pipeline.ts';
import { project } from './fixtures.mjs';

for (const variant of ['manual', 'automatic']) {
  test(
    variant + ' · 두 실행 사이에 붙었다가 제거된 중단 라벨도 자동 재개를 차단한다',
    async (t) => {
      const { local, rt, hooks } = project(t, variant);
      hooks.runner = () => ({ ok: true });
      const prior = await run(rt, 'develop', hooks);
      const list = rt.repo.list;
      rt.repo.list = async (path) => {
        const rows = await list(path);
        if (path !== '/issues/7/events') return rows;
        const label = { name: 'ai:stop' };
        return [...rows, { id: 3, event: 'labeled', label }, { id: 4, event: 'unlabeled', label }];
      };
      const stopped = await run(rt, 'complete', hooks);
      assert.equal(stopped.status, 'stopped');
      assert.equal(local.mergeCount, 0);
      assert.equal(await run(rt, 'develop', hooks), undefined);
      rt.resume = true;
      const resumed = await run(rt, 'develop', hooks);
      assert.equal(resumed.status, 'waiting_merge');
      assert.equal(resumed.head, prior.head);
      assert.equal(resumed.counts.requests, prior.counts.requests);
      rt.resume = false;
      const end = await run(rt, 'complete', hooks);
      assert.equal(end.status, variant === 'manual' ? 'waiting_merge' : 'completed');
      assert.equal(local.mergeCount, variant === 'manual' ? 0 : 1);
    },
  );
}
