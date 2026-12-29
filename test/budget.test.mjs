import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { charge, chargeRepair, parsePolicy } from '../src/policy.ts';
import { display } from '../src/github/journal.ts';
import { run } from './v2-pipeline.ts';
import { fixture } from './v3-fixture.mjs';
import { project, readConfig } from './fixtures.mjs';

const limits = {
  ...parsePolicy(readConfig('automatic')).limits,
  requests: 10,
  repairs: 3,
  stageRepairs: 2,
  attempts: 2,
  refreshes: 2,
};
const halted = (action) => {
  try {
    action();
  } catch (error) {
    return error;
  }
  assert.fail('한도 소진으로 중단돼야 합니다.');
};

test('소진된 한도는 항목, 단계, 사용량과 상한, 잔여량을 알린다', () => {
  const s = { phase: 'review', counts: { requests: 10 } };
  const error = halted(() => charge(s, 'requests', limits.requests));
  assert.equal(error.code, 'budget_exhausted');
  assert.match(
    error.message,
    /^모델 요청 10\/10회를 모두 사용했습니다\(잔여 0회\) · 단계 review\./,
  );
  assert.match(error.message, /횟수 한도이며 토큰·비용 한도가 아닙니다/);
  assert.deepEqual([error.budget, error.limit, error.size], ['requests', 10, 10]);
  assert.equal(s.counts.requests, 10);
  assert.match(
    halted(() => charge({ counts: { development_runs: 2 } }, 'development_runs', 2)).message,
    /^기본 개발 실행 2\/2회를 모두 사용했습니다\(잔여 0회\)\./,
  );
});

test('단계별 한도만 소진하면 그 단계를 알리고 다른 횟수를 차감하지 않는다', () => {
  const s = { phase: 'validation', counts: { requests: 3, repairs: 2, check_test: 2 } };
  const error = halted(() => chargeRepair(s, limits, 'check_test'));
  assert.match(error.message, /^보완을 시작하지 않았습니다 · 단계 validation\./);
  assert.match(error.message, /단계별 보완\(test\) 2\/2회를 모두 사용했습니다\(잔여 0회\)/);
  assert.doesNotMatch(error.message.split(' 사용 내역')[0], /전체 보완|모델 요청/);
  assert.match(error.message, /사용 내역 · 전체 보완 2\/3회/);
  assert.deepEqual([error.budget, error.limit, error.size], ['stage_repairs', 2, 2]);
  assert.deepEqual(s.counts, { requests: 3, repairs: 2, check_test: 2 });
});

test('전체 보완 한도 소진은 단계별 한도와 구분하고 단계 횟수를 올리지 않는다', () => {
  const s = { phase: 'validation', counts: { requests: 3, repairs: 3, check_test: 1 } };
  const error = halted(() => chargeRepair(s, limits, 'check_test'));
  assert.match(error.message, /전체 보완 3\/3회를 모두 사용했습니다\(잔여 0회\)/);
  assert.doesNotMatch(error.message.split(' 사용 내역')[0], /단계별 보완/);
  assert.deepEqual([error.budget, error.limit, error.size], ['repairs', 3, 3]);
  assert.deepEqual(s.counts, { requests: 3, repairs: 3, check_test: 1 });
  const review = { phase: 'review', counts: { requests: 3, repairs: 3 } };
  assert.match(
    halted(() => chargeRepair(review, limits)).message,
    /^보완을 시작하지 않았습니다 · 단계 review\. 전체 보완 3\/3회/,
  );
});

test('보완과 이후 필수 리뷰에 쓸 모델 요청이 모자라면 차감 없이 이유를 알린다', () => {
  const s = { phase: 'validation', counts: { requests: 9, repairs: 1, check_test: 1 } };
  const error = halted(() => chargeRepair(s, limits, 'check_test'));
  assert.match(
    error.message,
    /모델 요청 9\/10회 사용으로 1회가 남아, 보완 요청과 이후 필수 독립 리뷰에 필요한 최소 2회에 못 미칩니다/,
  );
  assert.match(
    error.message,
    /이슈를 나누어 새로 승인하거나 현재 후보를 직접 확인하세요\. 승인된 이슈의 제목과 본문은 고치지 마세요\.$/,
  );
  assert.deepEqual([error.budget, error.limit, error.size], ['requests', 10, 9]);
  assert.deepEqual(s.counts, { requests: 9, repairs: 1, check_test: 1 });
});

