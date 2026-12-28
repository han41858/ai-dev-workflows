import test from 'node:test';
import assert from 'node:assert/strict';
import { rollout, render, observe, proposal, applied } from '../scripts/sync/rollout.ts';
const current = 'a'.repeat(40),
  target = 'b'.repeat(40),
  now = Date.parse('2026-01-03T00:00:00Z');
const metadata = { name: 'public-product', private: false, visibility: 'public' };
const old = { pin: current, target, schedule: true, events: false };
const row = () => rollout(1, metadata, old, true);
test('기본 브랜치 반영 전에는 PR 생성·대기 및 24시간 경과를 구분한다', () => {
  const r = row();
  proposal(r, { number: 31, created_at: '2026-01-02T00:00:00Z' }, true);
  assert.match(
    render([r], now - 1),
    /public-product.*미반영.*aaaaaaa.*bbbbbbb.*있음.*미설정.*생성.*23시간/,
  );
  assert.match(render([r], now), /장기 대기.*24시간/);
  applied(r);
  assert.match(render([r], now), /반영 완료.*bbbbbbb.*없음.*설정.*머지/);
  assert.match(
    render(
      [rollout(2, metadata, { ...old, pin: target, schedule: false, events: true }, false)],
      now,
    ),
    /반영 완료/,
  );
});
test('비공개와 조회 불가 행에서는 이름·PR 번호·오류 원문을 출력하지 않는다', async () => {
  const r = rollout(2, { name: 'secret', private: true }, old, true);
  await observe(
    async () => {
      throw Error('secret');
    },
    r,
    'secret',
    true,
  );
  proposal(r, { number: 76543, created_at: '2026-01-01T00:00:00Z' }, false);
  const text = render([r, rollout(3)], now);
  assert.match(text, /대상 2.*대기/);
  assert.match(text, /대상 3.*조회 불가/);
  assert.doesNotMatch(text, /secret|76543|aaaaaaa/);
});
test('미리보기에서 열린 PR과 대조 실행을 읽되 인계 성공으로 추정하지 않는다', async () => {
  const r = row();
  await observe(
    async (path, method = 'GET') => {
      assert.equal(method, 'GET');
      if (path.includes('/pulls?'))
        return [
          {
            number: 7,
            head: { repo: { full_name: 'han41858/public-product' }, ref: 'sync/common-' + current },
            created_at: '2026-01-02T22:00:00Z',
          },
        ];
      assert.match(path, /ai-reconcile.yml.*created=/);
      return {
        total_count: 3,
        workflow_runs: ['schedule', 'workflow_run', 'workflow_dispatch'].map((event) => ({
          event,
          conclusion: 'success',
        })),
      };
    },
    r,
    'public-product',
    true,
  );
  assert.match(render([r], now), /대기 #7.*2시간.*1 ㆍ 1 ㆍ 1.*미확인/);
});

test('현재 기본 브랜치의 자동 개발이 체크포인트를 수신한 경우만 실제 인계로 표시한다', async () => {
  for (const [sha, actor, step, want, trigger = 'github-actions[bot]', run_id = 7] of [
    [current, 'github-actions[bot]', 'success', true],
    [target, 'github-actions[bot]', 'success', false],
    [current, 'github-actions[bot]', 'success', false, undefined, 8],
    [current, 'github-actions[bot]', 'success', false, 'human'],
    [current, 'github-actions[bot]', 'success', false, null],
    [current, 'other', 'success', false],
    [current, 'github-actions[bot]', 'skipped', false],
  ]) {
    const r = rollout(
      1,
      metadata,
      { pin: current, target: current, schedule: false, events: true },
      false,
    );
    await observe(
      async (path) => {
        if (path.includes('ai-reconcile.yml'))
          return {
            total_count: 1,
            workflow_runs: [{ event: 'workflow_run', conclusion: 'success' }],
          };
        if (path.includes('ai-development.yml'))
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 7,
                run_attempt: 1,
                event: 'workflow_dispatch',
                actor: { login: actor },
                triggering_actor: trigger ? { login: trigger } : null,
                head_repository: { full_name: 'han41858/public-product' },
                head_branch: 'main',
                head_sha: sha,
                path: '.github/workflows/ai-development.yml',
              },
            ],
          };
        assert.match(path, /runs\/7\/attempts\/1\/jobs/);
        return {
          jobs: [
            {
              head_sha: current,
              run_id,
              run_attempt: 1,
              name: '개발 및 독립 리뷰',
              steps: [{ name: '자동 대조 인계 수신', conclusion: step }],
            },
          ],
        };
      },
      r,
      'public-product',
      false,
      { branch: 'main', sha: current },
    );
    assert.equal(render([r]).includes('수신 확인'), want);
  }
});
