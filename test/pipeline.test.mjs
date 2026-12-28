import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDevelopment, validateReview } from '../src/model/models.mjs';
import { run } from './v2-pipeline.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decode, encode } from './v2-journal.ts';
import { project } from './fixtures.mjs';

for (const name of ['manual', 'automatic']) {
  test(name + ' · 실제 Git 게시, 재진입, 교차 리뷰, 머지와 종료', async (t) => {
    const { local: l, rt, hooks } = project(t, name);
    l.failAfter = 'pr';
    let state = await run(rt, 'develop', hooks);
    assert.equal(state.status, 'waiting_merge');
    assert.equal(l.modelCalls, 2);
    assert.match(l.reports[0].body, /⚪ 미확인.*필수 CI/);
    assert.equal(l.pr.draft, false);
    assert.match(l.git('show', 'ai/issue-7:src/sum.mjs'), /subtract/);
    l.ci = 'waiting';
    assert.equal((await run(rt, 'complete', hooks)).status, 'waiting_ci');
    rt.runId++;
    assert.equal((await run(rt, 'develop', hooks)).head, state.head);
    assert.equal(l.modelCalls, 2);
    l.ci = 'pass';
    if (name === 'manual') {
      const manual = await run(rt, 'complete', hooks);
      assert.equal(manual.reasonCode, 'manual_merge');
      assert.equal(l.mergeCount, 0);
      await rt.repo.call('/pulls/8/merge', 'PUT', { sha: state.head });
      l.failAfter = 'close';
    } else l.failAfter = 'merge';
    const done = await run(rt, 'complete', hooks);
    assert.equal(done.status, 'completed');
    assert.equal(l.reports.length, 1);
    assert.match(l.reports[0].body, /🟢 검증 통과.*필수 CI/);
    assert.equal(l.prCount, 1);
    assert.equal(l.mergeCount, 1);
    assert.equal(l.closeCount, 1);
    assert.equal(l.issue.state_reason, 'completed');
    assert.equal(decode(l.comment.body, rt.config.repository, 7, rt.key).status, 'completed');
    assert.equal(await run(rt, 'develop', hooks), undefined);
  });
}
test('대기 중에는 기준을 유지하고 머지 차례에만 새 HEAD를 재검증한다', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  const old = await run(rt, 'develop', hooks);
  l.advance();
  assert.equal((await run(rt, 'develop', hooks)).base, old.base);
  const fresh = await run(rt, 'complete', hooks);
  assert.equal(fresh.status, 'waiting_ci');
  assert.notEqual(fresh.head, old.head);
  assert.equal(l.modelCalls, 3);
  assert.equal(l.prCount, 1);
  assert.equal(l.mergeCount, 0);
  assert.equal(fresh.reviewed, fresh.validated);
  assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
});
for (const [after, expected, pauses] of [
  [['unknown', 'unknown', 'pass'], 'completed', 2],
  [['unknown', 'unknown', 'unknown', 'unknown'], 'merge_ci', 3],
  [['failed'], 'merge_ci', 0],
  [['waiting'], 'merge_ci', 0],
]) {
  test(
    '머지 직후 CI 판정 ' + after.join('→') + ' · 확인 불가만 제한적으로 다시 조회',
    async (t) => {
      const { local: l, rt, hooks } = project(t, 'automatic');
      assert.equal((await run(rt, 'develop', hooks)).status, 'waiting_merge');
      const waits = [];
      const queue = [...after];
      rt.repo.ci = async () => (l.mergeCount ? (queue.shift() ?? after.at(-1)) : 'pass');
      const done = await run(rt, 'complete', { ...hooks, pause: async (ms) => waits.push(ms) });
      assert.equal(l.mergeCount, 1);
      assert.deepEqual(waits, Array(pauses).fill(5000));
      if (expected === 'completed') {
        assert.equal(done.status, 'completed');
        assert.equal(l.closeCount, 1);
      } else {
        assert.equal(done.status, 'needs_human');
        assert.equal(done.reasonCode, 'merge_ci');
        assert.equal(l.closeCount, 0);
      }
    },
  );
}
test('사람 확인 상태에서 늦은 CI 성공이 작업을 재개하지 않는다', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  l.failAfter = 'comment';
  hooks.runner = (_dir, _image, stage) => ({ ok: stage.name === 'format', diagnosis: 'failed' });
  const logs = t.mock.method(console, 'error', () => {});
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'baseline_failed');
  const halts = logs.mock.calls
    .map((call) => JSON.parse(call.arguments[0]))
    .filter((line) => line.event === 'automation_halt');
  assert.deepEqual(halts, [
    {
      event: 'automation_halt',
      stage: 'develop',
      phase: s.phase,
      issue: s.issue,
      status: 'needs_human',
      code: 'baseline_failed',
    },
  ]);
  logs.mock.restore();
  assert.equal(l.prCount, 0);
  assert.equal(await run(rt, 'complete', hooks), undefined);
  assert.equal(l.modelCalls, 1);
});
test('머지 차례에 수동 머지 전환, 이어서 중단', async (t) => {
  const { local: l, rt, hooks } = project(t, 'automatic');
  await run(rt, 'develop', hooks);
  l.issue.labels.push({ name: 'ai:manual-merge' });
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  l.issue.labels.push({ name: 'ai:stop' });
  assert.equal((await run(rt, 'complete', hooks)).status, 'stopped');
  assert.equal(l.mergeCount, 0);
});

