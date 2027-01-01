import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from './fixtures.mjs';
import { fixture } from './v3-fixture.mjs';

function correctCandidate(f, path = 'src/sum.mjs') {
  const { git, dir } = f.local;
  git('checkout', '-q', 'ai/issue-7');
  writeFileSync(
    join(dir, path),
    'export const sum = (a, b) => a + b;\nexport const subtract = (a, b) => (a - b);\n',
  );
  git('add', path);
  git('commit', '-qm', 'maintainer correction');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', f.rt.config.base);
  return head;
}

async function stoppedCandidate(t, name = 'automatic', path = 'src/sum.mjs') {
  const raw =
    name === 'self'
      ? JSON.stringify({
          ...JSON.parse(readConfig('automatic')),
          repository: 'han41858/ai-dev-workflows',
        })
      : undefined;
  const f = fixture(t, name === 'self' ? 'automatic' : name, 7, raw);
  f.local.ci = 'failure';
  assert.equal((await f.run()).reason, 'ci_failed');
  const prior = await f.read();
  const head = correctCandidate(f, path);
  f.local.ci = 'pass';
  const input = {
    actor: 'maintainer',
    resume: true,
    runId: 124,
    reviewHead: head,
    note: 'handoff-pr:8 human',
  };
  return { f, prior, head, input };
}

for (const name of ['automatic', 'manual', 'self']) {
  test(
    '보완된 같은 PR의 정확한 HEAD를 검사·리뷰하고 기존 머지 정책을 따른다 · ' + name,
    async (t) => {
      const { f, prior, head, input } = await stoppedCandidate(t, name);
      const result = await f.run('issue', input);
      assert.equal(result.reason, name === 'automatic' ? 'merge_ready' : 'manual_merge');
      const next = await f.read();
      assert.equal(next.evidence.head, head);
      assert.equal(next.evidence.pullNumber, prior.evidence.pullNumber);
      assert.equal(next.evidence.reviewed, next.evidence.validated);
      assert.notEqual(next.evidence.reviewed, prior.evidence.reviewed);
      assert.equal(next.execution.headHandoffs[0].from.reviewed, prior.evidence.reviewed);
      assert.equal(next.usage.requests, prior.usage.requests + 1);
      assert.equal(next.usage.write_push, prior.usage.write_push);
      assert.equal(f.local.prCount, 1);
      assert.equal((await f.run('issue', { ...input, runId: 125 })).reason, 'handoff_recorded');
      assert.equal(f.local.modelCalls, 3);
      await f.run('merge', { runId: 125 });
      await f.run('followup', { runId: 125 });
      assert.equal(f.local.mergeCount, name === 'automatic' ? 1 : 0);
      assert.equal(f.local.closeCount, name === 'automatic' ? 1 : 0);
    },
  );
}

for (const [label, override] of [
  ['권한 없는 요청자', { actor: 'reader' }],
  ['다른 PR', { note: 'handoff-pr:9 human' }],
  ['오래된 HEAD', { reviewHead: 'f'.repeat(40) }],
  ['작성 모델 미확인', { note: 'handoff-pr:8' }],
  ['리뷰 모델의 작성 참여', { note: 'handoff-pr:8 codex:gpt-6.1-terra' }],
  ['Actions 재실행', { attempt: 2 }],
]) {
  test('새 HEAD 인계 차단 · ' + label, async (t) => {
    const { f, prior, input } = await stoppedCandidate(t);
    assert.ok(['human', 'hold'].includes((await f.run('issue', { ...input, ...override })).action));
    assert.deepEqual((await f.read()).evidence, prior.evidence);
    assert.equal(f.local.modelCalls, 2);
    assert.equal(f.local.mergeCount, 0);
  });
}

test('새 HEAD 인계의 전체 변경에 허용 범위 밖 파일이 있으면 차단한다', async (t) => {
  const { f, prior, input } = await stoppedCandidate(t, 'automatic', 'outside.mjs');
  assert.equal((await f.run('issue', input)).reason, 'protected_path');
  assert.deepEqual((await f.read()).evidence, prior.evidence);
  assert.equal(f.local.modelCalls, 2);
});

