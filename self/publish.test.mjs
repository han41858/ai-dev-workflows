import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPublication } from './publish.mjs';

test('게시 직전 소유자의 직접 실행과 같은 main SHA의 성공한 필수 Job을 요구한다', async () => {
  const sha = 'a'.repeat(64);
  const env = {
    GITHUB_SHA: sha,
    APPROVED_SHA: sha,
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'han41858/ai-dev-workflows',
    GITHUB_ACTOR: 'han41858',
    GITHUB_TRIGGERING_ACTOR: 'han41858',
  };
  const run = {
    id: 7,
    run_attempt: 2,
    head_sha: sha,
    head_repository: { full_name: 'han41858/ai-dev-workflows' },
    event: 'push',
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
  };
  const job = {
    name: '엔진 및 회귀 테스트',
    run_id: 7,
    run_attempt: 2,
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
  };
  const responses = {
    'commits/main': { sha },
    ['actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=' + sha]: {
      workflow_runs: [run],
    },
    'actions/runs/7/jobs?per_page=100': { jobs: [job], total_count: 1 },
  };
  const get = async (path) => responses[path.replace('repos/han41858/ai-dev-workflows/', '')];
  await verifyPublication(get, env);
  for (const change of [
    { GITHUB_ACTOR: 'other' },
    { GITHUB_TRIGGERING_ACTOR: 'other' },
    { GITHUB_REPOSITORY: 'other/ai-dev-workflows' },
    { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_EVENT_NAME: 'push' },
    { APPROVED_SHA: 'b'.repeat(64) },
    { GITHUB_SHA: 'b'.repeat(64), APPROVED_SHA: 'b'.repeat(64) },
    { GITHUB_RUN_ATTEMPT: '2' },
  ])
    await assert.rejects(verifyPublication(get, { ...env, ...change }));
  for (const change of [{ run_attempt: 1 }, { conclusion: 'failure' }, { name: 'other' }]) {
    responses['actions/runs/7/jobs?per_page=100'].jobs = [{ ...job, ...change }];
    await assert.rejects(verifyPublication(get, env));
  }
});
