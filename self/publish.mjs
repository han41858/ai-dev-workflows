import assert from 'node:assert/strict';
import { api, engine, prefix, source } from '../scripts/sync/github.ts';

export async function verifyPublication(get, { GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT }) {
  // Approval history is scoped to a run, not an attempt. Require a fresh dispatch for retries.
  assert.equal(GITHUB_RUN_ATTEMPT, '1', '새 게시 실행을 승인해 주세요.');
  assert.match(GITHUB_RUN_ID, /^[1-9]\d*$/);
  const approvals = await get(prefix(engine) + 'actions/runs/' + GITHUB_RUN_ID + '/approvals');
  assert(
    approvals.some(
      (review) =>
        review.state === 'approved' &&
        review.environments?.some((env) => env.name === 'self-image-publish'),
    ),
    'self-image-publish 환경의 게시 승인이 필요합니다.',
  );
  const current = await source(get, engine, 'ci.yml', '엔진 및 회귀 테스트', /^self\//);
  assert.equal(current.sha, GITHUB_SHA, '검증한 main SHA가 변경됐습니다.');
}
if (import.meta.main) await verifyPublication(api(process.env.GH_TOKEN), process.env);