test('인계 검사 도중 HEAD가 다시 변경되면 기존 증빙을 보존한다', async (t) => {
  const { f, prior, input } = await stoppedCandidate(t);
  f.hooks.runner = () => {
    f.local.git('update-ref', 'refs/heads/ai/issue-7', prior.evidence.head);
    return { ok: true, ms: 1 };
  };
  assert.equal((await f.run('issue', input)).reason, 'handoff_candidate');
  assert.deepEqual((await f.read()).evidence, prior.evidence);
  assert.equal(f.local.modelCalls, 2);
});

test('중단 라벨이 남아 있으면 보류하고, 해제 뒤 동일 승인으로 인계한다', async (t) => {
  const { f, input } = await stoppedCandidate(t);
  const label = { name: 'ai:stop' };
  f.local.issue.labels.push(label);
  f.events.push({ ...f.events[0], label, id: 2 });
  assert.equal((await f.run('issue', input)).reason, 'stopped');
  assert.equal(f.local.modelCalls, 2);
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled' });
  assert.equal((await f.run('issue', { ...input, runId: 125 })).reason, 'merge_ready');
  assert.equal((await f.read()).approval.confirmedStop, 2);
});

test('필수 CI 대기에서 stopped로 저장된 PR을 라벨 해제 후 새 HEAD로 인계한다', async (t) => {
  const f = fixture(t);
  const { repo } = f.rt;
  const call = repo.call;
  let pending = true;
  repo.call = async (path, ...args) => {
    const reply = await call(path, ...args);
    if (pending && reply?.workflow_runs)
      for (const run of reply.workflow_runs)
        Object.assign(run, { status: 'in_progress', conclusion: null });
    return reply;
  };
  assert.equal((await f.run()).reason, 'ci_pending');
  assert.equal((await f.read()).execution.status, 'waiting_ci');

  const label = { name: 'ai:stop' };
  f.local.issue.labels.push(label);
  f.events.push({ ...f.events[0], label, id: 2 });
  assert.equal((await f.run('issue', { runId: 124 })).reason, 'stopped');
  const before = await f.read();
  assert.equal(before.execution.status, 'stopped');

  const head = correctCandidate(f);
  const options = {
    actor: 'maintainer',
    resume: true,
    reviewHead: head,
    note: 'handoff-pr:8 human',
  };
  assert.equal((await f.run('issue', { ...options, runId: 125 })).reason, 'stopped');
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], event: 'unlabeled', id: 3 });
  pending = false;

  assert.equal(
    (await f.run('issue', { ...options, actor: 'reader', runId: 126 })).reason,
    'stop_confirmation',
  );
  assert.equal(f.local.modelCalls, 2);
  assert.deepEqual((await f.read()).evidence, before.evidence);
  assert.equal((await f.run('issue', { ...options, runId: 127 })).reason, 'merge_ready');
  const next = await f.read();
  assert.equal(next.approval.event, before.approval.event);
  assert.equal(next.approval.confirmedStop, 2);
  assert.equal(next.evidence.head, head);
  assert.equal(next.evidence.reviewed, next.evidence.validated);
  assert.equal(f.local.prCount, 1);
  assert.equal(f.local.modelCalls, 3);
});

test('인계 후 새 HEAD의 필수 CI 실패로 머지를 보류한다', async (t) => {
  const { f, input, head } = await stoppedCandidate(t);
  f.local.ci = 'failure';
  assert.equal((await f.run('issue', input)).reason, 'ci_failed');
  const state = await f.read();
  assert.equal(state.evidence.head, head);
  assert.equal(state.evidence.reviewed, state.evidence.validated);
  await f.run('merge', { runId: 125 });
  assert.equal(f.local.mergeCount, 0);
});