test('검증된 후보의 단계별 증거를 리뷰어에게만 제공한다', async (t) => {
  const { rt, hooks } = project(t, 'automatic');
  const requests = [];
  const request = hooks.request;
  hooks.request = async (url, opts) => {
    requests.push(JSON.stringify(JSON.parse(opts.body)).replaceAll('\\', ''));
    return request(url, opts);
  };
  const s = await run(rt, 'develop', hooks);
  assert.doesNotMatch(requests[0], /candidateValidation/);
  for (const value of ['candidateValidation', s.base, s.head, 'node --test', 'passed'])
    assert.ok(requests[1].includes(value), value);
});

test('소진된 실행의 독립 리뷰는 서명된 동일 후보에만 한 번 더 허용한다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  rt.config.limits.attempts = 1;
  local.respond = (dev, result) =>
    dev ? result : { status: 'needs_human', verdict: 'hold', summary: '확인 요청', findings: [] };
  const blocked = await run(rt, 'develop', hooks);
  assert.equal(commonState(local).resumable, true);
  assert.match(local.comment.body, /review_head/);
  assert.equal(blocked.reasonCode, 'review_blocked');
  assert.equal(blocked.phase, 'review');
  assert.equal(blocked.reason, '리뷰어가 사람 확인을 요청했습니다.');
  assert.equal(blocked.reasonDetailCode, 'human_decision');
  assert.equal(decode(local.comment.body, rt.config.repository, 7, rt.key).reason, blocked.reason);
  // Previously signed checkpoints have no detail and may carry the old summary.
  local.comment.body = encode(
    {
      ...blocked,
      reasonDetailCode: undefined,
      reason: blocked.reason + ' OLD_PRIVATE',
      reviewReport: {
        ...blocked.reviewReport,
        structuredHolds: undefined,
        body: blocked.reviewReport.body + ' OLD_PRIVATE',
        brief: blocked.reviewReport.brief + ' OLD_PRIVATE',
      },
    },
    rt.key,
  );
  const retry = { ...rt, runId: 124, resume: true, reviewHead: blocked.head };
  await assert.rejects(run({ ...retry, resume: false }, 'develop', hooks), {
    code: 'manual_input',
  });
  await assert.rejects(run({ ...retry, reviewHead: '0'.repeat(40) }, 'develop', hooks), {
    code: 'review_candidate',
  });
  assert.equal(local.modelCalls, 2);
  const limit = rt.config.limits.requests;
  rt.config.limits.requests = blocked.counts.requests;
  const before = local.comment.body;
  await assert.rejects(run(retry, 'develop', hooks), { code: 'review_candidate' });
  assert.equal(local.comment.body, before);
  rt.config.limits.requests = limit;
  local.respond = undefined;
  const s = await run(retry, 'develop', hooks);
  assert.equal(s.reviewed, blocked.validated);
  assert.equal(s.reason, undefined);
  assert.equal(s.reasonDetailCode, undefined);
  assert.doesNotMatch(
    JSON.stringify([decode(local.comment.body, rt.config.repository, 7, rt.key), local.reports]),
    /OLD_PRIVATE/,
  );
  assert.equal(s.counts.development_runs, 1);
  assert.equal(s.counts.manual_review, 1);
  assert.equal(s.counts.requests, 3);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  assert.equal(local.mergeCount, 0);
});

