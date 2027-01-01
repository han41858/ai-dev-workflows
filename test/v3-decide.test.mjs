import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, relationHash } from '../src/v3/decide.ts';
import { scope } from '../src/dependencies.ts';
import { proof, hash } from '../src/policy.ts';
import { identify } from '../src/github/operation.ts';
import {
  state,
  issue,
  grant,
  base,
  head,
  ready,
  merged,
  config,
} from './reconciliation-fixtures.mjs';
const policy = hash('config'),
  ref = proof(base, head);
const event = (id, name, kind = 'labeled') => ({
  ...grant,
  id,
  label: { name },
  event: kind,
  created_at: '2026-02-02T00:00:00Z',
});
function fixture(pr = false) {
  const root = {
    ...structuredClone(issue),
    repository_url: 'https://api.github.com/repos/' + config.repository,
  };
  const o = {
    kind: 'observed',
    issue: root,
    base: { name: config.base, commit: { sha: base }, protected: true },
    events: [grant],
    parent: null,
    parentEvents: [],
    relations: { parent: null, order: [], issues: [], pulls: [] },
    candidate: null,
  };
  const x = {
    observation: o,
    config,
    policy,
    checkpoint: null,
    writers: ['writer'],
    trigger: 1,
    lastEditedAt: null,
    issues: [],
    pulls: [],
    protectedChecks: true,
    turn: false,
    owned: true,
  };
  if (pr) {
    o.candidate = {
      pr: { ...structuredClone(ready), draft: false },
      run: {
        id: 42,
        run_attempt: 2,
        head_sha: head,
        event: 'pull_request',
        path: '.github/workflows/' + config.ci.workflow,
        head_repository: ready.head.repo,
        status: 'completed',
        conclusion: 'success',
      },
      jobs: config.ci.jobs.map((name) => ({
        name,
        head_sha: head,
        run_attempt: 2,
        conclusion: 'success',
      })),
    };
    checkpoint(x, { head, base, pullNumber: 18, validated: ref, reviewed: ref }, 'waiting_merge');
  }
  return x;
}
function checkpoint(x, evidence = {}, status = 'needs_human') {
  const o = x.observation;
  x.checkpoint = {
    version: 3,
    approval: { event: 1, developer: 'codex', policy },
    request: {
      repo: state.repo,
      issue: 17,
      scope: scope(o.issue),
      plan: relationHash(o.relations),
    },
    execution: { status, runId: 12, attempt: 1 },
    usage: { development_runs: 1 },
    evidence,
    interruptions: [],
  };
  return x.checkpoint;
}
const action = (x, expected) => assert.equal(decide(x).action, expected, JSON.stringify(decide(x)));
test('승인 갱신은 미착수 선행 대기의 새 권한자 라벨과 불변 조건을 요구한다', () => {
  const x = fixture();
  const { observation: o } = x;
  o.relations.pulls = [3];
  const c = checkpoint(x, {}, 'waiting_dependency');
  Object.assign(c.execution, { phase: 'preflight', reasonCode: 'predecessor' });
  c.usage = { requests: 0 };
  o.events.push(event(2, 'ai:develop', 'unlabeled'), event(3, 'ai:develop'));
  assert.equal(decide(x).reason, 'approval_evidence');
  x.untouchedBranch = true;
  assert.equal(decide(x).action, 'reapprove');
  assert.equal(decide(x).target.approval, 3);
  for (const [change, reason] of [
    [(v) => v.observation.events.splice(1, 1), 'approval_changed'],
    [(v) => v.observation.events.push(event(3, 'ai:develop')), 'approval_changed'],
    [(v) => (v.observation.events[2].actor = { login: 'reader' }), 'unapproved'],
    [(v) => v.observation.events.push(event(4, 'ai:develop', 'unlabeled')), 'unapproved'],
    [(v) => (v.observation.issue.body = '다른 요청'), 'scope_changed'],
    [(v) => (v.policy = hash('new policy')), 'policy_changed'],
    [(v) => v.observation.relations.pulls.push(4), 'sequence_changed'],
    [(v) => (v.observation.base.protected = false), 'approval_changed'],
    [(v) => (v.checkpoint.evidence.head = head), 'approval_changed'],
    [(v) => (v.checkpoint.usage.requests = 1), 'approval_changed'],
    [(v) => (v.checkpoint.usage.development_runs = 1), 'approval_changed'],
    [(v) => (v.checkpoint.execution.pending = { kind: 'push', sha: head }), 'uncertain'],
    [(v) => (v.checkpoint.execution.reservation = { id: 'reserved' }), 'uncertain'],
    [(v) => (v.untouchedBranch = false), 'approval_changed'],
    [(v) => (v.checkpoint = 'conflict'), 'checkpoint_conflict'],
    [(v) => (v.observation.issue.state = 'closed'), 'approval_changed'],
    [(v) => v.observation.issue.labels.push({ name: 'ai:stop' }), 'stopped'],
    [
      (v) => v.observation.events.push(event(4, 'ai:stop'), event(5, 'ai:stop', 'unlabeled')),
      'stop_confirmation',
    ],
  ]) {
    const altered = structuredClone(x);
    change(altered);
    assert.equal(decide(altered).reason, reason);
  }
  const stop = structuredClone(x);
  stop.observation.events.splice(
    1,
    2,
    event(2, 'ai:stop'),
    event(3, 'ai:stop', 'unlabeled'),
    event(4, 'ai:develop', 'unlabeled'),
    event(5, 'ai:develop'),
  );
  assert.equal(decide(stop).reason, 'stop_confirmation');
});

