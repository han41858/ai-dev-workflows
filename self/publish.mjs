import assert from 'node:assert/strict';
import { api, engine, owner, source } from '../scripts/sync/github.ts';

export async function verifyPublication(get, env) {
  const { GITHUB_SHA, GITHUB_RUN_ATTEMPT } = env;
  assert.equal(env.GITHUB_REPOSITORY, owner + '/' + engine);
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch');
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(env.GITHUB_ACTOR, owner);
  assert.equal(env.GITHUB_TRIGGERING_ACTOR, owner);
  assert.equal(GITHUB_RUN_ATTEMPT, '1', '새 게시 실행을 승인해 주세요.');
  assert.match(GITHUB_SHA, /^[0-9a-f]{64}$/);
  assert.equal(env.APPROVED_SHA, GITHUB_SHA);
  const current = await source(get, engine, 'ci.yml', '엔진 및 회귀 테스트', /^self\//);
  assert.equal(current.sha, GITHUB_SHA, '검증한 main SHA가 변경됐습니다.');
}
if (import.meta.main) await verifyPublication(api(process.env.GH_TOKEN), process.env);
