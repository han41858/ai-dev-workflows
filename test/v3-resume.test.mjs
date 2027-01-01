import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { fixture, resign } from './v3-fixture.mjs';

const resume = { actor: 'maintainer', resume: true, runId: 124 };
function stop(f) {
  const label = { name: 'ai:stop' };
  f.local.issue.labels.push(label);
  f.events.push({ ...f.events[0], id: 2, label });
  return () => {
    f.local.issue.labels.pop();
    f.events.push({ ...f.events[1], id: 3, event: 'unlabeled' });
  };
}

for (const ready of [true, false]) {
  test(
    '선행 대기 중 중단 확인 · ' + (ready ? '선행 완료 후 재개' : '확인 후에도 미완료 선행 대기'),
    async (t) => {
      const f = fixture(t);
      const { repo, config } = f.rt;
      config.dependencies = { body: true };
      f.local.issue.body = '선행 PR: #3';
      const base = await repo.head(config.base);
      const origin = { full_name: repo.repo };
      const prior = {
        number: 3,
        state: 'open',
        merged: false,
        base: { sha: base, ref: config.base, repo: origin },
        head: { sha: 'a'.repeat(40), ref: 'prior', repo: origin },
      };
      const call = repo.call;
      repo.call = async (p, ...args) => (p === '/pulls/3' ? prior : call(p, ...args));
      const finish = () =>
        Object.assign(prior, { state: 'closed', merged: true, merge_commit_sha: base });
      assert.equal((await f.run()).reason, 'waiting_dependency');
      const release = stop(f);
      assert.equal((await f.run('issue', resume)).reason, 'stopped');
      release();
      if (ready) finish();
      assert.equal((await f.run()).reason, 'stop_confirmation');
      assert.equal(
        (await f.run('issue', { ...resume, actor: 'reader' })).reason,
        'stop_confirmation',
      );
      const result = await f.run('issue', resume);
      if (!ready) {
        assert.equal(result.reason, 'waiting_dependency');
        assert.equal(f.local.modelCalls, 0);
        assert.deepEqual((await f.read()).usage, {});
        finish();
        assert.equal((await f.run('issue', { runId: 125 })).action, 'queue_merge');
      } else assert.equal(result.action, 'queue_merge');
      assert.equal((await f.read()).approval.confirmedStop, 2);
      assert.equal(f.local.modelCalls, 2);
    },
  );
}

async function waitingForPredecessor(t) {
  const f = fixture(t);
  const { repo, config } = f.rt;
  config.dependencies = { body: true };
  f.local.issue.body = '선행 PR: #3';
  const list = repo.list;
  repo.list = async (path, ...args) =>
    path === '/issues/7/events' ? f.events : list(path, ...args);
  const base = await repo.head(config.base);
  const origin = { full_name: repo.repo };
  const predecessor = {
    number: 3,
    state: 'open',
    merged: false,
    base: { sha: base, ref: config.base, repo: origin },
    head: { sha: 'a'.repeat(40), ref: 'prior', repo: origin },
  };
  const call = repo.call;
  repo.call = async (path, ...args) => (path === '/pulls/3' ? predecessor : call(path, ...args));
  const finish = () =>
    Object.assign(predecessor, { state: 'closed', merged: true, merge_commit_sha: base });
  assert.equal((await f.run()).reason, 'waiting_dependency');
  return { f, finish };
}

for (const ready of [false, true]) {
  test('선행 작업 대기 중의 새 승인 기록과 후속 개발 · ' + ready, async (t) => {
    const { f, finish } = await waitingForPredecessor(t);
    const original = await f.read();
    const event = f.events[0];
    f.local.issue.labels = [];
    f.events.push({ ...event, id: 2, event: 'unlabeled' });
    assert.equal((await f.run()).reason, 'unapproved');
    f.local.issue.labels = [event.label];
    f.events.push({ ...event, id: 3, created_at: '2026-01-02T00:00:00Z' });
    if (ready) finish();
    const result = await f.run('issue', { runId: 125 });
    if (!ready) assert.equal(result.reason, 'waiting_dependency');
    const renewed = await f.read();
    assert.equal(renewed.approval.event, 3);
    assert.deepEqual(renewed.approval.previous, [
      { event: original.approval.event, runId: original.execution.runId, attempt: 1 },
    ]);
    assert.deepEqual(renewed.request, original.request);
    if (!ready) {
      assert.deepEqual(renewed.usage, original.usage);
      assert.equal(f.local.modelCalls, 0);
      const before = f.local.comment.body;
      await f.run('issue', { runId: 126 });
      assert.equal(f.local.comment.body, before);
      finish();
      assert.equal((await f.run('issue', { runId: 127 })).action, 'queue_merge');
    } else assert.equal(result.action, 'queue_merge');
    await f.run('issue', { runId: 128 });
    assert.equal(f.local.modelCalls, 2);
    assert.equal(f.local.prCount, 1);
    assert.deepEqual((await f.read()).approval.previous, renewed.approval.previous);
  });
}

