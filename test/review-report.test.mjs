import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { reviewBody } from '../src/review-report.ts';
import { run } from '../src/pipeline.ts';
import { project } from './fixtures.mjs';
import { validateReview } from '../src/model/models.mjs';

const finding = (level) => ({
  level,
  path: 'src/sum_test.mjs',
  line: 2,
  defect: '부호 오류',
  impact: '오답',
  evidence: '경계값',
  fix: '부호 확인',
});
const review = (status, verdict, ...levels) => ({
  status,
  verdict,
  summary: '독립 검토',
  findings: levels.map(finding),
});

test('판정과 차단 등급이 모순되면 승인하거나 보완하지 않는다', () => {
  for (const v of [
    review('pass', 'hold'),
    review('pass', 'approve', 'blocker'),
    review('pass', 'approve', 'operational'),
    review('changes_requested', 'minor', 'suggestion'),
    review('needs_human', 'approve'),
    review('changes_requested', 'major', 'operational'),
  ])
    assert.throws(() => validateReview(v));
  for (const v of [
    review('pass', 'approve', 'improvement'),
    review('changes_requested', 'major', 'blocker', 'suggestion'),
    review('needs_human', 'hold', 'operational'),
  ])
    assert.equal(validateReview(v), v);
});

test('비차단 지적은 정렬하고 PR과 요약에만 안전하게 표시한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const summary = join(local.dir, '.git', 'review-summary');
  const old = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = summary;
  t.after(() => {
    if (old === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = old;
    rmSync(summary, { force: true });
  });
  local.respond = (dev, result) => {
    if (dev) return result;
    const r = review('pass', 'approve', 'suggestion', 'improvement');
    r.findings[0].evidence = '@owner\n</details> ![x](https://example.org) #99';
    return r;
  };
  local.failAfter = 'report';
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'waiting_merge');
  assert.equal(local.modelCalls, 2);
  assert.equal(local.reports.length, 1);
  const body = local.reports[0].body;
  assert.match(body, /🟡 개선 권고.*🔵 선택적 제안/s);
  assert.match(body, /src\/sum_test.mjs:2/);
  assert.doesNotMatch(body, /@owner|<\/details>|https:\/\/example.org|#99|node --test/);
  assert.ok(readFileSync(summary, 'utf8').includes('🟡 개선 권고'));
  local.ci = 'failed';
  await run(rt, 'complete', hooks);
  assert.equal(local.reports.length, 1);
  assert.match(local.reports[0].body, /🔴 검증 실패.*필수 CI/);
});

test('운영 차단은 사람 확인으로 멈추고 승인과 자동 수정을 막는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = (dev, result) => (dev ? result : review('needs_human', 'hold', 'operational'));
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'review_blocked');
  assert.equal(s.reviewed, undefined);
  assert.equal(local.modelCalls, 2);
  assert.match(local.reports[0].body, /⚪ 판단 보류.*🟠 운영 차단/s);
});

test('댓글 쓰기가 실패해도 독립 리뷰와 필수 CI를 별도로 판정한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const call = rt.repo.call;
  rt.repo.call = async (path, method, body) => {
    if (path === '/issues/8/comments' && method === 'POST') throw new Error('denied');
    return call(path, method, body);
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'waiting_merge');
  assert.equal(s.reviewed, s.validated);
  assert.equal(local.reports.length, 0);
  local.ci = 'failed';
  await run(rt, 'complete', hooks);
  assert.equal(local.mergeCount, 0);
});

test('다른 후보의 리뷰나 CI를 재사용하지 않고 사용자 댓글을 덮어쓰지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const s = await run(rt, 'develop', hooks);
  const ctx = { s, config: local.c, observedCi: { proof: 'other', result: 'pass' } };
  assert.match(reviewBody(ctx), /⚪ 미확인.*필수 CI/);
  assert.equal(reviewBody({ ...ctx, s: { ...s, head: 'other' } }), undefined);
  assert.equal(reviewBody({ ...ctx, s: { ...s, base: 'other' } }), undefined);
  assert.equal(reviewBody({ ...ctx, s: { ...s, reviewReport: undefined } }), undefined);
  local.reports[0].user.login = 'maintainer';
  local.reports[0].id = 77;
  local.ci = 'waiting';
  await run(rt, 'complete', hooks);
  assert.equal(local.reports.length, 2);
  assert.match(local.reports[0].body, /⚪ 미확인.*필수 CI/);
  assert.match(local.reports[1].body, /진행 중.*필수 CI/);
});