test('CI 실패 시도 대조, 개발 메모 격리, 수정 후 새 HEAD 검증과 재리뷰', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  const first = await run(rt, 'develop', hooks);
  local.ci = 'failed';
  assert.equal((await run(rt, 'complete', hooks)).status, 'ci_failed');
  assert.equal(commonState(local).resumable, true);
  assert.match(local.comment.body, /manual_ci_attempt/);
  const retry = { ...rt, resume: true, runId: 125, ciAttempt: '42/2', note: 'operator-example' };
  let attempt = 1;
  rt.repo.ciRun = async (c, sha, pr) => {
    assert.equal(sha, first.head);
    assert.equal(pr, 8);
    return { id: 42, run_attempt: attempt, status: 'completed', conclusion: 'failure' };
  };
  await assert.rejects(run(retry, 'develop', hooks), { code: 'ci_attempt' });
  const list = rt.repo.list;
  rt.repo.list = async (path, ...args) =>
    path === '/actions/runs/43/attempts/1/jobs'
      ? []
      : path === '/actions/runs/42/attempts/2/jobs'
        ? ['failure', 'success'].map((conclusion, i) => ({
            name: 'CI-job-' + i,
            conclusion,
            head_sha: first.head,
            run_attempt: 2,
            steps: [
              { name: 'compile', conclusion: 'failure' },
              { name: 'ignored', conclusion: 'success' },
            ],
          }))
        : list(path, ...args);
  attempt = 2;
  local.respond = (dev, result, body) => {
    assert.equal(body.includes(retry.note), dev);
    if (dev) {
      assert.equal(decode(local.comment.body, rt.config.repository, 7, rt.key).phase, 'ci_repair');
      assert.match(body, /failedCI/);
      assert.match(body, /CI-job-0/);
      assert.match(body, /compile/);
      assert.doesNotMatch(body, /CI-job-1|ignored/);
      result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    }
    return result;
  };
  const fixed = await run(retry, 'develop', hooks);
  assert.equal(fixed.status, 'waiting_merge');
  assert.notEqual(fixed.head, first.head);
  assert.equal(fixed.reviewed, fixed.base + ':' + fixed.head);
  assert.equal(fixed.counts.manual_ci, 1);
  assert.equal(fixed.lastNote.runId, 125);
  assert.match(local.comment.body, /개발 메모/);
  assert.doesNotMatch(local.comment.body, /operator-example/);
  assert.equal(fixed.counts.requests, 4);
  assert.equal(local.mergeCount, 0);
  assert.equal((await run(rt, 'complete', hooks)).status, 'ci_failed');
  rt.repo.ciRun = async () => ({
    id: 43,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
  });
  assert.equal(
    (await run({ ...retry, ciAttempt: '43/1' }, 'develop', hooks)).reasonCode,
    'budget_exhausted',
  );
  assert.equal(local.modelCalls, 4);
});

test('검사 통과 뒤에도 변경 요청이 있으면 수정하고 새 후보를 다시 리뷰한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  let reviews = 0;
  local.respond = (dev, result, body) => {
    if (dev && reviews) {
      assert.match(body, /괄호 누락/);
      assert.doesNotMatch(body, /선택적 리팩터링/);
    }
    if (dev && reviews)
      result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    if (!dev) {
      assert.match(body, /candidateValidation/);
      if (++reviews === 1)
        return {
          status: 'changes_requested',
          verdict: 'minor',
          summary: '수정 요청',
          findings: [
            {
              path: 'src/sum.mjs',
              line: 2,
              level: 'blocker',
              defect: '괄호 누락',
              impact: '가독성',
              evidence: '식 확인',
              fix: '괄호 추가',
            },
            {
              path: 'src/sum.mjs',
              line: 2,
              level: 'suggestion',
              defect: '선택적 리팩터링',
              impact: '유지보수',
              evidence: '식 확인',
              fix: '추출',
            },
          ],
        };
    }
    return result;
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(reviews, 2);
  assert.equal(local.reports.length, 1);
  assert.match(local.reports[0].body, /🟢 현재 상태로 머지 권고.*<details>.*괄호 누락/s);
  assert.ok(local.reports[0].body.includes(s.head));
  assert.equal(local.modelCalls, 4);
  assert.equal(s.counts.repairs, 1);
  assert.equal(s.reviewed, s.base + ':' + s.head);
});

