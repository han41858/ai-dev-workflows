import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encode } from '../src/github/journal.ts';
import { recordReview, reviewBody } from '../src/review-report.ts';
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
    r.summary = 'password="demo secret text"';
    r.findings[1].defect = 'AKIA' + 'Z'.repeat(16);
    r.findings[1].fix = 'Authorization: Bearer demo-bearer';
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
  for (const output of [body, readFileSync(summary, 'utf8'), JSON.stringify(s.reviewReport)])
    assert.doesNotMatch(output, /demo secret|demo-bearer|AKIAZ/);
  local.ci = 'failed';
  await run(rt, 'complete', hooks);
  assert.equal(local.reports.length, 1);
  assert.match(local.reports[0].body, /🔴 검증 실패.*필수 CI/);
});

test('운영 차단은 사람 확인으로 멈추고 승인과 자동 수정을 막는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = (dev, result) =>
    dev ? result : review('needs_human', 'hold', 'blocker', 'operational');
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'review_blocked');
  assert.equal(s.reviewed, undefined);
  assert.equal(local.modelCalls, 2);
  assert.match(local.reports[0].body, /⚪ 판단 보류.*🟠 운영 차단/s);
  assert.doesNotMatch(
    JSON.stringify([local.reports, s.reviewReport]),
    /부호 오류|독립 검토|경계값/,
  );
});

test('보류 위치는 현재 후보의 허용 파일과 실제 줄만 표시한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = (dev, result) =>
    dev
      ? result
      : {
          ...review('needs_human', 'hold'),
          findings: [
            ['src/sum.mjs', 2],
            ['src/sum.mjs', 3],
            ['src/private.mjs', 1],
            ['AGENTS.md', 1],
            ['src/../AGENTS.md', 1],
          ].map(([path, line]) => ({ ...finding('operational'), path, line })),
        };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'review_blocked');
  assert.match(local.reports[0].body, /🟠 운영 차단.*`src\/sum.mjs:2`/);
  assert.match(local.reports[0].body, /담당자와 추적/);
  assert.doesNotMatch(
    JSON.stringify([local.reports, s.reviewReport]),
    /sum.mjs:3|private.mjs|AGENTS.md|부호 오류|경계값/,
  );
  assert.equal(s.reviewed, undefined);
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

test('리뷰 상한을 먼저 안내하고 일곱 번째 차단 지적을 버리거나 형식 교정으로 승인하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  let prompt;
  local.respond = (dev, result, body) => {
    if (dev) return result;
    prompt = body;
    return review('changes_requested', 'major', ...Array(6).fill('suggestion'), 'blocker');
  };
  const s = await run(rt, 'develop', hooks);
  assert.match(prompt, /최대 6건/);
  assert.match(prompt, /차단 지적을 우선/);
  assert.equal(s.reasonDetailCode, undefined);
  assert.match(s.reason, /6건/);
  assert.equal(s.reasonCode, 'review_blocked');
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reviewed, undefined);
  assert.equal(local.modelCalls, 2);
  assert.equal(local.mergeCount, 0);
});

test('한글 최대 길이 지적 6건과 최근 이력을 저장해도 서명 댓글에 여유가 남는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const s = await run(rt, 'develop', hooks);
  const r = review('changes_requested', 'major', ...Array(6).fill('blocker'));
  r.summary = '가'.repeat(900);
  for (const f of r.findings)
    for (const field of ['defect', 'path', 'fix', 'impact', 'evidence'])
      f[field] = '나'.repeat(350);
  validateReview(r);
  for (let i = 0; i < 5; i++) recordReview({ s }, r);
  assert.equal(s.reviewReport.history.length, 3);
  assert.equal(s.reviewReport.body.match(/🔴 머지 차단/g).length, 6);
  assert.ok(encode(s, rt.key).length < 65536 - 16384);
});

test('인증정보 검사는 줄 번호를 제외하고 경로 원문과 생략 사유를 구분한다', () => {
  const s = { base: 'a', head: 'b', pullNumber: 8, counts: {} };
  const r = review('pass', 'approve', 'suggestion');
  const f = r.findings[0];
  f.path = 'config/task-runner/ａ/secret_key';
  f.evidence = 'password: 필드 길이 검증이 빠졌습니다';
  recordReview({ s }, r);
  assert.ok(s.reviewReport.body.includes('config/task-runner/ａ/secret_key:2'));
  assert.match(s.reviewReport.body, /근거 · .*인증정보 형식 감지로 생략/);
  f.path = 'config/password=demo';
  recordReview({ s }, r);
  assert.doesNotMatch(s.reviewReport.body, /demo/);
});

test('전각·숨김 문자와 짧은 값도 검사하고 공개 이력에 인증정보를 남기지 않는다', () => {
  const s = { base: 'a', head: 'b', pullNumber: 8, counts: {} };
  const r = review('changes_requested', 'minor', 'blocker');
  for (const value of [
    'ｐassword＝demo',
    'pass\u200bword=x',
    'token: demo',
    'secret = demo',
    '-----BEGIN RSA PRIVATE KEY-----',
    'xoxb-demo',
    'AIza' + 'x'.repeat(35),
    'ｇｈｐ_demo',
  ]) {
    r.findings[0].defect = value;
    recordReview({ s }, r);
    assert.match(s.reviewReport.brief, /인증정보 형식 감지로 생략/);
    assert.ok(!JSON.stringify(s.reviewReport).includes(value));
  }
});
