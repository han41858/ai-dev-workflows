import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './v3-fixture.mjs';
import { current } from '../src/v3/live.ts';

function mockFailedJobs(f, includeName) {
  const api = f.rt.repo;
  const origCall = api.call;
  api.call = async (path, ...args) => {
    if (f.local.ci === 'fail' && path.includes('/jobs')) {
      const sha = await api.head('ai/issue-' + f.rt.issue);
      return {
        total_count: 1,
        jobs: [
          {
            id: 22,
            ...(includeName ? { name: f.rt.config.ci.jobs[0] } : {}),
            head_sha: sha,
            run_attempt: 1,
            conclusion: 'failure',
            steps: [{ name: 'Run unit tests', conclusion: 'failure' }],
          },
        ],
      };
    }
    return origCall(path, ...args);
  };
}

test('v3 CI 보완은 실패한 작업·단계 요약을 전달하고 실패 작업과 메모가 없으면 거부한다', async (t) => {
  const rejectedFixture = fixture(t);
  assert.equal((await rejectedFixture.run()).action, 'queue_merge');
  rejectedFixture.local.ci = 'fail';
  assert.equal((await rejectedFixture.run('followup')).reason, 'ci_failed');
  assert.equal((await rejectedFixture.read()).execution.status, 'ci_failed');
  mockFailedJobs(rejectedFixture, false);
  const rejected = await rejectedFixture.run('issue', {
    resume: true,
    actor: 'maintainer',
    ciAttempt: '91/1',
    runId: 124,
  });
  assert.equal(rejected.action, 'human');
  assert.equal(rejected.reason, 'ci_candidate');
  assert.equal(rejectedFixture.local.modelCalls, 2);

  const repairedFixture = fixture(t, 'automatic', 17);
  assert.equal((await repairedFixture.run()).action, 'queue_merge');
  repairedFixture.local.ci = 'fail';
  assert.equal((await repairedFixture.run('followup')).reason, 'ci_failed');
  assert.equal((await repairedFixture.read()).execution.status, 'ci_failed');
  mockFailedJobs(repairedFixture, true);
  let capturedInput = '';
  repairedFixture.local.respond = (dev, result, body) => {
    if (dev) {
      capturedInput = body;
      return {
        ...result,
        edits: [
          {
            path: 'src/sum.mjs',
            before: 'export const subtract = (a, b) => a - b;',
            after:
              'export const subtract = (a, b) => a - b;\nexport const multiply = (a, b) => a * b;',
          },
        ],
      };
    }
    repairedFixture.local.ci = 'pass';
    return result;
  };
  const repaired = await repairedFixture.run('issue', {
    resume: true,
    actor: 'maintainer',
    ciAttempt: '91/1',
    runId: 125,
  });
  assert.equal(repaired.action, 'queue_merge');
  assert.match(capturedInput, /Run unit tests/);
  assert.ok(capturedInput.includes(repairedFixture.rt.config.ci.jobs[0]));
  assert.equal((await repairedFixture.read()).execution.status, 'waiting_merge');
});

test('v3 실행 중 일반 오류는 failed 상태와 failureKind로 기록되고 원문 없이 reportError를 남긴다', async (t) => {
  const f = fixture(t);
  const secret = 'sensitive-runtime-boom';
  f.hooks.snapshot = () => {
    throw new TypeError(secret);
  };
  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  let result;
  try {
    result = await f.run();
  } finally {
    console.error = origError;
  }
  assert.equal(result.action, 'human');
  assert.equal(result.reason, 'execution_error');
  const saved = await f.read();
  assert.equal(saved.execution.status, 'failed');
  assert.equal(saved.execution.reasonCode, 'execution_error');
  assert.equal(saved.execution.failureKind, 'unknown');
  const entry = errors
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .find((row) => row?.event === 'execution_error');
  assert.ok(entry, 'execution_error diagnostic log expected');
  assert.equal(entry.stage, 'v3-issue');
  assert.equal(entry.type, 'TypeError');
  assert.ok(!errors.join('\n').includes(secret));
});

test('v3 relationsOnly 관측은 PR·규칙 조회를 건너뛰고 선행 미충족은 계속 차단한다', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).action, 'queue_merge');
  const record = await f.read();
  const api = f.rt.repo;
  const origCall = api.call;
  const origList = api.list;
  const seen = [];
  let withBlocker = false;
  api.call = async (path, ...args) => {
    seen.push('call:' + path);
    if (withBlocker && path.startsWith('/issues/7/dependencies/blocked_by'))
      return [
        {
          number: 5,
          repository_url: 'https://api.github.com/repos/' + api.repo,
          labels: [],
          state: 'open',
          title: 'blocker',
          body: '',
        },
      ];
    if (path.startsWith('/issues/5/comments')) return [];
    if (path.startsWith('/issues/5/events')) return [];
    if (path.startsWith('/issues/5/dependencies/blocked_by')) return [];
    if (path.startsWith('/issues/5/sub_issues')) return [];
    if (path.startsWith('/issues/5/parent')) return null;
    if (path === '/issues/5')
      return {
        number: 5,
        repository_url: 'https://api.github.com/repos/' + api.repo,
        labels: [],
        state: 'open',
        state_reason: null,
        title: 'blocker',
        body: '',
      };
    return origCall(path, ...args);
  };
  api.list = async (path, key) => {
    seen.push('list:' + path);
    if (path.startsWith('/issues/5/')) return [];
    return origList(path, key);
  };

  const light = await current({ ...f.rt, resume: false }, record, false, { relationsOnly: true });
  assert.ok(!seen.some((p) => p.includes('/pulls/8')));
  assert.ok(!seen.some((p) => p.includes('/rules/branches/')));
  assert.equal(light.decision.target.plan, record.request.plan);

  withBlocker = true;
  seen.length = 0;
  const changed = await current({ ...f.rt, resume: false }, record, false, {
    relationsOnly: true,
  });
  assert.ok(!seen.some((p) => p.includes('/pulls/8')));
  assert.ok(!seen.some((p) => p.includes('/rules/branches/')));
  assert.equal(changed.decision.reason, 'sequence_changed');

  seen.length = 0;
  const planned = {
    ...record,
    request: { ...record.request, plan: changed.decision.target.plan },
  };
  const blocked = await current({ ...f.rt, resume: false }, planned, false, {
    relationsOnly: true,
  });
  assert.ok(!seen.some((p) => p.includes('/pulls/8')));
  assert.ok(!seen.some((p) => p.includes('/rules/branches/')));
  assert.equal(blocked.decision.reason, 'waiting_dependency');
  assert.deepEqual(blocked.decision.missing?.issues, [5]);
});