test('후보 재검증은 서명된 Draft, 재개 권한, 보류 사유와 잔여 한도를 확인한다', () => {
  const x = fixture(true);
  const { checkpoint: c, observation: o } = x;
  o.candidate.pr.draft = true;
  delete c.evidence.reviewed;
  delete c.evidence.validated;
  Object.assign(c.execution, {
    status: 'needs_human',
    phase: 'revision',
    reasonCode: 'developer_blocked',
    reasonDetailCode: 'missing_context',
  });
  assert.equal(decide(x).reason, 'resume_required');
  x.manual = { kind: 'resume', actor: 'writer' };
  assert.equal(decide(x).reason, 'revision_resume');
  action(x, 'validate');

  const other = structuredClone(x);
  other.observation.candidate.pr.head.sha = 'b'.repeat(64);
  assert.equal(decide(other).reason, 'state_conflict');

  c.execution.reasonDetailCode = 'edit_scope';
  assert.equal(decide(x).reason, 'resume_required');
  c.execution.reasonDetailCode = 'missing_context';
  o.candidate.pr.draft = false;
  assert.equal(decide(x).reason, 'resume_required');
  o.candidate.pr.draft = true;
  o.base.commit.sha = 'c'.repeat(64);
  assert.equal(decide(x).reason, 'revision_resume');
  o.candidate.pr.base.sha = 'd'.repeat(64);
  assert.equal(decide(x).reason, 'base_changed');
  o.candidate.pr.base.sha = base;
  c.usage.requests = x.config.limits.requests;
  assert.equal(decide(x).reason, 'budget_exhausted');
});
test('신규 개별 승인과 폐지된 라벨, 이벤트 순서 및 불변성', () => {
  const x = fixture(),
    o = x.observation;
  o.events.push(event(2, 'ai:develop:claude'));
  o.issue.labels.push({ name: 'ai:develop:claude' });
  const before = structuredClone(x);
  action(x, 'develop');
  assert.equal(decide(x).target.developer, 'codex');
  assert.deepEqual(x, before);
  o.events.reverse();
  assert.deepEqual(decide(x), decide(before));
  o.issue.labels.shift();
  action(x, 'hold');
  x.trigger = 2;
  action(x, 'hold');
  o.issue.labels.push({ name: 'ai:develop' });
  x.trigger = 1;
  x.writers = [];
  action(x, 'hold');
});
test('미확인·충돌·예약·중단을 새 작업보다 먼저 처리한다', () => {
  const x = fixture(true);
  x.observation.issue.labels.push({ name: 'ai:stop' });
  action(x, 'hold');
  x.checkpoint.execution.reservation = { id: hash('op'), kind: 'merge' };
  action(x, 'reconcile');
  x.checkpoint = 'conflict';
  action(x, 'human');
  for (const kind of ['unavailable', 'partial'])
    action({ ...x, checkpoint: null, observation: { kind, code: 'github_404' } }, 'wait');
});
test('선행 집합과 순차 순서를 분리하고 전체 증빙을 요구한다', () => {
  const x = fixture(),
    o = x.observation;
  o.relations = { parent: 7, order: [8, 17, 4], issues: [9, 8], pulls: [3] };
  o.parent = { number: 7, state: 'open', labels: [{ name: 'ai:sequential' }] };
  o.parentEvents = [event(6, 'ai:sequential')];
  const c = checkpoint(x, {}, 'waiting_dependency');
  c.request.plan = relationHash(o.relations, 6);
  c.request.parentOrder = hash(JSON.stringify([7, o.relations.order]));
  assert.deepEqual(decide(x).missing, { issues: [8, 9], pulls: [3] });
  o.relations.issues.reverse();
  x.issues = [9, 8];
  action(x, 'wait');
  x.pulls = [3];
  action(x, 'develop');
  o.relations.order.reverse();
  action(x, 'human');
});
test('후보 없는 중단은 새 개발과 다르며 추가 시도는 지정한 실행에 한정한다', () => {
  const x = fixture(),
    c = checkpoint(x);
  action(x, 'human');
  c.usage.development_runs = config.limits.attempts;
  x.manual = { actor: 'writer', kind: 'develop', source: '12/2' };
  action(x, 'human');
  x.manual.source = '12/1';
  action(x, 'develop');
  c.usage.manual_development = 1;
  action(x, 'human');
  c.usage.manual_development = 0;
  c.usage.requests = config.limits.requests - 1;
  action(x, 'human');
});
test('현재 기준과 HEAD의 검증·리뷰, 최신 시도 필수 Job, 보호 조건과 머지 차례', () => {
  const x = fixture(true),
    c = x.checkpoint,
    o = x.observation;
  action(x, 'queue_merge');
  x.turn = true;
  action(x, 'merge');
  x.protectedChecks = false;
  action(x, 'hold');
  x.protectedChecks = true;
  o.candidate.jobs[0].run_attempt = 1;
  action(x, 'wait');
  o.candidate.jobs[0].run_attempt = 2;
  o.candidate.run.status = 'in_progress';
  action(x, 'wait');
  x.turn = false;
  delete c.evidence.reviewed;
  action(x, 'review');
  delete c.evidence.validated;
  action(x, 'validate');
  o.candidate.pr.head.sha = merged;
  action(x, 'human');
});
test('실패한 최신 CI 시도만 보완하며 기준 변경 시 차례를 반환한다', () => {
  const x = fixture(true),
    o = x.observation;
  x.checkpoint.execution.status = 'ci_failed';
  o.candidate.run.conclusion = 'failure';
  o.events.push(event(2, 'ai:stop'), event(3, 'ai:stop', 'unlabeled'));
  x.manual = { kind: 'ci', actor: 'writer', source: '42/1', head, failureVerified: true };
  action(x, 'human');
  x.manual.source = '42/2';
  action(x, 'repair');
  x.checkpoint.approval.confirmedStop = 2;
  o.base.commit.sha = merged;
  action(x, 'hold');
  delete x.manual;
  x.checkpoint.execution.status = 'waiting_merge';
  x.turn = true;
  action(x, 'release');
  x.turn = false;
  action(x, 'refresh');
  x.checkpoint.usage.base_refresh = config.limits.refreshes;
  action(x, 'human');
});
test('프리뷰를 먼저 게시하고 동일 배포의 확인과 수동 머지 해제를 각각 요구한다', () => {
  const x = fixture(true),
    o = x.observation;
  o.events.push(event(2, 'preview'), event(3, 'ai:manual-merge'));
  o.issue.labels.push({ name: 'preview' }, { name: 'ai:manual-merge' });
  x.preview = { head, identityHash: hash('deploy'), urlHash: hash('url') };
  action(x, 'publish_preview');
  x.checkpoint.evidence.preview = { ...x.preview, published: '2026-01-01T00:00:00Z' };
  action(x, 'wait');
  o.issue.labels.splice(1, 1);
  o.events.push(event(4, 'preview', 'unlabeled'));
  assert.equal(decide(x).reason, 'manual_merge');
  o.issue.labels.pop();
  o.events.push(event(5, 'ai:manual-merge', 'unlabeled'));
  action(x, 'queue_merge');
  x.preview.identityHash = hash('other');
  action(x, 'publish_preview');
});
test('이미 머지된 PR의 늦은 재개는 인계 이전 상태를 덮어쓰지 않는다', () => {
  const x = fixture(true),
    o = x.observation,
    c = x.checkpoint;
  Object.assign(o.candidate.pr, { merged: true, state: 'closed', merge_commit_sha: merged });
  x.reachable = merged;
  x.manual = { actor: 'writer', kind: 'resume' };
  action(x, 'record_merge');
  c.evidence.mergedSha = merged;
  action(x, 'close');
  o.issue.state = 'closed';
  o.issue.state_reason = 'completed';
  action(x, 'complete');
  c.execution.status = 'ci_failed';
  o.candidate.pr.head.sha = 'f'.repeat(40);
  action(x, 'hold');
  delete c.evidence.mergedSha;
  x.completion = 'handover';
  action(x, 'hold');
  x.config = { ...config, dependencies: { githubCompletion: true } };
  action(x, 'done');
  o.issue.state_reason = 'not_planned';
  action(x, 'hold');
});
test('대조는 다른 HEAD의 머지를 확인하되 이전 승인으로 완료하지 않는다', () => {
  const x = fixture(true);
  const { pr, run, jobs } = x.observation.candidate;
  const amended = 'f'.repeat(40);
  Object.assign(pr, { merged: true, state: 'closed', merge_commit_sha: merged });
  pr.head.sha = amended;
  run.head_sha = amended;
  for (const job of jobs) job.head_sha = amended;
  x.reachable = merged;
  x.checkpoint.execution.status = 'waiting_ci';
  assert.equal(decide(x).reason, 'merged_head_changed');
  x.checkpoint.execution.status = 'ci_failed';
  assert.equal(decide(x).reason, 'merge_evidence');
  x.checkpoint.execution.status = 'waiting_ci';
  x.checkpoint.evidence.mergedSha = merged;
  assert.equal(decide(x).reason, 'merge_evidence');
  delete x.checkpoint.evidence.mergedSha;
  const reviewed = x.checkpoint.evidence.reviewed;
  delete x.checkpoint.evidence.reviewed;
  assert.equal(decide(x).reason, 'merge_evidence');
  x.checkpoint.evidence.reviewed = reviewed;
  x.reachable = undefined;
  assert.equal(decide(x).reason, 'merge_evidence');
  x.reachable = merged;
  run.conclusion = 'failure';
  assert.equal(decide(x).reason, 'merge_evidence');
  run.conclusion = 'success';
  pr.head.ref = 'other';
  assert.equal(decide(x).reason, 'merge_evidence');
});

