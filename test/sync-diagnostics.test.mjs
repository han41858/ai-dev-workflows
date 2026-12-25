import test from 'node:test';
import assert from 'node:assert/strict';
import { source } from '../scripts/sync/github.ts';
import { Blocked, githubFailure, failure } from '../scripts/sync/diagnostics.ts';
import { diagnosis } from '../scripts/sync/summary.ts';

test('대상 순회 전 원본 검사 진행과 실패를 구별하고 다른 HEAD를 승인하지 않는다', async () => {
  const sha = 'a'.repeat(40);
  const row = {
    head_sha: sha,
    head_repository: { full_name: 'han41858/ai-dev-workflows' },
    event: 'push',
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    status: 'in_progress',
    conclusion: null,
  };
  for (const [change, code] of [
    [{}, 'source-ci-pending'],
    [{ status: 'completed', conclusion: 'failure' }, 'source-ci'],
    [{ head_sha: 'other' }, 'source-ci'],
  ]) {
    const calls = [];
    await assert.rejects(
      source(
        async (path, method = 'GET') => {
          calls.push(method);
          return { sha, workflow_runs: [{ ...row, ...change }] };
        },
        'ai-dev-workflows',
        'ci.yml',
        '검증',
        /src/,
      ),
      (err) => {
        const info = failure(err);
        assert.equal(info.code, code);
        const text = diagnosis('sources', undefined, info);
        assert.match(text, /sources.*전체/);
        assert.match(text, code === 'source-ci' ? /오류.*성공/ : /대기.*완료/);
        return true;
      },
    );
    assert.deepEqual(calls, ['GET', 'GET']);
  }
});
test('거부·변경·필수 검사 부재와 정상 대기는 다음 조치만 공개한다', async () => {
  const denied = await githubFailure(
    'GET',
    'repos/x/secret-name/pulls',
    new Response(
      JSON.stringify({ message: 'Resource not accessible by personal access token secret-value' }),
      { status: 403 },
    ),
  );
  for (const [info, match, blocked = false] of [
    [failure(denied), /오류.*github-403.*pat-denied.*권한/],
    [failure(new Blocked('pat-pr-changed')), /보류.*PR/, true],
    [failure(new Blocked('no-ci')), /보류.*필수/, true],
    [{ code: 'waiting' }, /대기.*완료/],
    [failure(new Error('secret-value')), /오류.*unexpected/],
  ]) {
    const text = diagnosis('checks', 4, info, blocked);
    assert.match(text, /checks.*4/);
    assert.match(text, match);
    assert.doesNotMatch(text, /secret|personal access/);
  }
});

test('원본 CI 진행 중에만 비식별 건너뜀 알림을 한 번 남긴다', async (t) => {
  const { record } = await import('../scripts/sync/summary.ts');
  const path = process.env.GITHUB_STEP_SUMMARY;
  delete process.env.GITHUB_STEP_SUMMARY;
  t.after(() => {
    if (path !== undefined) process.env.GITHUB_STEP_SUMMARY = path;
  });
  const log = t.mock.method(console, 'log', () => {});
  record('sources', undefined, { code: 'source-ci' });
  record('checks', 1, { code: 'waiting' });
  record('sources', undefined, { code: 'source-ci-pending' });
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments[0], /^::notice::.*원본 CI.*건너.*자동 재시도/);
});

test('공통 장애는 첫 오류에서, 미확정 머지와 시스템 오류는 누적 두 건에서 멈춘다', async () => {
  const { SyncGuard } = await import('../scripts/sync/diagnostics.ts');
  const problem = async (status, message = '') =>
    githubFailure('GET', 'repos/x/y/actions/runs', Response.json({ message }, { status }));
  const validation = (code) => new assert.AssertionError({ message: code });
  for (const error of [
    validation('source-changed'),
    await problem(401),
    await problem(403, 'secondary rate limit'),
    await problem(429),
  ]) {
    for (const merging of [true, false]) {
      const g = new SyncGuard();
      g.note(error, merging);
      assert.equal(g.stopped, true);
    }
  }
  const g = new SyncGuard();
  g.note(validation('merge-result'), true);
  for (const e of [
    new Blocked('base-advanced'),
    validation('ci-run'),
    validation('ci-jobs'),
    validation('merge-policy'),
    await githubFailure('PUT', 'repos/x/y/pulls/4/merge', Response.json({}, { status: 409 })),
  ])
    g.note(e, true);
  assert.equal(g.stopped, false);
  g.note(await problem(503), true);
  assert.equal(g.stopped, true);
});

test('선택적 전파 현황 조회도 공통 인증 또는 사용량 제한 실패를 숨기지 않는다', async () => {
  const { observe, rollout } = await import('../scripts/sync/rollout.ts');
  const row = rollout(
    1,
    { name: 'product', visibility: 'public', private: false },
    { events: true },
  );
  const limit = await githubFailure(
    'GET',
    'repos/x/y/actions/runs',
    Response.json({ message: 'API rate limit exceeded' }, { status: 403 }),
  );
  for (const preview of [true, false]) {
    await assert.rejects(
      observe(
        async () => {
          throw limit;
        },
        row,
        'product',
        preview,
      ),
      (error) => error === limit,
    );
  }
});
