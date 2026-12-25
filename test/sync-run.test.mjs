import test from 'node:test';
import assert from 'node:assert/strict';
import { githubFailure, SyncGuard } from '../scripts/sync/diagnostics.ts';
import { diagnosis } from '../scripts/sync/summary.ts';

const error = (status, path, message = '') =>
  githubFailure(
    path.endsWith('/merge') ? 'PUT' : 'GET',
    'repos/x/y/' + path,
    Response.json({ message }, { status }),
  );
const rules = 'rules/branches/main';
const plan = 'Upgrade to GitHub Pro or make this repository public to enable this feature.';
test('제품 설정에 따른 거부만 격리하고 인증·권한·불명확 오류는 구분한다', async () => {
  for (const e of [
    await error(405, 'pulls/1/merge'),
    await error(404, 'actions/workflows/ci.yml/runs?event=pull_request'),
    await error(403, rules, plan),
  ]) {
    const guard = new SyncGuard();
    guard.note(e, true);
    guard.note(e, true);
    assert.equal(guard.stopped, false);
  }
  for (const e of [
    await error(405, rules),
    await error(404, 'actions/runs'),
    await error(403, rules, 'Resource not accessible by integration'),
    await error(403, rules),
  ]) {
    const guard = new SyncGuard();
    guard.note(e, true);
    assert.equal(guard.stopped, false);
    guard.note(e, true);
    assert.equal(guard.stopped, true);
  }
  const g = new SyncGuard();
  g.note(await error(403, rules, 'secondary rate limit'), true);
  assert.equal(g.stopped, true);
  assert.match(diagnosis('snapshot', 3, { code: 'stopped' }, true), /도입 여부 미확인/);
});
for (const mode of ['auto', 'merge'])
  test(mode + ' · 실제 순회에서 개별 실패·조회 중단·누적 오류와 대기를 구분한다', async (t) => {
    const { run } = await import('../scripts/sync/run.ts');
    const exit = process.exitCode;
    const summary = process.env.GITHUB_STEP_SUMMARY;
    delete process.env.GITHUB_STEP_SUMMARY;
    t.after(() => {
      process.exitCode = exit;
      if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
    });
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const sha = 'a'.repeat(40);
    for (const [kind, checked, merged, errors, blocked, waiting] of [
      ['product', 'abcd', 1, 2, 0, 1],
      ['shared', '', 0, 1, 3, 0],
      ['unknown', 'abc', 1, 2, 1, 0],
      ['cutover', 'bcd', 3, 0, 0, 1],
      ['wait', 'abcd', 0, 0, 0, 4],
    ]) {
      let calls = '',
        visited = '';
      process.exitCode = 0;
      const get = async (path) =>
        path.endsWith('commits/main') ? { sha } : { default_branch: 'main' };
      await run(
        {
          credentials: () => ({
            product: get,
            identify: async () => ({ repos: ['a', 'b', 'c', 'd'], actor: 'bot' }),
          }),
          api: () => get,
          sources: async () => ({ engine: { sha } }),
          verifyMergedSources: async () => {},
          snapshot: async (_, repo) => {
            visited += repo;
            if (kind === 'shared' && repo === 'b') throw await error(401, rules);
            return {
              cutover: kind === 'cutover' && repo === 'a',
              adopted: true,
              changes: new Map([['x', 'y']]),
              ci: {},
            };
          },
          publish: async (_, item) => {
            if (kind === 'cutover') assert.notEqual(item.repo, 'a');
            return item;
          },
          merge: async (_, item) => {
            const r = item.repo;
            calls += r;
            if (kind === 'product' && r < 'c') throw await error(405, 'pulls/1/merge');
            if (kind === 'unknown' && r !== 'b') assert.fail('merge-result');
            return kind !== 'wait' && !(kind === 'product' && r === 'c');
          },
        },
        { MODE: mode, GITHUB_SHA: sha },
      );
      const result = log.mock.calls.at(-1).arguments[0];
      assert.equal(visited, kind === 'shared' ? 'ab' : 'abcd');
      assert.deepEqual(
        [calls, result.merged, result.errors, result.blocked, result.waiting, process.exitCode],
        [checked, merged, errors, blocked, waiting, Number(errors > 0)],
      );
    }
  });
