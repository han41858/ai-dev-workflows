import test from 'node:test';
import assert from 'node:assert/strict';
import { checks } from '../scripts/sync/publish.ts';
import { diagnosis } from '../scripts/sync/summary.ts';
import { failure } from '../scripts/sync/diagnostics.ts';

for (const guidanceOnly of [false, true])
  test('검사 근거와 대기 구별 ' + (guidanceOnly ? '지침' : '엔진'), async () => {
    const p = {
      repo: 'private-secret',
      sha: 'head',
      ref: 'branch',
      base: 'base',
      branch: 'main',
      number: 1,
      guidanceOnly,
      changes: new Map([['AGENTS.md', '']]),
      ci: guidanceOnly ? undefined : { workflow: 'secret.yml', jobs: ['secret'] },
    };
    async function check(change = {}, missing = false, partial = false) {
      const ctx = {};
      const get = async (path) => {
        if (path.includes('rules/'))
          return [
            {
              type: 'required_status_checks',
              parameters: {
                required_status_checks: [{ integration_id: 15368, context: 'secret' }],
              },
            },
          ];
        if (path.includes('pulls/'))
          return {
            head: { sha: p.sha },
            base: { sha: p.base },
            state: 'open',
            created_at: '2026-01-01',
          };
        if (path.includes('/jobs'))
          return {
            total_count: missing ? 0 : 1,
            jobs: missing
              ? []
              : [
                  {
                    name: path.includes('/43/') ? '자동 개발 호환성' : 'secret',
                    run_attempt: 1,
                    head_sha: p.sha,
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
          };
        const compat = path.includes('ai-compatibility');
        return {
          total_count: partial ? 2 : 1,
          workflow_runs: [
            {
              id: compat ? 43 : 42,
              status: 'completed',
              conclusion: 'success',
              run_attempt: 1,
              head_sha: p.sha,
              head_branch: p.ref,
              event: 'pull_request',
              head_repository: { full_name: 'han41858/' + p.repo },
              path: '.github/workflows/' + (compat ? 'ai-compatibility.yml' : 'secret.yml'),
              created_at: '2026-01-02',
              pull_requests: [],
              ...change,
            },
          ],
        };
      };
      try {
        return [await checks(get, p, ctx), ctx];
      } catch (e) {
        return [diagnosis('checks', 9, failure(e), false, ctx), ctx];
      }
    }
    assert.equal((await check())[0], true);
    assert.deepEqual((await check({ status: 'in_progress' })).slice(0, 1), [false]);
    assert.equal((await check({ status: 'in_progress' }))[1].id, 42);
    for (const [change, match] of [
      [{ conclusion: 'failure' }, /ci-run.*검사 실패/],
      [{ conclusion: 'secret' }, /미확인/],
      [{ head_sha: 'old', conclusion: 'failure' }, /HEAD 불일치/],
      [{ head_branch: 'other' }, /브랜치 불일치/],
      [{ event: 'push' }, /이벤트 불일치/],
      [{ head_repository: null }, /저장소 미확인/],
      [{ path: 'secret' }, /워크플로 불일치/],
    ]) {
      const [line] = await check(change);
      assert.match(line, match);
      assert.match(line, /42/);
      assert.doesNotMatch(line, /secret/);
    }
    assert.match((await check({}, true))[0], /ci-jobs.*필수 작업 누락/);
    if (guidanceOnly) assert.match((await check({}, false, true))[0], /목록 불완전/);
    assert.match(diagnosis('checks', 11, { code: 'stopped' }, true), /미검사/);
  });

test('부분 머지와 미검사, 공개 대상과 비공개 대상을 한 요약에서 구분한다', async () => {
  const { rollout, applied, render } = await import('../scripts/sync/rollout.ts');
  const a = rollout(1, { name: 'visible', private: false, visibility: 'public' }, undefined, true);
  const b = rollout(2, { name: 'secret', private: true, visibility: 'private' }, undefined, true);
  a.runs = ['제품 CI #42', '자동 개발 호환성 #43'];
  applied(a);
  const summary =
    render([a, b]) + diagnosis('checks', 2, { code: 'stopped' }, true, { label: b.label });
  assert.match(summary, /visible.*반영 완료.*머지.*제품 CI #42.*호환성 #43/);
  assert.match(summary, /대상 2.*미검사.*stopped/);
  assert.doesNotMatch(summary, /secret/);
});
