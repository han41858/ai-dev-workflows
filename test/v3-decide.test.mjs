import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, relationHash } from '../src/v3/decide.ts';
import { shadow } from '../src/v3/shadow.ts';
import { Session, childEvidence, planFor } from '../src/session.ts';
import { resumeReason } from '../src/reconcile.ts';
import { GitHub } from '../src/github/client.ts';
import { decode, Journal } from '../src/github/journal.ts';
import { scope } from '../src/dependencies.ts';
import { proof, hash } from '../src/policy.ts';
import {
  state,
  comment,
  key,
  handoverFixture,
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
test('신규 개별 승인과 동시 라벨 우선순위, 이벤트 순서 및 불변성', () => {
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
  assert.equal(decide(x).target.developer, 'claude');
  action(x, 'develop');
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

// Normalize the signed v2 identity and the actual GitHub targets independently
// of decide(). These cases have no parent or prerequisite PRs.
function legacyTarget(record, tip, pr, ci, issues = []) {
  return {
    repo: record.repo,
    issue: record.issue,
    approval: record.approval,
    developer: record.developer,
    base: tip,
    head: pr?.head.sha,
    pull: pr?.number,
    run: ci?.id,
    attempt: ci?.run_attempt,
    plan: hash(JSON.stringify([null, [], [...issues].sort((a, b) => a - b), [], null])),
  };
}
function compareLegacy(x, v2, kind, change) {
  const { snapshot, compare } = shadow(x);
  const result = compare({ ...v2, snapshot });
  assert.equal(result.kind, kind, JSON.stringify(result));
  assert.equal(result.blocked, false);
  for (const [field, value] of Object.entries({ ...change, approval: 99 })) {
    const mismatch = compare({ ...v2, snapshot, target: { ...v2.target, [field]: value } });
    assert.equal(mismatch.blocked, true);
    assert.deepEqual(mismatch.target, [field]);
  }
}

test('전환 비교 · v2 CI 실패 기록과 실제 재실행 시도를 대조한다', async () => {
  const x = fixture(true);
  x.checkpoint.execution.status = 'ci_failed';
  const signed = comment({
    ...state,
    policy,
    status: 'ci_failed',
    pullNumber: 18,
    reviewed: ref,
    validated: ref,
  });
  const prior = decode(signed.body, state.repo, 17, key);
  const pr = { ...ready, draft: false };
  const api = new GitHub(pr.base.repo.full_name, 'stub');
  const { run: latest, jobs } = structuredClone(x.observation.candidate);
  api.list = async (path) => {
    if (path.startsWith('/actions/workflows/'))
      return [{ ...latest, pull_requests: [{ number: pr.number, head: pr.head }] }];
    assert.equal(path, '/actions/runs/42/attempts/2/jobs');
    return jobs;
  };
  const rerun = await api.ciRun(config, prior.head, prior.pullNumber);
  assert.equal(await api.ciJobs(config, prior.head, rerun), 'pass');
  assert.equal(resumeReason(prior, [], pr), undefined);
  const v2 = {
    action: 'wait',
    reason: prior.status,
    target: legacyTarget(prior, pr.base.sha, pr, rerun),
  };
  compareLegacy(x, v2, 'ci_rerun', { attempt: 1, run: 41, head: merged });
  x.observation.candidate.jobs[0].run_attempt = 1;
  const { snapshot, compare } = shadow(x);
  assert.equal(compare({ ...v2, snapshot }).blocked, true);
});

test('전환 비교 · 인계 뒤 기존 v2 PR 검사 결과와 머지된 PR 대상을 대조한다', async () => {
  const f = handoverFixture();
  f.prev.policy = policy;
  const journal = new Journal(f.api, 17, key);
  const prior = await journal.load();
  const pr = await f.api.call('/pulls/' + prior.pullNumber);
  const ci = await f.api.ciRun(f.policy, pr.head.sha, pr.number);
  const tip = await f.api.head(config.base);
  const target = legacyTarget(prior, tip, pr, ci);
  const x = fixture(true);
  x.config = f.policy;
  x.checkpoint.execution.status = prior.status;
  x.observation.base.commit.sha = tip;
  Object.assign(x.observation.issue, { state: 'closed', state_reason: 'completed' });
  x.observation.candidate = structuredClone({ pr, run: ci, jobs: f.jobs });
  x.completion = (
    await childEvidence(f.api, f.policy, key, policy, prior.issue, undefined, true)
  ).source;
  assert.equal(x.completion, 'handover');
  // #71 historical v2 path. Exercise the original read-only PR guard directly:
  // a newer entry point can stop before this guard without rewriting the journal.
  const session = new Session({ config: f.policy, repo: f.api }, journal, prior);
  const reason = await session.pull().then(
    () => assert.fail('v2 HEAD changed'),
    (error) => error.code,
  );
  const v2 = { action: 'human', reason, target };
  compareLegacy(x, v2, 'handover', { pull: 21, head: prior.head });
  delete x.completion;
  const { snapshot, compare } = shadow(x);
  assert.equal(compare({ ...v2, snapshot }).blocked, true);
});

test('전환 비교 · v2 선행 계획의 반환 순서만 달라진 경우를 구별한다', async () => {
  const x = fixture();
  x.issues = x.observation.relations.issues = [1, 2];
  checkpoint(x, {}, 'waiting_dependency');
  const nodes = [2, 1].map((number) => ({ ...issue, number }));
  const api = {
    repo: state.repo,
    call: async () => null,
    list: async (path) => (path === '/issues/17/dependencies/blocked_by' ? nodes : []),
  };
  const prior = {
    ...state,
    policy,
    status: 'waiting_dependency',
    head: undefined,
    base: undefined,
  };
  const previous = { issues: nodes.map((n) => n.number), pulls: [] };
  prior.plan = (await planFor(api, config, key, prior, issue)).plan;
  const record = decode(comment(prior).body, state.repo, 17, key);
  nodes.reverse();
  const reason = await planFor(api, config, key, record, issue).then(
    () => assert.fail('v2 order changed'),
    (e) => e.code,
  );
  const target = legacyTarget(record, base, undefined, undefined, previous.issues);
  const v2 = { action: 'human', reason, target, previous };
  compareLegacy(x, v2, 'dependency_order', { plan: record.plan, issue: 19 });
  const { snapshot, compare } = shadow(x);
  for (const issues of [
    [1, 3],
    [1, 2],
  ])
    assert.equal(compare({ ...v2, snapshot, previous: { issues, pulls: [] } }).blocked, true);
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