test('실행권이 없거나 알 수 없는 상태에서 모델 호출과 머지를 금지한다', () => {
  const x = fixture();
  x.owned = false;
  action(x, 'wait');
  const y = fixture(true);
  y.checkpoint.execution.status = 'unexpected';
  action(y, 'human');
  y.checkpoint.execution.status = 'waiting_merge';
  y.observation.candidate.pr.base.sha = merged;
  action(y, 'wait');
});
test('현재 중단 라벨과 해제 뒤에 필요한 재개 승인을 구별한다', () => {
  const x = fixture(),
    o = x.observation;
  checkpoint(x, {}, 'stopped');
  o.events.push(event(2, 'ai:stop'), event(3, 'ai:stop', 'unlabeled'));
  action(x, 'hold');
  x.manual = { kind: 'resume', actor: 'reader' };
  action(x, 'hold');
  x.manual.actor = 'writer';
  action(x, 'develop');
  o.issue.labels.push({ name: 'ai:stop' });
  action(x, 'hold');
});
test('보류 라벨 무단 해제와 프리뷰 발행 전 확인은 무효다', () => {
  const x = fixture(true),
    o = x.observation;
  o.events.push(event(2, 'ai:manual-merge'), {
    ...event(3, 'ai:manual-merge', 'unlabeled'),
    actor: { login: 'reader' },
  });
  action(x, 'hold');
  o.events.push(event(4, 'preview'), event(5, 'preview', 'unlabeled'));
  x.preview = { head, identityHash: hash('deployment'), urlHash: hash('url') };
  x.checkpoint.evidence.preview = { ...x.preview, published: '2026-03-01T00:00:00Z' };
  action(x, 'wait');
});
test('명시적 독립 리뷰는 검증된 동일 후보에서 한 번만 허용한다', () => {
  const x = fixture(true),
    c = x.checkpoint;
  c.execution.status = 'needs_human';
  c.execution.reasonCode = 'review_blocked';
  delete c.evidence.reviewed;
  c.usage.development_runs = config.limits.attempts;
  x.manual = { kind: 'review', actor: 'writer', head: merged };
  action(x, 'human');
  x.manual.head = head;
  action(x, 'review');
  c.usage.manual_review = 1;
  action(x, 'human');
});
test('머지 차례에서 새 개발·수정·프리뷰 게시를 실행하지 않는다', () => {
  const x = fixture();
  x.turn = true;
  action(x, 'release');
  const y = fixture(true);
  y.turn = true;
  y.observation.issue.labels.push({ name: 'preview' });
  y.preview = { head, identityHash: hash('id'), urlHash: hash('url') };
  action(y, 'release');
});
test('서명된 요청과 정책 불일치는 실행 승인을 이월하지 않는다', () => {
  const x = fixture(true);
  x.observation.issue.title = 'changed';
  assert.equal(decide(x).reason, 'scope_changed');
  x.policy = hash('new');
  assert.equal(decide(x).reason, 'policy_changed');
});