test('모델이 바뀐 선행 대기 중 새 승인은 기존 기록을 보존하고 사유를 반환한다', async (t) => {
  const { f } = await waitingForPredecessor(t);
  resign(f, 'a'.repeat(64));
  const event = f.events[0];
  f.events.push({ ...event, id: 2, event: 'unlabeled' }, { ...event, id: 3 });
  const before = f.local.comment.body;
  for (const input of [{ runId: 125 }, { ...resume, runId: 126 }]) {
    const result = await f.run('issue', input);
    assert.equal(result.action, 'human');
    assert.equal(result.reason, 'model_profile_changed');
    assert.equal(f.local.comment.body, before);
  }
  assert.equal((await f.read()).approval.event, 1);
  assert.equal(f.local.modelCalls, 0);
  assert.equal(f.local.prCount, 0);
});

test('중단 뒤 기준이 바뀌면 담당자가 재개한 경우에만 새 HEAD를 검증하고 리뷰한다', async (t) => {
  const f = fixture(t);
  f.local.respond = (dev, result) => {
    if (!dev) return;
    if (f.local.modelCalls === 1) return { ...result, status: 'in_progress', title: '' };
    return { ...result, edits: [] };
  };
  await f.run();
  const prior = await f.read();
  const candidateFile = f.local.git('show', `${prior.evidence.head}:src/sum.mjs`);
  assert.match(candidateFile, /export const subtract/);
  const release = stop(f);
  await f.run();
  f.local.advance();
  release();
  assert.equal((await f.run()).reason, 'stop_confirmation');
  assert.equal(f.local.modelCalls, 3);
  f.local.issue.labels.push({ name: 'ai:manual-merge' });
  assert.equal((await f.run('issue', resume)).action, 'hold');
  f.local.issue.labels.pop();
  assert.equal(f.local.modelCalls, 3);
  assert.equal((await f.run('issue', resume)).action, 'queue_merge');
  const next = await f.read();
  assert.equal(next.approval.confirmedStop, 2);
  assert.equal(next.usage.base_refresh, 1);
  assert.equal(next.evidence.base, await f.rt.repo.head(f.rt.config.base));
  assert.notEqual(next.evidence.head, prior.evidence.head);
  assert.equal(next.evidence.reviewed, next.evidence.validated);
  assert.equal(f.local.git('show', `${next.evidence.head}:src/sum.mjs`), candidateFile);
  assert.equal(f.local.modelCalls, 4);
  assert.equal(f.local.mergeCount, 0);
});

test('CI 대기 중 중단 확인을 저장하고 검사 완료 시 자동 재개한다', async (t) => {
  const f = fixture(t);
  const { repo } = f.rt;
  const call = repo.call;
  repo.call = async (...args) => {
    const value = await call(...args);
    if (value?.workflow_runs)
      Object.assign(value.workflow_runs[0], { status: 'in_progress', conclusion: null });
    return value;
  };
  assert.equal((await f.run()).reason, 'ci_pending');
  const release = stop(f);
  release();
  assert.equal((await f.run('issue', resume)).reason, 'ci_pending');
  assert.equal((await f.read()).approval.confirmedStop, 2);
  repo.call = call;
  assert.equal((await f.run('issue', { runId: 125 })).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 2);
});

async function abandoned(f) {
  const { pub } = f.rt;
  const call = pub.call;
  await f.run();
  pub.call = async (p, ...args) => {
    if (p.endsWith('/merge')) throw Error('rejected');
    return call(p, ...args);
  };
  await assert.rejects(f.run('merge'));
  pub.call = call;
  const id = (await f.read()).execution.reservation.id;
  await f.run('issue', { ...resume, abandon: id });
  return id;
}