test('마지막 1회는 허용하고 표시된 잔여량과 실제 허용 여부가 일치한다', () => {
  const s = {
    repo: 'o/r',
    issue: 7,
    runId: 1,
    attempt: 1,
    status: 'developing',
    phase: 'validation',
    counts: { requests: 8, development_runs: 1, repairs: 2, check_test: 1 },
  };
  assert.match(
    display(s, limits),
    /요청 8\/10회 · 개발 실행 1\/2회 · 기준 갱신 0\/2회 · 토큰 관측 0\/8건/,
  );
  assert.equal(display(s, limits).match(/보완 2\/3회/g)?.length, 1);
  assert.match(display(s, limits), /전체 보완 2\/3회 · 단계별 보완 최대 1\/2회/);
  chargeRepair(s, limits, 'check_test');
  assert.deepEqual(s.counts, { requests: 8, development_runs: 1, repairs: 3, check_test: 2 });
  assert.match(display(s, limits), /보완 3\/3회 · 단계별 보완 최대 2\/2회/);
  // The state survives re-entry as JSON. Nothing resets and nothing is charged twice.
  const resumed = JSON.parse(JSON.stringify(s));
  const error = halted(() => chargeRepair(resumed, limits, 'check_test'));
  assert.match(error.message, /단계별 보완\(test\) 2\/2회.*전체 보완 3\/3회/);
  assert.deepEqual(resumed.counts, s.counts);
  // Without limits the line keeps the plain counts.
  assert.match(display(s), /요청 8회 · 기준 갱신 0회/);
  assert.match(display(s), /전체 보완 3회 · 리뷰 반영 1회/);
});

test('설정의 단계 이름은 마크업 없이 표시하고 로그에는 고정 분류만 남긴다', () => {
  const key = 'check_<b>@x [y](z)`';
  const error = halted(() => chargeRepair({ counts: { [key]: 2 } }, limits, key));
  assert.match(error.message, /단계별 보완\(bx yz\) 2\/2회/);
  assert.equal(error.budget, 'stage_repairs');
});

test('검사 보완 한도 소진을 상태 댓글, 실행 요약, 로그에 남기고 재개해도 유지한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.stageRepairs = 1;
  rt.config.limits.attempts = 2;
  const log = t.mock.method(console, 'error', () => {});
  const path = join(local.dir, '.git', 'budget-summary');
  const old = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = path;
  t.after(() => {
    if (old === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = old;
  });
  // The candidate fails the test stage and the baseline passes it.
  let checks = 0;
  hooks.runner = (_dir, _image, step) => ({
    ok: step.name !== 'test' || ++checks % 2 === 0,
    diagnosis: 'test exit 1',
  });
  let s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.equal(s.phase, 'validation');
  assert.match(s.reason, /단계별 보완\(test\) 1\/1회를 모두 사용했습니다\(잔여 0회\)/);
  assert.deepEqual([s.counts.check_test, s.counts.repairs, s.counts.requests], [1, 1, 2]);
  for (const text of [local.comment.body, readFileSync(path, 'utf8')]) {
    assert.ok(text.includes(s.reason));
    assert.match(text, /보완 1\/\d+회 · 단계별 보완 최대 1\/1회/);
  }
  const logs = log.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  assert.match(logs, /"event":"automation_halt".*"budget":"stage_repairs","limit":1,"size":1/);
  assert.equal(local.prCount, 0);

  // Re-entry charges one more development run and nothing else before the next request.
  rt.runId++;
  rt.resume = true;
  s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.deepEqual(
    [s.counts.development_runs, s.counts.check_test, s.counts.repairs, s.counts.requests],
    [2, 1, 1, 3],
  );
  // The run limit itself is reported the same way, with every count unchanged.
  rt.runId++;
  s = await run(rt, 'develop', hooks);
  assert.match(s.reason, /^기본 개발 실행 2\/2회를 모두 사용했습니다\(잔여 0회\)/);
  assert.deepEqual(
    [s.counts.development_runs, s.counts.check_test, s.counts.repairs, s.counts.requests],
    [2, 1, 1, 3],
  );
  assert.equal(local.modelCalls, 3);
  assert.match(local.comment.body, /개발 실행 2\/2회/);
});