test('추가 수정 도중 CI가 다시 실행되면 수정한 트리를 게시하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  const s = await run(rt, 'develop', hooks);
  local.ci = 'failed';
  await run(rt, 'complete', hooks);
  const list = rt.repo.list;
  rt.repo.list = async (path, ...args) => (path.endsWith('/jobs') ? [] : list(path, ...args));
  let attempt = 1;
  rt.repo.ciRun = async () => ({
    id: 42,
    run_attempt: attempt,
    status: 'completed',
    conclusion: 'failure',
  });
  local.respond = (dev, result) => {
    attempt++;
    result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
    return result;
  };
  await assert.rejects(run({ ...rt, resume: true, ciAttempt: '42/1' }, 'develop', hooks), {
    code: 'ci_candidate',
  });
  const rejected = await run(
    { ...rt, resume: true, ciAttempt: '42/1', note: '실패 요약' },
    'develop',
    hooks,
  );
  assert.equal(rejected.reasonCode, 'ci_attempt');
  assert.equal(local.git('rev-parse', 'ai/issue-7'), s.head);
  assert.equal(rejected.counts.manual_ci, 1);
});

for (const [phase, code, detail, message] of [
  [
    'development',
    'developer_blocked',
    'edit_scope',
    '모델이 허용된 편집 범위 밖의 변경이 필요하다고 판단했습니다.',
  ],
  ['review', 'review_blocked', 'insufficient_evidence', '검증 근거가 부족합니다.'],
]) {
  test(phase + ' · 보류 사유는 허용된 코드와 고정 문구만 공개한다', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    const log = t.mock.method(console, 'error', () => {});
    const path = join(local.dir, '.git', 'hold-summary');
    const old = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = path;
    t.after(() => {
      if (old === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = old;
    });
    const hold = {
      status: 'needs_human',
      reasonDetailCode: detail,
      summary: '비공개 계약서 내용 ZQ7945 https://private.invalid ghp_example',
    };
    local.respond = (dev, result) =>
      dev
        ? phase === 'development'
          ? { ...hold, title: '', edits: [] }
          : result
        : { ...hold, verdict: 'hold', findings: [] };
    const s = await run(rt, 'develop', hooks);
    const raw = local.comment.body.match(/-ai-state:([A-Za-z0-9+/=]+) -->/)[1];
    const data = JSON.parse(Buffer.from(raw, 'base64'));
    for (const state of [
      s,
      data.common,
      decode(local.comment.body, rt.config.repository, 7, rt.key),
    ]) {
      assert.equal(state.status, 'needs_human');
      assert.equal(state.phase, phase);
      assert.equal(state.reasonCode, code);
      assert.equal(state.reasonDetailCode, detail);
      assert.equal(state.reason, message);
    }
    const job = readFileSync(path, 'utf8');
    assert.ok(job.includes(message) && local.comment.body.includes(message));
    if (phase === 'review') assert.ok(local.reports[0].body.includes(message));
    const logs = log.mock.calls.map((c) => c.arguments.join(' ')).join(' ');
    assert.match(logs, new RegExp('automation_halt.*' + code));
    assert.doesNotMatch(
      JSON.stringify([data, local.comment.body, local.reports, job, logs]),
      /비공개|ZQ7945|private.invalid|ghp_example/,
    );
    assert.equal(local.modelCalls, phase === 'development' ? 1 : 2);
  });
}

test('개발 최종 턴에도 작업 중이면 엔진이 생성한 호출 한도 사유가 남는다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  rt.config.limits.turns = 1;
  local.respond = () => ({ status: 'in_progress', title: '', edits: [], summary: '작성 중' });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.equal(s.reasonDetailCode, undefined);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.phase, 'development');
  assert.match(s.reason, /호출 한도 안에 수정안을 완성하지 못했습니다/);
  assert.equal(local.modelCalls, 1);
});