test('머지 예약 포기 후 기준이 바뀌면 명시적 재개로 검증과 리뷰를 갱신한다', async (t) => {
  const f = fixture(t);
  const id = await abandoned(f);
  const prior = await f.read();
  f.local.advance();
  assert.equal((await f.run('issue', { runId: 125 })).reason, 'base_changed');
  assert.equal(f.local.modelCalls, 2);
  assert.equal((await f.run('issue', { ...resume, runId: 126 })).action, 'queue_merge');
  const next = await f.read();
  assert.deepEqual(next.execution.abandoned, [id]);
  assert.notEqual(next.evidence.head, prior.evidence.head);
  assert.equal(next.evidence.reviewed, next.evidence.validated);
  assert.equal(f.local.modelCalls, 3);
});

test('실패한 머지 예약 포기 후 명시적으로 재개하고 머지 차례에서 다시 확인한다', async (t) => {
  const f = fixture(t);
  const { pub } = f.rt;
  const id = await abandoned(f);
  const after = await f.read();
  assert.equal(after.execution.reasonCode, 'operation_abandoned');
  assert.equal((await f.run('merge', { runId: 124 })).reason, 'resume_required');
  assert.equal(
    (await f.run('issue', { ...resume, actor: 'reader', runId: 125 })).reason,
    'manual_authority',
  );
  assert.equal((await f.run('issue', { ...resume, runId: 125 })).action, 'queue_merge');
  const queued = await f.read();
  assert.equal(queued.execution.status, 'waiting_merge');
  assert.deepEqual(queued.usage, after.usage);
  assert.deepEqual(queued.evidence, after.evidence);
  assert.deepEqual(queued.execution.abandoned, [id]);
  f.local.issue.labels.push({ name: 'ai:manual-merge' });
  assert.equal((await f.run('merge', { runId: 125 })).reason, 'manual_merge');
  f.local.issue.labels.pop();
  f.local.ci = 'failed';
  assert.equal((await f.run('merge', { runId: 125 })).reason, 'ci_failed');
  f.local.ci = 'pass';
  const writer = pub.writer;
  pub.writer = async () => false;
  assert.equal((await f.run('merge', { runId: 125 })).reason, 'unapproved');
  pub.writer = writer;
  assert.equal(f.local.mergeCount, 0);
  assert.equal((await f.run('merge', { runId: 125 })).action, 'merge');
  await f.run('followup', { runId: 125 });
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  assert.equal(f.local.modelCalls, 2);
});

test('갱신 한도 소진은 기존 증빙·사용량을 그대로 두고 반복해도 한 번만 기록한다', async (t) => {
  const f = fixture(t);
  f.rt.config.limits.refreshes = 1;
  await f.run();
  f.local.advance();
  await f.run('followup', { runId: 124 });
  const prior = await f.read();
  f.local.git('commit', '--allow-empty', '-qm', 'advance');
  assert.equal((await f.run('followup', { runId: 125 })).reason, 'budget_exhausted');
  const c = await f.read();
  assert.equal(c.execution.status, 'needs_human');
  assert.equal(c.execution.phase, 'base_refresh');
  assert.equal(c.execution.reasonCode, 'budget_exhausted');
  assert.equal(c.limit.budget, 'base_refresh');
  assert.deepEqual(c.evidence, prior.evidence);
  assert.deepEqual(c.usage, prior.usage);
  const body = f.local.comment.body;
  assert.match(body, /기준 갱신 1\/1회/);
  assert.equal((await f.run('issue', { runId: 126 })).reason, 'budget_exhausted');
  assert.equal(f.local.comment.body, body);
  assert.equal(f.local.modelCalls, 3);
});

test('기준 갱신에 필요한 요청이 없으면 갱신 횟수 대신 모델 요청 한도를 표시한다', async (t) => {
  const f = fixture(t);
  f.rt.config.limits.requests = 2;
  await f.run();
  const before = await f.read();
  f.local.advance();
  assert.equal((await f.run('followup')).reason, 'budget_exhausted');
  const c = await f.read();
  assert.equal(c.limit.budget, 'requests');
  assert.match(f.local.comment.body, /모델 요청 2\/2회/);
  assert.deepEqual(c.evidence, before.evidence);
  assert.deepEqual(c.usage, before.usage);
  assert.equal(f.local.modelCalls, 2);
});