test('모델 요청이 모자라면 보완 요청을 보내지 않고 누적값을 유지한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.requests = 2;
  let checks = 0;
  hooks.runner = (_dir, _image, step) => ({
    ok: step.name !== 'test' || ++checks % 2 === 0,
    diagnosis: 'test exit 1',
  });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.match(s.reason, /^보완을 시작하지 않았습니다 · 단계 validation\./);
  assert.match(s.reason, /모델 요청 1\/2회 사용으로 1회가 남아/);
  assert.equal(local.modelCalls, 1);
  assert.deepEqual(
    [s.counts.requests, s.counts.repairs, s.counts.check_test],
    [1, undefined, undefined],
  );
  assert.equal(s.lastRepair, undefined);
  assert.equal(local.prCount, 0);
});

test('CI 보완은 보완 요청과 이후 리뷰에 쓸 요청이 남아 있을 때만 안내하고 시작한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.requests = 3;
  await run(rt, 'develop', hooks);
  local.ci = 'failed';
  const s = await run(rt, 'complete', hooks);
  assert.equal(s.status, 'ci_failed');
  assert.equal(s.counts.requests, 2);
  assert.doesNotMatch(local.comment.body, /manual_ci_attempt/);
  const before = local.comment.body;
  await assert.rejects(
    run(
      { ...rt, resume: true, runId: 125, ciAttempt: '42/1', note: '실패 요약' },
      'develop',
      hooks,
    ),
    { code: 'ci_candidate', message: /남은 모델 요청 1회로는 .* 최소 2회를 채울 수 없습니다/ },
  );
  assert.equal(local.comment.body, before);
  assert.equal(local.modelCalls, 2);
});

test('두 예제 모두 병렬 검토를 포함한 개발 및 네 차례 보완 비용을 감당한다', () => {
  for (const name of ['manual', 'automatic']) {
    const l = parsePolicy(readConfig(name)).limits;
    assert(l.requests >= 5 * (l.turns + 2 * l.reviewTurns));
    assert(l.repairs >= 6 && l.stageRepairs >= 3);
  }
});

test('D03 보완 차감 내역은 모델 요청 및 수동 CI와 별개다', () => {
  const s = {
    counts: {
      requests: 51,
      repairs: 6,
      check_test: 1,
      anchor: 1,
      step_revision: 13,
      step_second_review: 5,
    },
    phase: 'validation',
  };
  const l = { ...limits, requests: 160, repairs: 6 };
  for (const msg of [display(s, l), halted(() => chargeRepair(s, l)).message]) {
    assert.match(
      msg,
      /전체 보완 6\/6회.*리뷰 반영 4회.*로컬 검사 보완 1회.*test 1회.*anchor 1회.*기존 전체 차감 1회.*수동 CI 보완 0\/1회/,
    );
  }
  assert.match(display({ counts: { repairs: 3 } }, l), /리뷰 반영 미확인/);
});
test('실행 요약은 같은 체크포인트를 다시 읽어도 차감 횟수만 표시한다', async () => {
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const trace = new EngineTrace(1, 1);
  trace.limits = limits;
  const s = { counts: { manual_ci: 1, requests: 2, step_revision: 7, step_second_review: 5 } };
  chargeRepair(s, limits);
  chargeRepair(s, limits, 'anchor');
  chargeRepair(s, limits, 'check_unit');
  const record = { usage: s.counts, execution: { status: 'developing' }, interruptions: [] };
  trace.observe(record);
  const first = trace.summary();
  trace.observe(structuredClone(record));
  assert.equal(trace.summary(), first);
  assert.match(
    first,
    /전체 보완 2\/3회.*리뷰 반영 1회.*로컬 검사 보완 1회.*unit 1회.*anchor 1회.*전체 제외 1회.*수동 CI 보완 1\/1회/,
  );
});