for (const stage of ['development', 'review']) {
  test(stage + ' · 알 수 없는 코드는 추가 호출 없이 기본 사유로 처리한다', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    const summary = '전달 금지'.repeat(80) + ' ｐass\u200bword＝demo';
    local.respond = (dev, result) =>
      dev
        ? stage === 'development'
          ? { status: 'needs_human', title: '', edits: [], summary, reasonDetailCode: '__proto__' }
          : result
        : {
            status: 'needs_human',
            verdict: 'hold',
            findings: [],
            summary,
            reasonDetailCode: 'PRIVATE_CODE',
          };
    const s = await run(rt, 'develop', hooks);
    assert.equal(
      s.reason,
      stage === 'development'
        ? '개발자가 사람 확인을 요청했습니다.'
        : '리뷰어가 사람 확인을 요청했습니다.',
    );
    assert.equal(s.reasonDetailCode, 'human_decision');
    assert.equal(local.modelCalls, stage === 'development' ? 1 : 2);
    assert.doesNotMatch(JSON.stringify(s), /전달 금지|demo|PRIVATE_CODE/);
  });
}

test('빈 요약은 기존 검증에서 거부하고 세부 코드가 없으면 기본 사유만 남긴다', async (t) => {
  const blocked = { status: 'needs_human', summary: '  ' };
  assert.throws(() => validateDevelopment({ ...blocked, title: '', edits: [] }, 1), /요약/);
  assert.throws(() => validateReview({ ...blocked, verdict: 'hold', findings: [] }), {
    type: 'empty_summary',
    message: /리뷰 요약/,
  });
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = () => ({ ...blocked, title: '', edits: [], summary: '<>@#' });
  assert.equal((await run(rt, 'develop', hooks)).reason, '개발자가 사람 확인을 요청했습니다.');
});

for (const phase of ['revision', 'validation', 'review']) {
  test(phase + ' 한도 소진 후 이전 HEAD 재검토는 독립 리뷰 단계에서만 허용한다', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    rt.config.limits.turns = 1;
    rt.config.limits.attempts = 1;
    rt.config.limits.repairs = phase === 'review' ? 0 : 1;
    let failed = false;
    hooks.runner = (_dir, _image, stage) => {
      if (
        phase === 'validation' &&
        local.modelCalls === 3 &&
        stage.name === rt.config.checks[0].name &&
        !failed
      ) {
        failed = true;
        return { ok: false, diagnosis: '보완안 검사 실패' };
      }
      return { ok: true, ms: 1 };
    };
    local.respond = (dev, result) => {
      if (local.modelCalls === 1 || (!dev && local.modelCalls > 2)) return result;
      if (dev) {
        if (phase === 'revision')
          return { status: 'in_progress', title: '', edits: [], summary: '작성 중' };
        result.edits[0] = { path: 'src/sum.mjs', before: 'a - b;', after: '(a - b);' };
        return result;
      }
      return {
        status: 'changes_requested',
        verdict: 'minor',
        summary: '수정 필요',
        findings: [
          {
            level: 'blocker',
            path: 'src/sum.mjs',
            line: 2,
            defect: '경계값 누락',
            evidence: '검사 누락',
            impact: '오답',
            fix: '조건 추가',
          },
        ],
      };
    };
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.reasonCode, 'budget_exhausted');
    assert.equal(s.phase, phase);
    assert.equal(failed, phase === 'validation');
    assert.ok(s.head && s.validated && !s.reviewed);
    const retry = { ...rt, runId: 124, resume: true, reviewHead: s.head };
    if (phase === 'review') {
      const resumed = await run(retry, 'develop', hooks);
      assert.equal(resumed.reviewed, s.validated);
      assert.equal(resumed.counts.manual_review, 1);
    } else {
      const before = local.comment.body;
      await assert.rejects(run(retry, 'develop', hooks), { code: 'review_candidate' });
      assert.equal(local.comment.body, before);
    }
    assert.equal(local.modelCalls, 3);
  });
}