test('리뷰 보류 후 중단 해제는 쓰기 권한자의 재개로만 재검토한다', async (t) => {
  const f = fixture(t);
  f.local.respond = (dev, r) =>
    dev ? r : { ...r, status: 'needs_human', verdict: 'hold', reasonDetailCode: 'human_decision' };
  await f.run();
  assert.equal((await f.read()).execution.reasonCode, 'review_blocked');
  f.local.respond = undefined;
  const release = stop(f);
  assert.equal((await f.run('issue', resume)).reason, 'stopped');
  release();
  assert.equal((await f.run()).reason, 'stop_confirmation');
  assert.equal((await f.run('issue', { ...resume, actor: 'reader' })).reason, 'stop_confirmation');
  assert.equal((await f.run('issue', resume)).action, 'queue_merge');
  assert.equal((await f.read()).approval.confirmedStop, 2);
  assert.equal(f.local.modelCalls, 3);
});
test('CI 실패 뒤 중단 확인은 실패를 유지하며 같은 HEAD의 최신 성공만 인정한다', async (t) => {
  const f = fixture(t);
  f.local.ci = 'failed';
  await f.run();
  assert.equal((await f.read()).execution.status, 'ci_failed');
  stop(f)();
  assert.equal((await f.run('issue', resume)).reason, 'ci_failed');
  assert.equal((await f.read()).approval.confirmedStop, 2);
  assert.equal((await f.run('merge', { runId: 125 })).reason, 'resume_required');
  assert.equal(f.local.mergeCount, 0);
  assert.equal((await f.read()).execution.status, 'ci_failed');
  f.local.ci = 'pass';
  assert.equal((await f.run('issue', { runId: 126 })).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 2);
});

async function interruptedPublication(f) {
  const { repo, key } = f.rt;
  const head = repo.head;
  let unseen = false;
  const snapshot = f.hooks.snapshot;
  f.hooks.snapshot = () => {
    const work = snapshot();
    const push = work.push.bind(work);
    work.push = (branch, sha) => {
      push(branch, sha);
      unseen = true;
      throw Error('lost push response');
    };
    return work;
  };
  repo.head = async (branch) => {
    if (unseen && branch === 'ai/issue-7') {
      unseen = false;
      return null;
    }
    return head(branch);
  };
  await f.run();
  f.hooks.snapshot = snapshot;
  repo.head = head;
  const held = await f.read();
  assert.equal(held.execution.phase, 'publication', held.execution.reasonCode);
  assert.equal(held.execution.reasonCode, 'operation_uncertain');
  assert.equal(held.execution.pending.kind, 'push');
  const book = new CheckpointJournal(repo, 7, key);
  await book.load();
  await book.recover(f.rt);
  const recovered = await f.read();
  assert.equal(recovered.execution.status, 'developing');
  assert.equal(recovered.evidence.head, held.execution.pending.sha);
  assert.equal(recovered.evidence.pullNumber, undefined);
  assert.equal(recovered.evidence.validated, undefined);
  return recovered.evidence.head;
}

for (const baseAdvanced of [false, true])
  test(
    '푸시 확인 뒤 PR 없는 후보를 재개하고 독립 리뷰한다 · ' +
      (baseAdvanced ? '기준 갱신' : '동일 기준'),
    async (t) => {
      const f = fixture(t);
      const head = await interruptedPublication(f);
      assert.equal((await f.run('issue', { runId: 124 })).reason, 'candidate_missing');
      assert.equal(
        (await f.run('issue', { ...resume, actor: 'reader' })).reason,
        'manual_authority',
      );
      if (baseAdvanced) f.local.advance();
      assert.equal((await f.run('issue', resume)).action, 'queue_merge');
      const result = await f.read();
      assert.equal(result.evidence.validated, result.evidence.reviewed);
      assert.equal(result.evidence.base, f.local.git('rev-parse', 'main'));
      assert.equal(f.local.prCount, 1);
      assert.equal(f.local.modelCalls, 2);
      assert.equal(result.usage.development_runs, 1);
      assert.equal(result.usage.write_push, baseAdvanced ? 2 : 1);
      if (baseAdvanced) assert.equal(f.local.git('rev-parse', result.evidence.head + '^1'), head);
      else assert.equal(result.evidence.head, head);
    },
  );

test('게시 복구에서 기록과 다른 작업 브랜치로 PR을 만들지 않는다', async (t) => {
  const f = fixture(t);
  const head = await interruptedPublication(f);
  f.local.git('update-ref', 'refs/heads/ai/issue-7', 'main');
  await f.run('issue', resume);
  const result = await f.read();
  assert.equal(result.evidence.head, head);
  assert.equal(result.execution.reasonCode, 'head_changed');
  assert.equal(f.local.prCount, 0);
  assert.equal(f.local.modelCalls, 1);
});