test('D03에서 편집 위치 보완 후에도 여섯 번째 전체 보완을 시작한다', () => {
  const l = { ...limits, requests: 160, repairs: 6, stageRepairs: 3 };
  const s = { counts: { requests: 50 }, models: { profile: 'balanced' } };
  for (const stage of [undefined, 'check_public', undefined, 'check_public', 'anchor', undefined])
    chargeRepair(s, l, stage);
  assert.match(
    display(s, l),
    /전체 보완 5\/6회.*단계별 보완 최대 2\/3회.*리뷰 반영 3회.*로컬 검사 보완 2회.*anchor 1회.*전체 제외 1회/,
  );
  const resumed = JSON.parse(JSON.stringify(s));
  chargeRepair(resumed, l);
  assert.match(display(resumed, l), /전체 보완 6\/6회.*리뷰 반영 4회/);
  assert.equal(halted(() => chargeRepair(resumed, l)).budget, 'repairs');
});

test('구형 편집 위치 차감을 보존하고 새 보완은 단계 한도만 사용한다', () => {
  const s = { counts: { anchor: 1, repairs: 3, check_test: 1, review_repairs: 1 } };
  chargeRepair(s, limits, 'anchor');
  const saved = structuredClone(s);
  const error = halted(() => chargeRepair(s, limits, 'anchor'));
  assert.deepEqual(s, saved);
  assert.deepEqual([error.budget, error.limit, error.size], ['stage_repairs', 2, 2]);
  assert.match(error.message, /편집 위치 보완 2\/2회/);
  assert.doesNotMatch(error.message.split(' 사용 내역')[0], /전체 보완/);
  for (const text of [display(s, limits), error.message])
    assert.match(
      text,
      /전체 보완 3\/3회.*단계별 보완 최대 2\/2회.*리뷰 반영 1회.*로컬 검사 보완 1회.*anchor 2회.*기존 전체 차감 1회.*전체 제외 1회/,
    );
  const inconsistent = { counts: { anchor: 1, repairs: 0 } };
  chargeRepair(inconsistent, limits, 'anchor');
  chargeRepair(inconsistent, limits);
  assert.match(
    display(inconsistent, limits),
    /리뷰 반영 미확인.*로컬 검사 보완 미확인.*anchor 2회.*미확인/,
  );
});

test('편집 위치 보완도 재리뷰 요청이 부족하면 차감하지 않는다', () => {
  for (const [profile, requests] of [
    ['balanced', 9],
    ['quality', 8],
  ]) {
    const s = { counts: { requests }, models: { profile } };
    const error = halted(() => chargeRepair(s, limits, 'anchor'));
    assert.equal(error.budget, 'requests');
    assert.deepEqual(s.counts, { requests });
  }
});

test('편집 위치 한도 중단과 재개 시 서명 기록의 전체 보완은 그대로다', async (t) => {
  const f = fixture(t);
  f.rt.config.limits.stageRepairs = 1;
  f.rt.config.limits.attempts = 2;
  f.local.respond = (dev, result) => {
    if (dev) result.edits[0].before = 'missing anchor';
    return result;
  };
  t.mock.method(console, 'error', () => {});
  await f.run();
  for (const requests of [2, 3]) {
    if (requests === 3) await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 });
    const c = await f.read();
    assert.equal(c.execution.reasonCode, 'budget_exhausted');
    assert.equal(c.usage.requests, requests);
    assert.equal(c.usage.anchor, 1);
    assert.equal(c.usage.repairs ?? 0, 0);
    assert.match(f.local.comment.body, /anchor 1회.*전체 제외 1회/);
    assert.equal(f.local.prCount, 0);
  }
});

