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