async function interruptedRevision(f) {
  f.local.respond = (dev, result) => {
    if (dev && f.local.prCount)
      return { ...result, status: 'needs_human', reasonDetailCode: 'missing_context', edits: [] };
    if (dev) return result;
    return {
      ...result,
      status: 'changes_requested',
      verdict: 'minor',
      findings: [
        {
          level: 'blocker',
          path: 'src/sum.mjs',
          line: 2,
          defect: '뺄셈 범위 누락',
          evidence: '음수 입력의 테스트 없음',
          impact: '회귀 확인 불가',
          fix: '음수 입력 테스트 추가',
        },
      ],
    };
  };
  await f.run();
  const held = await f.read();
  assert.equal(held.execution.phase, 'revision');
  assert.equal(held.execution.reasonCode, 'developer_blocked');
  assert.equal(held.execution.reasonDetailCode, 'missing_context');
  assert.equal(held.evidence.reviewed, undefined);
  assert.equal(f.local.pr.draft, true);
  return held;
}

for (const moved of [false, true]) {
  test(
    '리뷰 반영 보류는 기존 Draft HEAD부터 재검증한다 · ' + (moved ? '기준 전진' : '동일 기준'),
    async (t) => {
      const f = fixture(t);
      const before = await interruptedRevision(f);
      const { head } = before.evidence;
      f.local.issue.labels.push({ name: 'ai:manual-merge' });
      if (moved) {
        f.local.advance();
        const { repo } = f.rt;
        const call = repo.call;
        repo.call = async (path, ...args) => {
          const value = await call(path, ...args);
          if (path === '/pulls/8' && value.head.sha === head) {
            value.base.sha = before.evidence.base;
          }
          return value;
        };
      }
      const calls = f.local.modelCalls;
      await f.run('issue', { runId: 124 });
      await f.run('issue', { ...resume, actor: 'reader' });
      assert.equal(f.local.modelCalls, calls);
      let checks = 0;
      const runner = f.hooks.runner;
      f.hooks.runner = (...args) => {
        checks++;
        return runner(...args);
      };
      const reviewed = [];
      f.local.respond = (dev, result) => {
        assert.equal(dev, false);
        assert.ok(checks > reviewed.length);
        assert.equal(f.local.pr.draft, true);
        reviewed.push(f.local.git('rev-parse', 'ai/issue-7'));
        return result;
      };
      assert.equal((await f.run('issue', resume)).reason, 'manual_merge');
      const after = await f.read();
      assert.equal(reviewed[0], head);
      assert.equal(f.local.prCount, 1);
      assert.equal(f.local.mergeCount, 0);
      assert.equal(after.usage.repairs, before.usage.repairs);
      assert.equal(after.usage.development_runs, before.usage.development_runs);
      assert.equal(after.evidence.reviewed, after.evidence.validated);
      if (moved) {
        assert.equal(f.local.git('rev-parse', after.evidence.head + '^1'), head);
        assert.deepEqual(reviewed, [head, after.evidence.head]);
        assert.equal(after.evidence.base, f.local.git('rev-parse', 'main'));
      } else {
        assert.deepEqual(reviewed, [head]);
        assert.equal(after.evidence.head, head);
      }
    },
  );
}

test('수동 머지 후보가 뒤처지면 담당자 재개로만 갱신하고 머지는 보류한다', async (t) => {
  const f = fixture(t);
  f.local.issue.labels.push({ name: 'ai:manual-merge' });
  assert.equal((await f.run()).reason, 'manual_merge');
  const previous = await f.read();
  f.local.advance();
  assert.equal((await f.run('issue', { runId: 124 })).reason, 'base_changed');
  assert.equal((await f.run('issue', { ...resume, actor: 'reader' })).reason, 'manual_authority');
  assert.equal(f.local.modelCalls, 2);
  assert.equal((await f.run('issue', resume)).reason, 'manual_merge');
  const current = await f.read();
  assert.equal(f.local.git('rev-parse', current.evidence.head + '^1'), previous.evidence.head);
  assert.equal(current.evidence.base, f.local.git('rev-parse', 'main'));
  assert.equal(current.evidence.reviewed, current.evidence.validated);
  assert.equal(current.usage.base_refresh, 1);
  assert.equal(f.local.modelCalls, 3);
  assert.equal(f.local.prCount, 1);
  assert.equal(f.local.mergeCount, 0);
  assert.equal((await f.run('merge', { runId: 125 })).reason, 'manual_merge');
});