test('진전 추가분은 리뷰에만 1회 사용하고 재개·병렬 요청 부족 시 중복 차감하지 않는다', () => {
  const cap = { ...limits, progressRepairs: 1 };
  const s = {
    models: { profile: 'quality' },
    counts: { requests: 8, repairs: 3, review_repairs: 3 },
  };
  for (const [stage, progress] of [
    [undefined, false],
    ['check_test', true],
    [undefined, true],
  ]) {
    assert.throws(() => chargeRepair(s, cap, stage, progress), { code: 'budget_exhausted' });
    assert.equal(s.counts.repairs, 3);
  }
  const enough = { ...cap, requests: 11 };
  chargeRepair(s, enough, undefined, true);
  assert.equal(s.counts.progress_repairs, 1);
  assert.equal(s.counts.repairs, 4);
  const resumed = structuredClone(s);
  assert.throws(() => chargeRepair(resumed, enough, undefined, true), { code: 'budget_exhausted' });
  assert.deepEqual(resumed, s);
  chargeRepair(resumed, enough, 'anchor');
  assert.equal(resumed.counts.repairs, 4);
});

test('인증된 이전 지적 행 변경과 구체적 해결 설명이 모두 필요하다', async () => {
  const { resolvedBeforeNew } = await import('../src/review-comparison.ts');
  const old = { head: 'old', items: [{ path: 'file', line: 1, defect: '결함' }] };
  const read = (ref) => (ref === 'old' ? 'broken\nother' : 'fixed\nother');
  const fresh = {
    impact: '결과',
    fix: '교정',
    path: 'file',
    line: 2,
    evidence: 'other',
    defect: '새 결함',
  };
  const summary = '[R1:resolved] 음수 검사를 추가해 잘못된 값이 거절됩니다.';
  const check = (notes, patch = {}, lookup = read) =>
    resolvedBeforeNew(old, 'new', [{ ...fresh, ...patch }], notes, lookup);
  assert.equal(check([summary]), true);
  // Moving the old line into another file and rewording the defect is ambiguous.
  assert.equal(
    check([summary], { path: 'other', line: 1, defect: '다른 표현' }, (ref, p) =>
      p === 'other' ? 'broken' : read(ref),
    ),
    false,
  );
  for (const notes of [[''], [summary, '설명 없음'], ['[R1:partial] 일부 해결'], ['[R1:resolved]']])
    assert.equal(check(notes), false);
  assert.equal(check([summary], { line: 1, defect: '표현 변경' }), false);
  assert.equal(check([summary], { evidence: '[R1:partial] 부분 해결' }), false);
  assert.equal(
    check([summary], {}, () => read('old')),
    false,
  );
});

test('선택 추가 한도의 설정 범위와 CI·로컬·리뷰 집계', async () => {
  const c = JSON.parse(readConfig('manual'));
  delete c.limits.progressRepairs;
  assert.equal(parsePolicy(JSON.stringify(c)).limits.progressRepairs, undefined);
  for (const n of [-1, 3, 1.5, '1', null]) {
    c.limits.progressRepairs = n;
    assert.throws(() => parsePolicy(JSON.stringify(c)), { code: 'budget' });
  }
  const { repairSummary } = await import('../src/policy.ts');
  const s = { counts: {} },
    cap = { ...limits, progressRepairs: 1 };
  for (const stage of ['ci', 'check_authored', undefined]) chargeRepair(s, cap, stage);
  assert.throws(() => chargeRepair(s, cap), { budget: 'progress_unconfirmed' });
  chargeRepair(s, cap, undefined, true);
  assert.match(
    repairSummary(s.counts, cap),
    /기본 3\/3회.*진전 추가 1\/1회.*CI 보완 1\/2회.*리뷰 반영 2회.*로컬 검사 보완 1회/,
  );
});