test('실제 관측 결과와 서명 체크포인트를 읽은 뒤 판정 자체는 외부 호출 없이 반복한다', async (t) => {
  const { observe } = await import('../src/v3/observe.ts');
  const { CheckpointJournal } = await import('../src/github/checkpoint.ts');
  const x = fixture();
  const o = x.observation;
  let row,
    requests = 0;
  const api = {
    repo: config.repository,
    list: async () => (row ? [row] : []),
    call: async (path, method, payload) => {
      requests++;
      if (method === 'POST') {
        row = { id: 31, user: { login: 'github-actions[bot]' }, body: payload.body };
        return row;
      }
      if (path === '/issues/17') return { ...o.issue, title: 'issue', body: null };
      if (path === '/branches/' + config.base) return o.base;
      if (path.startsWith('/issues/17/parent')) return null;
      return path.startsWith('/issues/17/events') ? [grant] : [];
    },
  };
  x.observation = await observe(api, config, 17);
  assert.equal(x.observation.kind, 'observed');
  const first = decide(x);
  assert.equal(first.action, 'develop');
  const journal = new CheckpointJournal(api, 17, 'x'.repeat(32));
  await journal.save({
    ...state,
    policy,
    scope: scope(x.observation.issue),
    status: 'waiting_dependency',
    plan: first.target.plan,
    head: undefined,
  });
  x.checkpoint = await journal.load();
  delete x.trigger;
  const prior = requests;
  t.mock.method(globalThis, 'fetch', () => assert.fail('network'));
  t.mock.method(Date, 'now', () => assert.fail('clock'));
  assert.deepEqual(decide(x), first);
  assert.deepEqual(decide(x), first);
  assert.equal(requests, prior);
});
test('최초 기준 저장 전 승인과 같거나 늦은 편집 및 미확인 이력을 보류한다', () => {
  const x = fixture();
  x.observation.events = [event(1, 'ai:develop')];
  for (const edit of ['2026-02-02T00:00:00Z', '2026-02-03T00:00:00Z', 'invalid', undefined]) {
    x.lastEditedAt = edit;
    action(x, 'human');
  }
  x.lastEditedAt = '2026-02-01T00:00:00Z';
  action(x, 'develop');
  checkpoint(x, {}, 'waiting_dependency');
  x.lastEditedAt = '2026-02-03T00:00:00Z';
  action(x, 'human');
});
test('리뷰 보류 뒤 권한자의 일반 재개는 남은 기본 한도에서 검증된 후보만 재검토한다', () => {
  const x = fixture(true),
    c = x.checkpoint;
  delete c.evidence.reviewed;
  c.execution.status = 'needs_human';
  c.execution.reasonCode = 'review_blocked';
  action(x, 'human');
  x.manual = { kind: 'resume', actor: 'reader' };
  action(x, 'hold');
  x.manual.actor = 'writer';
  action(x, 'review');
  c.usage.requests = config.limits.requests;
  action(x, 'human');
  c.usage.requests = 1;
  c.usage.development_runs = config.limits.attempts;
  action(x, 'human');
  c.usage.development_runs = 1;
  delete c.evidence.validated;
  action(x, 'human');
});
test('완료 이슈는 정책 변경 뒤에도 실제 머지와 기록이 일치할 때만 종결한다', () => {
  const x = fixture(true),
    o = x.observation;
  Object.assign(o.candidate.pr, { state: 'closed', merged: true, merge_commit_sha: merged });
  Object.assign(o.issue, { state: 'closed', state_reason: 'completed' });
  x.checkpoint.evidence.mergedSha = merged;
  x.checkpoint.execution.status = 'completed';
  x.reachable = merged;
  x.policy = hash('new');
  action(x, 'done');
  o.candidate.pr.merge_commit_sha = base;
  action(x, 'hold');
});