test('개발 응답 상한과 교정 요청에 설정된 편집 수와 실제 제출량을 안내한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.edits = 3;
  const requests = [];
  local.respond = (dev, result, body) => {
    if (!dev) return result;
    requests.push(body);
    if (requests.length === 1)
      return { ...result, summary: '가'.repeat(1201), edits: Array(4).fill(result.edits[0]) };
    return result;
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'waiting_merge');
  assert.equal(requests.length, 2);
  assert.match(requests[0], /요약.*최대 1200자.*edits.*최대 3개/);
  assert.match(requests[1], /요약 1201자.*최대 1200자.*edits 4개.*최대 3개/);
});

test('개발 요약과 편집 상한은 경계값을 허용하고 초과 항목만 구분한다', () => {
  const edit = { path: 'src/sum.mjs', before: 'a', after: 'b' };
  const v = { status: 'in_progress', title: '', summary: '가'.repeat(1200), edits: [edit] };
  assert.doesNotThrow(() => validateDevelopment(v, 1));
  assert.throws(
    () => validateDevelopment({ ...v, summary: v.summary + '나' }, 1),
    /요약 1201자.*최대 1200자/,
  );
  assert.throws(() => validateDevelopment({ ...v, edits: [edit, edit] }, 1), /edits 2개.*최대 1개/);
});