test('사람 확인과 실패 뒤 새 중단은 검증을 마친 후보의 명시적 재개만 허용한다', () => {
  for (const status of ['needs_human', 'failed']) {
    const x = fixture(true);
    Object.assign(x.checkpoint.execution, { status, reasonCode: 'execution_error' });
    x.observation.events.push(event(2, 'ai:stop'), event(3, 'ai:stop', 'unlabeled'));
    assert.equal(decide(x).reason, 'stop_confirmation');
    x.manual = { kind: 'resume', actor: 'writer' };
    action(x, 'queue_merge');
    delete x.checkpoint.evidence.reviewed;
    assert.equal(decide(x).reason, 'resume_required');
  }
});

test('자기 저장소는 라벨 누락·해제 후에도 자동 머지를 예약하거나 실행하지 않는다', () => {
  for (const repo of [
    'han41858/ai-dev-workflows',
    'han41858/AI-DEV-WORKFLOWS',
    'example/automatic',
  ]) {
    for (const removed of [false, true]) {
      const x = structuredClone(fixture(true));
      const o = x.observation;
      x.config.repository = x.checkpoint.request.repo = repo;
      o.issue.repository_url = 'https://api.github.com/repos/' + repo;
      const { pr, run } = o.candidate;
      pr.head.repo.full_name = pr.base.repo.full_name = run.head_repository.full_name = repo;
      pr.body = '<!-- ai-dev-workflows ' + repo + ' issue 17 -->';
      if (removed)
        o.events.push(event(2, 'ai:manual-merge'), event(3, 'ai:manual-merge', 'unlabeled'));
      for (const turn of [false, true]) {
        x.turn = turn;
        if (repo === 'example/automatic') action(x, turn ? 'merge' : 'queue_merge');
        else {
          assert.equal(decide(x).reason, 'manual_merge');
          action(x, 'hold');
        }
      }
    }
  }
});

test('게시 복구는 현재 후보의 푸시 확인 기록과 명시적 재개를 요구한다', () => {
  const x = fixture();
  checkpoint(x, { base, head }, 'developing');
  const c = x.checkpoint;
  c.execution.phase = 'publication';
  c.usage.write_push = 1;
  c.execution.receipts = [identify(c, { kind: 'push', sha: head, sequence: 1 }).id];
  assert.equal(decide(x).reason, 'candidate_missing');
  x.manual = { kind: 'resume', actor: 'writer' };
  assert.equal(decide(x).action, 'validate');
  assert.equal(decide(x).target.head, head);
  x.observation.base.commit.sha = 'f'.repeat(40);
  assert.equal(decide(x).action, 'refresh');
  c.usage.base_refresh = x.config.limits.refreshes;
  assert.equal(decide(x).reason, 'budget_exhausted');
  c.usage.base_refresh = 0;
  c.execution.receipts = [identify(c, { kind: 'push', sha: head, sequence: 2 }).id];
  assert.equal(decide(x).reason, 'candidate_missing');
});