const holdDevelopment = () => ({
  status: 'needs_human',
  reasonDetailCode: 'edit_scope',
  title: '',
  summary: 'private',
  edits: [],
});
function commonState(local) {
  return JSON.parse(Buffer.from(local.comment.body.match(/-ai-state:([^ ]+)/)[1], 'base64')).common;
}
test('미게시 개발 한도 소진 · 이전 실행을 지정해 한 번만 추가 개발하고 독립 리뷰를 거친다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.attempts = 1;
  local.respond = holdDevelopment;
  local.issue.labels.push({ name: 'preview' });
  const s = await run(rt, 'develop', hooks);
  assert.equal(commonState(local).resumable, true);
  assert.match(local.comment.body, /manual_development_attempt.*123\/1/);
  const retry = { ...rt, resume: true, runId: 124, developmentAttempt: '123/1' };
  const before = local.comment.body;
  for (const bad of [
    { resume: false },
    { attempt: 2 },
    { developmentAttempt: '123/2' },
    { ciAttempt: '1/1' },
  ]) {
    await assert.rejects(run({ ...retry, ...bad }, 'develop', hooks), { code: 'manual_input' });
    assert.equal(local.comment.body, before);
  }
  local.respond = undefined;
  const done = await run(retry, 'develop', hooks);
  assert.equal(done.status, 'waiting_merge');
  assert.equal(done.counts.development_runs, 1);
  assert.equal(done.counts.manual_development, 1);
  assert.equal(done.counts.requests, s.counts.requests + 2);
  assert.ok(done.reviewed && done.reviewed === done.validated);
  assert.deepEqual(done.manualDevelopment, { source: '123/1', runId: 124 });
  const list = rt.repo.list;
  rt.repo.ciRun = async () => ({ id: 91, conclusion: 'success' });
  rt.repo.list = async (path) =>
    path.endsWith('/artifacts')
      ? [
          {
            id: 31,
            name: 'preview',
            expired: false,
            expires_at: '2099-01-01',
            workflow_run: { head_sha: done.head, id: 91 },
          },
        ]
      : list(path);
  assert.equal((await run({ ...rt, runId: 124 }, 'complete', hooks)).reasonCode, 'waiting_preview');
  assert.equal(local.mergeCount, 0);
  await assert.rejects(
    run({ ...retry, runId: 125, developmentAttempt: '124/1' }, 'develop', hooks),
    { code: 'manual_input' },
  );
});
test('추가 개발 중 다시 중단되어도 중복 승인과 재실행을 거부한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.attempts = 1;
  local.respond = holdDevelopment;
  const s = await run(rt, 'develop', hooks);
  const retry = { ...rt, resume: true, runId: 124, developmentAttempt: '123/1' };
  for (const change of [
    { pending: { kind: 'push' } },
    { head: 'a'.repeat(40) },
    { pullNumber: 3 },
    { counts: { ...s.counts, requests: rt.config.limits.requests } },
    { counts: { ...s.counts, development_runs: 0 } },
  ]) {
    local.comment.body = encode({ ...s, ...change }, rt.key);
    await assert.rejects(run(retry, 'develop', hooks), { code: 'manual_input' });
  }
  local.comment.body = encode(s, rt.key);
  await run(retry, 'develop', hooks);
  assert.equal(commonState(local).resumable, false);
  assert.doesNotMatch(local.comment.body, /manual_development_attempt/);
  await assert.rejects(
    run({ ...retry, runId: 125, developmentAttempt: '124/1' }, 'develop', hooks),
    { code: 'manual_input' },
  );
  assert.equal(local.modelCalls, 2);
});
test('엔진이 직접 거부한 경로는 규칙만 공개하고 모델 입력 경로를 노출하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = (_, result) => {
    result.edits[0].path = 'outside/private-123.mjs';
    return result;
  };
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'protected_path');
  assert.match(s.reason, /엔진.*allow/);
  assert.equal(commonState(local).resumable, true);
  assert.doesNotMatch(local.comment.body, /private-123/);
});
test('추가 개발은 승인 범위나 정책의 변경을 승인하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.attempts = 1;
  local.respond = holdDevelopment;
  await run(rt, 'develop', hooks);
  const before = local.comment.body;
  const retry = { ...rt, resume: true, runId: 124, developmentAttempt: '123/1' };
  const original = local.issue.body;
  for (const code of ['policy_changed', 'scope_changed']) {
    local.comment.body = before;
    if (code === 'scope_changed') local.issue.body += ' changed';
    const s = await run(
      code === 'policy_changed' ? { ...retry, policySHA: '0'.repeat(64) } : retry,
      'develop',
      hooks,
    );
    assert.equal(s.reasonCode, code);
    assert.equal(commonState(local).resumable, false);
    assert.equal(s.counts.manual_development, undefined);
    assert.match(local.comment.body, /124\/1/);
    local.issue.body = original;
    const restored = await run(
      { ...retry, runId: 125, developmentAttempt: '124/1' },
      'develop',
      hooks,
    );
    assert.equal(restored.counts.manual_development, 1);
  }
  assert.equal(local.modelCalls, 3);
});
test('공개 가능한 고정 보호 파일만 표시하고 모델 요청 한도가 소진되면 재개를 안내하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.protect.push('package.json');
  rt.config.limits.requests = 2;
  local.respond = (_, result) => {
    result.edits[0].path = 'package.json';
    return result;
  };
  const s = await run(rt, 'develop', hooks);
  assert.match(s.reason, /protect.*package\.json/);
  const exhausted = { ...s, counts: { ...s.counts, requests: rt.config.limits.requests } };
  local.comment.body = encode(exhausted, rt.key, rt.config.limits);
  assert.equal(commonState(local).resumable, false);
  assert.match(local.comment.body, /모델 요청 한도를 소진/);
  assert.doesNotMatch(local.comment.body, /manual_development_attempt/);
});

test('같은 이슈의 복구 경로에 맞춰 순서 복원과 게시된 후보의 한도를 표시한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = holdDevelopment;
  const s = await run(rt, 'develop', hooks);
  const show = (change) => {
    local.comment.body = encode({ ...s, ...change }, rt.key, rt.config.limits);
    return commonState(local).resumable;
  };
  assert.equal(show({ base: undefined, reasonCode: 'sequence_changed', counts: {} }), true);
  assert.match(local.comment.body, /원래 순서와 선행 관계를 복원/);
  assert.doesNotMatch(local.comment.body, /confirm_sequence/);
  assert.equal(show({ reasonCode: 'sequence_changed' }), true);
  assert.doesNotMatch(local.comment.body, /confirm_sequence/);
  assert.equal(show({ reasonCode: 'head_changed' }), false);
  const head = 'a'.repeat(40);
  const review = {
    head,
    pullNumber: 8,
    validated: s.base + ':' + head,
    phase: 'review',
    reasonCode: 'review_blocked',
    counts: { development_runs: rt.config.limits.attempts, manual_review: 1 },
  };
  assert.equal(show(review), false);
  assert.doesNotMatch(local.comment.body, /review_head/);
  assert.equal(show({ ...review, reviewed: review.validated }), true);
});
