import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile, resumeReason, reconcileSignal } from '../src/reconcile.ts';
import { Journal, encode, decode } from '../src/github/journal.ts';
import { GitHub } from '../src/github/client.ts';
import { planFor, scope } from '../src/session.ts';
import { run } from '../src/pipeline.ts';
import { Halt, hash } from '../src/policy.ts';
import { project, readConfig } from './fixtures.mjs';
const config = JSON.parse(readConfig('automatic'));
const key = 'x'.repeat(32),
  now = Date.now();
const old = new Date(now - 600000).toISOString();
const issue = {
  number: 17,
  repository_url: 'local',
  state: 'open',
  created_at: old,
  labels: [{ name: 'ai:develop' }],
};
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  merged = 'c'.repeat(40);
const grant = {
  id: 1,
  event: 'labeled',
  actor: { login: 'writer' },
  label: { name: 'ai:develop' },
};
const state = {
  repo: config.repository,
  version: 1,
  issue: 17,
  approval: 1,
  runId: 12,
  attempt: 1,
  status: 'developing',
  updatedAt: old,
  developer: 'codex',
  phase: 'development',
  counts: { requests: 1 },
  base,
  head,
  policy: 'p',
  scope: scope(issue),
};
const comment = (s, signingKey = key) => ({
  user: { login: 'github-actions[bot]' },
  id: 32,
  body: encode(s, signingKey),
});
const repo = { full_name: config.repository };
const ready = {
  number: 18,
  head: { sha: head, ref: 'ai/issue-17', repo },
  base: { sha: base, ref: config.base, repo },
  state: 'open',
  merged: false,
  body: '<!-- ai-dev-workflows ' + config.repository + ' issue 17 -->',
};
const completed = { ...ready, state: 'closed', merged: true, merge_commit_sha: merged };
function mock(s, conclusion, pr = ready, rejection) {
  const history = conclusion
    ? [
        {
          status: 'completed',
          event: 'issues',
          head_branch: config.base,
          created_at: old,
          display_title: 'AI 자동 개발 · 이슈 #17',
          conclusion,
        },
      ]
    : [];
  const posted = [];
  const api = {
    repo: config.repository,
    writer: async () => true,
    ci: async () => 'pass',
    async list(path) {
      if (path.includes('/runs?')) return history;
      if (path.includes('state=open')) return [issue];
      if (path.includes('state=closed')) return [];
      if (path.endsWith('/comments')) return s ? [comment(s)] : [];
      if (path.endsWith('/events')) return [grant];
      throw Error(path);
    },
    async call(path, method, body) {
      if (path === '/pulls/18') return pr;
      assert.equal(path, '/actions/workflows/ai-development.yml/dispatches');
      assert.equal(method, 'POST');
      posted.push(body);
      if (rejection) throw rejection;
      history.unshift({
        status: 'queued',
        head_branch: config.base,
        display_title: '다른 제목 · 이슈 #17',
      });
    },
  };
  return {
    posted,
    history,
    scan: (summary, automatic) => reconcile(api, config, key, now, undefined, summary, automatic),
  };
}
for (const [s, conclusion, reason] of [
  [state, 'cancelled', 'interrupted'],
  [{ ...state, status: 'waiting_merge', pullNumber: 18 }, 'failure', 'queue'],
]) {
  test('독립 대조 · ' + reason + ' 재개를 실행 중에는 중복 요청하지 않는다', async () => {
    const { scan, posted } = mock(s, conclusion);
    assert.equal((await scan())[0].reason, reason);
    assert.deepEqual(await scan(), []);
    assert.deepEqual(posted, [{ ref: config.base, inputs: { issue: '17', resume: 'false' } }]);
  });
}
test('독립 대조 · 거부된 재확인 요청은 이슈 번호와 사유 코드를 남기고 실패한다', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  const rejection = new Halt('github_422', 'GitHub POST HTTP 422');
  const { scan, posted } = mock(state, 'cancelled', ready, rejection);
  const summary = [];
  await assert.rejects(
    scan((line) => summary.push(line)),
    { code: 'dispatch_incomplete' },
  );
  assert.equal(posted.length, 1);
  assert.deepEqual(lines, ['이슈 #17 · 재확인 요청 실패 · github_422']);
  assert.deepEqual(summary, ['- 이슈 #17 · 재확인 요청 실패 · github_422']);
});
test('수동 머지 완료만 종료 처리로 넘기고 잘못된 대상과 오래된 HEAD, 중단은 건너뛴다', async () => {
  const manual = { ...state, status: 'waiting_merge', reasonCode: 'manual_merge', pullNumber: 18 };
  for (const pr of [
    ready,
    { ...ready, state: 'closed' },
    { ...completed, base: { ...completed.base, ref: 'other' } },
    { ...completed, head: { ...ready.head, sha: base } },
  ]) {
    assert.deepEqual(
      (await mock(manual, 'success', pr).scan()).map((x) => x.reason),
      pr === ready ? ['hold_changed'] : [],
    );
  }
  assert.equal((await mock(manual, 'success', completed).scan())[0].reason, 'completion');
  assert.equal(
    resumeReason(
      { ...manual, status: 'needs_human', pending: { kind: 'merge', sha: head } },
      [],
      completed,
    ),
    undefined,
  );
  for (const status of ['stopped', 'failed', 'ci_failed', 'completed', 'needs_human']) {
    assert.deepEqual(await mock({ ...state, status }, 'success').scan(), []);
  }
});
test('서명된 댓글은 표시 문구에서 독립적이고 다른 이슈, 키, 이전 형식과 변조는 거부한다', () => {
  const body = encode(state, key);
  assert.deepEqual(decode(body.replace('개발 및 검증 중', '새 표시'), state.repo, 17, key), state);
  const blob = body.split('-ai-state:')[1].split(' -->')[0];
  const data = JSON.parse(Buffer.from(blob, 'base64'));
  assert.equal(data.common.version, 1);
  assert.equal(Object.hasOwn(data.common, 'model'), false);
  data.engine.counts = {};
  for (const args of [
    [body, state.repo, 16, key],
    [body, state.repo, 17, key + 'x'],
    [body.replace(blob, Buffer.from(JSON.stringify(data)).toString('base64')), state.repo, 17, key],
    [body.replace(blob, 'e30='), state.repo, 17, key],
  ]) {
    assert.throws(() => decode(...args), { code: 'state_incompatible' });
  }
});
test('선행 이슈는 완료, 동일 HEAD 리뷰, 실머지, CI를 모두 확인하고 순환은 차단한다', async () => {
  const next = { ...state, issue: 19 };
  const prev = {
    ...state,
    status: 'completed',
    mergedSha: merged,
    pullNumber: 18,
    validated: base + ':' + head,
    reviewed: base + ':' + head,
  };
  const api = {
    repo: state.repo,
    ci: async () => 'pass',
    call: async (path) =>
      path.endsWith('/parent')
        ? null
        : path === '/issues/17'
          ? { ...issue, state: 'closed', state_reason: 'completed' }
          : completed,
    list: async (path) =>
      path.endsWith('/comments')
        ? [comment(prev)]
        : path === '/issues/19/dependencies/blocked_by'
          ? [issue]
          : [],
  };
  const attempt = () => planFor(api, config, key, next, { ...issue, number: 19 });
  assert.equal((await attempt()).ready, true);
  api.ci = async () => 'failed';
  assert.equal((await attempt()).ready, false);
  api.ci = async () => 'pass';
  prev.reviewed = base + ':' + base;
  assert.equal((await attempt()).ready, false);
  const oldList = api.list;
  api.list = (path) =>
    path === '/issues/17/dependencies/blocked_by' ? [{ ...issue, number: 19 }] : oldList(path);
  await assert.rejects(attempt(), { code: 'dependency_cycle' });
});
test('종료 요청이 반영되지 않으면 기존 PR과 머지를 유지하고 이슈 종료만 재개한다', async (t) => {
  const { rt, hooks, local } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  await run(rt, 'develop', hooks);
  const call = rt.repo.call;
  rt.repo.call = async (p, method, ...args) => {
    if (p === '/issues/7' && method === 'PATCH') throw Error('offline');
    return call(p, method, ...args);
  };
  const interrupted = await run(rt, 'complete', hooks);
  assert.equal(interrupted.status, 'merged');
  assert.equal(interrupted.pending.kind, 'close');
  rt.repo.call = call;
  assert.equal((await run(rt, 'develop', hooks)).status, 'completed');
  assert.deepEqual(
    [local.prCount, local.mergeCount, local.closeCount, local.modelCalls],
    [1, 1, 1, 2],
  );
});
test('같은 PR·저장소·HEAD의 최신 CI 시도와 모든 필수 Job 결과만 인정한다', async () => {
  const api = new GitHub(config.repository, 'mock');
  const candidate = {
    id: 1,
    run_attempt: 1,
    head_sha: head,
    head_repository: repo,
    event: 'pull_request',
    path: '.github/workflows/' + config.ci.workflow,
    pull_requests: [{ number: 18, head: { sha: head } }],
    status: 'completed',
    conclusion: 'success',
  };
  const jobs = [{ head_sha: head, run_attempt: 1, name: config.ci.jobs[0], conclusion: 'success' }];
  const runs = [candidate];
  api.list = async (path) => (path.endsWith('/jobs') ? jobs : runs);
  const check = () => api.ci(config, head, 18);
  assert.equal(await check(), 'pass');
  runs.push({ ...candidate, id: 2, head_sha: base, conclusion: 'failure' });
  assert.equal(await check(), 'pass');
  candidate.run_attempt = 2;
  assert.equal(await check(), 'unknown');
  jobs[0].run_attempt = 2;
  jobs[0].conclusion = 'skipped';
  assert.equal(await check(), 'failed');
  runs.push({ ...candidate, id: 3, status: 'queued' });
  assert.equal(await check(), 'waiting');
  assert.equal(await api.ci(config, head, 29), 'unknown');
});

test('상위 조율은 개별 승인과 동일한 순서·머지 증빙이 있는 작업만 완료로 집계한다', async (t) => {
  const { summarize } = await import('../src/reconcile.ts');
  const { hash } = await import('../src/policy.ts');
  const parent = {
    number: 11,
    repository_url: 'local',
    labels: [{ name: 'ai:sequential' }],
    state: 'open',
  };
  const child = { ...issue, state: 'closed', state_reason: 'completed' };
  const children = [child];
  const prev = {
    ...state,
    status: 'completed',
    mergedSha: merged,
    pullNumber: 18,
    validated: base + ':' + head,
    reviewed: base + ':' + head,
    policy: hash('raw'),
  };
  let summary,
    closed = 0;
  const api = {
    repo: state.repo,
    writer: async () => true,
    ci: async () => 'pass',
    list: async (path) => {
      if (path === '/issues/11/events') return [{ ...grant, label: { name: 'ai:sequential' } }];
      if (path === '/issues/11/sub_issues') return children;
      if (path === '/issues/17/comments') return [comment(prev)];
      if (path === '/issues/11/comments') return summary ? [summary] : [];
      return [];
    },
    call: async (path, method, body) => {
      if (path === '/issues/11' && method === 'PATCH') {
        closed++;
        return Object.assign(parent, body);
      }
      if (path === '/issues/11' || path === '/issues/17/parent') return parent;
      if (path === '/issues/17') return child;
      if (path === '/pulls/18') return completed;
      if (path.startsWith('/contents/')) return { content: Buffer.from('raw').toString('base64') };
      if (body?.body) {
        summary = { id: 1, user: { login: 'github-actions[bot]' }, ...body };
        return summary;
      }
      throw Error(path);
    },
  };
  const scan = () => summarize(api, config, key, prev.policy, 11);
  await planFor(api, config, key, prev, child);
  children.push({ ...issue, number: 19, labels: [] });
  await assert.rejects(planFor(api, config, key, prev, child), { code: 'sequence_changed' });
  await scan();
  assert.match(summary.body, /개발 승인 대기/);
  await t.test('사유 미분류인 중단 건은 진행표에 상태와 함께 표시한다', async () => {
    const original = api.list;
    try {
      api.list = async (path) =>
        path === '/issues/19/comments'
          ? [
              comment({
                ...state,
                issue: 19,
                status: 'needs_human',
                reasonCode: 'unknown',
                policy: prev.policy,
              }),
            ]
          : original(path);
      await scan();
      assert.match(summary.body, /#19 · needs_human \(unknown\)/);
    } finally {
      api.list = original;
    }
  });
  children.pop();
  await t.test(
    'duplicate_summary · 진행 댓글이 둘이면 완료 가능한 상위도 갱신하거나 닫지 않는다',
    async () => {
      const originalList = api.list;
      const previous = summary;
      api.list = async (path) =>
        path === '/issues/11/comments' ? [summary, { ...summary, id: 2 }] : originalList(path);
      try {
        await assert.rejects(scan(), { code: 'duplicate_summary' });
        assert.equal(summary, previous);
        assert.equal(closed, 0);
      } finally {
        api.list = originalList;
      }
    },
  );
  parent.labels.push({ name: 'ai:develop:claude' });
  await scan();
  assert.equal(closed, 0);
  parent.labels.pop();
  api.ci = async () => 'failed';
  await scan();
  assert.equal(closed, 0);
  api.ci = async () => 'pass';
  await scan();
  await scan();
  assert.equal(closed, 1);
  assert.match(summary.body, /1\/1/);
});

test('실행 기록이 없는 승인과 확인 대기 중인 프리뷰는 자동 요청하지 않는다', async () => {
  for (const prior of [undefined, 'startup_failure', 'success']) {
    const messages = [];
    const { scan, posted } = mock(undefined, prior);
    assert.deepEqual(await scan((line) => messages.push(line)), []);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /이슈 #17.*개발 라벨.*다시/);
    assert.deepEqual(posted, []);
  }
  const preview = {
    ...state,
    status: 'waiting_merge',
    phase: 'preview',
    pullNumber: 18,
    reasonCode: 'waiting_preview',
  };
  assert.deepEqual(await mock(preview, 'success').scan(), []);
  assert.equal((await mock(preview, 'success', completed).scan())[0].reason, 'completion');
  assert.equal(
    (await mock({ ...preview, reasonCode: 'building_preview' }, 'success').scan())[0].reason,
    'preview',
  );
});

test('순서 재확정은 다음 작업 한 건만 대상으로 하며 과거 완료의 최종 리뷰와 CI를 다시 검사한다', async () => {
  const parent = {
    number: 11,
    repository_url: 'local',
    state: 'open',
    labels: [{ name: 'ai:sequential' }],
  };
  const previous = {
    ...state,
    status: 'completed',
    parentOrder: 'old',
    mergedSha: merged,
    pullNumber: 18,
    reviewed: base + ':' + head,
    validated: base + ':' + head,
  };
  const child = { ...issue, state: 'closed', state_reason: 'completed' };
  const next = { ...issue, number: 19 };
  const siblings = [child, next, { ...next, number: 20 }];
  const api = {
    repo: state.repo,
    writer: async () => true,
    ci: async () => 'pass',
    list: async (path) => {
      if (path === '/issues/11/events') return [{ ...grant, label: parent.labels[0] }];
      if (path === '/issues/11/sub_issues') return siblings;
      if (path === '/issues/17/comments') return [comment(previous)];
      return [];
    },
    call: async (path) =>
      path.endsWith('/parent') ? parent : path === '/issues/17' ? child : completed,
  };
  const waiting = {
    issue: 19,
    status: 'waiting_dependency',
    parentOrder: 'old',
    policy: state.policy,
    plan: 'old',
  };
  const confirm = (order, s = { ...waiting }) => planFor(api, config, key, s, next, order);
  await assert.rejects(confirm(), { code: 'sequence_changed' });
  await assert.rejects(confirm('11/17,20,19'), { code: 'sequence_changed' });
  const s = { ...waiting };
  const selected = await confirm('11/17,19,20', s);
  assert.ok(selected.ready);
  s.plan = selected.plan;
  assert.ok((await confirm(undefined, s)).ready);
  api.ci = async () => 'failed';
  assert.equal((await confirm(undefined, s)).ready, false);
  api.ci = async () => 'pass';
  previous.reviewed = undefined;
  assert.equal((await confirm('11/17,19,20')).ready, false);
  siblings.reverse();
  await assert.rejects(confirm(undefined, s), { code: 'sequence_changed' });
});

test('중단된 선행 이슈의 별도 PR 머지 후 대기 작업을 재요청하고 머지 전에도 근거를 재확인한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.dependencies = { body: true, githubCompletion: true };
  local.issue.body = '선행 이슈: #17';
  hooks.runner = () => ({ ok: true });
  const prev = {
    ...state,
    policy: rt.policySHA,
    status: 'needs_human',
    head: undefined,
    reasonCode: 'developer_blocked',
  };
  const child = { ...issue, repository_url: local.issue.repository_url, node_id: 'I17' };
  const api = rt.repo;
  const list = api.list,
    call = api.call;
  const sent = [];
  const direct = {
    ...completed,
    number: 21,
    merged_at: new Date(now).toISOString(),
    body: 'Closes #17',
    head: { ref: 'feature/fix', repo },
    merge_commit_sha: local.git('rev-parse', config.base),
  };
  let links = [];
  api.closingPulls = async () => links;
  api.list = async (path, ...args) => {
    if (path === '/issues/17/comments') return [comment(prev, rt.key)];
    if (path === '/pulls?state=open&head=example%3Aai%2Fissue-17') return [];
    if (path === '/issues/17/dependencies/blocked_by' || path.startsWith('/actions/')) return [];
    if (path.startsWith('/issues?'))
      return path === '/issues?state=open&labels=ai%3Adevelop' ? [local.issue] : [];
    return list(path, ...args);
  };
  api.call = async (path, method, body, ...args) => {
    if (path === '/issues/17') return child;
    if (path === '/pulls/21') return direct;
    if (path.endsWith('/dispatches')) return sent.push(body);
    return call(path, method, body, ...args);
  };
  const summaries = [];
  const scan = () =>
    reconcile(api, rt.config, rt.key, now, undefined, (line) => summaries.push(line));
  const waiting = await run(rt, 'develop', hooks);
  assert.equal(waiting.status, 'waiting_dependency');
  assert.match(waiting.reason, /선행 이슈 #17/);
  assert.equal(local.modelCalls, 0);
  Object.assign(child, { state: 'closed', state_reason: 'completed' });
  await scan();
  assert.equal(sent.length, 0);
  assert.match(summaries[0], /이슈 #7.*#17.*PR/);
  links = [21];
  await scan();
  assert.deepEqual(sent, [{ ref: config.base, inputs: { issue: '7', resume: 'false' } }]);
  const resumed = await run({ ...rt, runId: 124, triggerLabel: undefined }, 'develop', hooks);
  assert.equal(resumed.status, 'waiting_merge');
  assert.equal(resumed.reason, undefined);
  links = [];
  const blocked = await run(rt, 'complete', hooks);
  assert.equal(blocked.status, 'waiting_dependency');
  assert.match(blocked.reason, /#17.*PR/);
  assert.equal(local.mergeCount, 0);
});

function directFixture() {
  const child = { ...issue, state: 'closed', state_reason: 'completed', node_id: 'I17' };
  const prev = { ...state, status: 'needs_human' };
  const next = { ...issue, number: 19 };
  const policy = { ...config, dependencies: { githubCompletion: true } };
  const engine = { ...ready };
  const direct = {
    ...completed,
    number: 21,
    merged_at: new Date(now).toISOString(),
    head: { ref: 'feature/direct', repo },
    body: 'Closes #17',
  };
  const api = {
    repo: config.repository,
    head: async () => merged,
    closingPulls: async () => [21],
    list: async (p) =>
      p === '/issues/17/comments'
        ? [comment(prev)]
        : p === '/issues/19/dependencies/blocked_by'
          ? [child]
          : [],
    call: async (p) =>
      p.endsWith('/parent')
        ? null
        : p === '/issues/17'
          ? child
          : p === '/pulls/18'
            ? engine
            : p === '/pulls/21'
              ? direct
              : assert.fail(p),
  };
  const check = () => planFor(api, policy, key, { issue: 19, policy: state.policy }, next);
  return { child, prev, next, engine, direct, api, policy, check };
}

test('중단 시각보다 늦게 머지된 별도 종료 PR만 인정한다', async () => {
  const f = directFixture();
  for (const time of [new Date(now - 700000).toISOString(), old, undefined, null, 'invalid']) {
    f.direct.merged_at = time;
    assert.equal((await f.check()).ready, false, String(time));
  }
  f.direct.merged_at = new Date(now).toISOString();
  assert.ok((await f.check()).ready);
  f.prev.updatedAt = 'invalid';
  assert.equal((await f.check()).ready, false);
});

test('선행 이슈 본문 체크박스와 설정 변경을 각각 대기 사유로 구분한다', async () => {
  const f = directFixture();
  f.child.body = '- [ ] 확인';
  f.prev.scope = scope(f.child);
  f.child.body = '- [x] 확인';
  assert.match((await f.check()).reason, /제목.*본문/);
  f.child.body = '- [ ] 확인';
  assert.ok((await f.check()).ready);
  f.prev.policy = 'different';
  assert.match((await f.check()).reason, /ai-development.json/);
});

test('서명된 중단 상태와 별도 머지 증빙이 모두 필요하며 엔진 완료 검증은 우회하지 않는다', async () => {
  for (const status of ['needs_human', 'failed', 'ci_failed']) {
    const f = directFixture();
    f.prev.status = status;
    assert.ok((await f.check()).ready, status);
  }
  for (const change of [
    (f) => (f.child.state_reason = 'not_planned'),
    (f) => (f.child.labels = [{ name: 'ai:stop' }]),
    (f) => (f.prev.pending = { kind: 'push', sha: head }),
    (f) => (f.prev.mergedSha = merged),
    (f) => (f.prev.policy = 'other'),
    (f) => (f.child.title = 'changed'),
    (f) => (f.policy.dependencies.githubCompletion = false),
    (f) => (f.direct.head.ref = 'ai/issue-17'),
    (f) => (f.direct.body = ready.body),
    ...[
      'completed',
      'stopped',
      'developing',
      'reviewing',
      'waiting_merge',
      'waiting_ci',
      'merged',
      'waiting_dependency',
    ].map((status) => (f) => (f.prev.status = status)),
  ]) {
    const f = directFixture();
    change(f);
    assert.equal((await f.check()).ready, false, String(change));
  }
  const f = directFixture();
  const list = f.api.list;
  f.api.list = (p) => (p.startsWith('/pulls?state=open') ? [ready] : list(p));
  assert.equal((await f.check()).ready, false);
  f.api.list = list;
  f.prev.pullNumber = 18;
  assert.match((await f.check()).reason, /PR #18/);
  Object.assign(f.engine, { state: 'closed', merged: true });
  assert.equal((await f.check()).ready, false);
  f.engine.merged = false;
  assert.ok((await f.check()).ready);
  f.api.closingPulls = async () => [18];
  assert.equal((await f.check()).ready, false);
  f.api.list = async (p) =>
    p === '/issues/17/comments' ? [comment(f.prev), comment(f.prev)] : list(p);
  await assert.rejects(f.check(), { code: 'duplicate_state' });
});

for (const handover of [false, true])
  test(
    (handover ? '수동 인계' : '별도 PR') +
      ' · 순차 선행 직접 완료는 다음 작업과 진행표에만 반영하고 재확정·부모 종료를 허용하지 않는다',
    async () => {
      const { summarize } = await import('../src/reconcile.ts');
      const { hash } = await import('../src/policy.ts');
      const { api, policy, child, prev, next } = handover ? handoverFixture() : directFixture();
      const parent = { ...issue, number: 11, labels: [{ name: 'ai:sequential' }] };
      const children = [child, next];
      const list = api.list,
        call = api.call;
      let body;
      api.writer = async () => true;
      api.list = async (p) =>
        p === '/issues/11/events'
          ? [{ ...grant, label: parent.labels[0] }]
          : p === '/issues/11/sub_issues'
            ? children
            : list(p);
      api.call = async (p, m, b) => {
        if (p === '/issues/11/comments') {
          body = b.body;
          return;
        }
        if (p === '/issues/11') {
          assert.notEqual(m, 'PATCH');
          return parent;
        }
        if (p.endsWith('/parent')) return parent;
        return call(p);
      };
      prev.parentOrder = hash(JSON.stringify([11, [17, 19]]));
      const waiting = { issue: 19, policy: state.policy, status: 'waiting_dependency' };
      assert.ok((await planFor(api, policy, key, { ...waiting }, next)).ready);
      await assert.rejects(planFor(api, policy, key, { ...waiting }, next, '11/17,19'), {
        code: 'sequence_changed',
      });
      children.pop();
      prev.parentOrder = hash(JSON.stringify([11, [17]]));
      await summarize(api, policy, key, state.policy, 11);
      if (handover) {
        assert.match(body, /1\/1.*#17 · 완료\(수동 인계\)/s);
        return;
      }
      assert.match(body, /1\/1.*#17 · 완료\(직접 머지\)/s);
      const signedList = api.list;
      api.list = async (p) => (p === '/issues/17/comments' ? [] : signedList(p));
      await summarize(api, policy, key, state.policy, 11);
      assert.match(body, /1\/1.*완료\(GitHub\)/s);
      api.list = signedList;
      delete api.closingPulls;
      await summarize(api, policy, key, state.policy, 11);
      assert.match(body, /0\/1.*완료 근거 확인 필요/s);
    },
  );

test('모든 중단 상태는 사유가 없을 때도 서명된 상태와 표시용 헤더에 코드를 남긴다', async () => {
  for (const status of ['failed', 'needs_human', 'stopped', 'ci_failed']) {
    const journal = new Journal(
      {
        repo: state.repo,
        list: async () => [],
        call: async (_path, _verb, { body }) => ({
          id: 32,
          user: { login: 'github-actions[bot]' },
          body,
        }),
      },
      17,
      key,
    );
    await journal.save({ ...state, status });
    assert.match(journal.last.split('\n')[0], / · unknown$/);
    assert.equal(decode(journal.last, state.repo, 17, key).reasonCode, 'unknown');
  }
});

function handoff({ local, rt }) {
  const history = [
    {
      id: rt.runId,
      run_attempt: 1,
      display_title: 'AI 자동 개발 · 이슈 #7',
      head_branch: rt.config.base,
      status: 'completed',
      created_at: new Date(now - 1000).toISOString(),
      conclusion: 'success',
    },
  ];
  const posted = [];
  const { list, call } = rt.repo;
  rt.repo.list = async (path, ...args) => {
    if (path.includes('/runs?')) return history;
    if (path.startsWith('/issues?'))
      return path.includes('state=open&labels=ai%3Adevelop') ? [local.issue] : [];
    return list(path, ...args);
  };
  rt.repo.call = async (path, method, body, ...args) => {
    if (path !== '/actions/workflows/ai-development.yml/dispatches')
      return call(path, method, body, ...args);
    posted.push(body);
    history.unshift({ ...history[0], id: rt.runId + 1, status: 'queued' });
  };
  return {
    history,
    posted,
    scan: (automatic = true) =>
      reconcile(rt.repo, rt.config, rt.key, now, rt.policySHA, undefined, automatic),
  };
}
for (const trigger of ['CI 완료', '개발 종료', '수동 복구']) {
  test(trigger + ' · CI 경합 후 한 번만 인계하고 최신 HEAD를 머지한다', async (t) => {
    const f = project(t, 'automatic');
    const { local, rt, hooks } = f;
    hooks.runner = () => ({ ok: true });
    const first = await run(rt, 'develop', hooks);
    if (trigger === '개발 종료') local.advance();
    else local.ci = 'waiting';
    const waiting = await run(rt, 'complete', hooks);
    assert.equal(waiting.status, 'waiting_ci');
    if (trigger === '개발 종료') assert.notEqual(first.head, waiting.head);
    const calls = local.modelCalls;
    const { history, posted, scan } = handoff(f);
    history[0].status = 'in_progress';
    assert.deepEqual(await scan(), []);
    history[0].status = 'completed';
    if (trigger !== '개발 종료') assert.deepEqual(await scan(), []);
    local.ci = 'pass';
    if (trigger === '수동 복구') history[0].created_at = old;
    assert.equal((await scan(trigger !== '수동 복구'))[0].reason, 'ci');
    assert.deepEqual(await scan(), []);
    assert.equal(posted.length, 1);
    rt.runId++;
    delete rt.triggerLabel;
    rt.checkpoint = posted[0].inputs.checkpoint;
    if (trigger !== '수동 복구') assert.match(rt.checkpoint, /^[a-f0-9]{64}$/);
    assert.equal((await run(rt, 'develop', hooks)).head, waiting.head);
    assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
    assert.equal(local.mergeCount, 1);
    assert.equal(local.modelCalls, calls);
  });
}
test('프리뷰 완료 신호는 현재 HEAD 증빙이 준비됐을 때만 게시하고 늦은 요청은 무시한다', async (t) => {
  const f = project(t, 'automatic');
  const { local, rt, hooks } = f;
  hooks.runner = () => ({ ok: true });
  local.issue.labels.push({ name: 'preview' });
  const s = await run(rt, 'develop', hooks);
  let artifacts = [];
  const list = rt.repo.list;
  rt.repo.ciRun = async () => ({ id: 91, conclusion: 'success' });
  rt.repo.list = async (path, ...args) =>
    path.endsWith('/artifacts') ? artifacts : list(path, ...args);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'building_preview');
  const { scan, posted, history } = handoff(f);
  assert.deepEqual(await scan(), []);
  artifacts = [
    {
      name: 'preview',
      id: 31,
      expires_at: '2099-01-01',
      expired: false,
      workflow_run: { id: 91, head_sha: base },
    },
  ];
  assert.deepEqual(await scan(), []);
  artifacts[0].workflow_run.head_sha = s.head;
  assert.equal((await scan())[0].reason, 'preview');
  delete rt.triggerLabel;
  rt.runId++;
  rt.checkpoint = posted[0].inputs.checkpoint;
  await run(rt, 'develop', hooks);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'waiting_preview');
  history[0].status = 'completed';
  assert.deepEqual(await scan(), []);
  assert.equal(await run({ ...rt, runId: 125 }, 'develop', hooks), undefined);
  assert.equal(local.mergeCount, 0);
  assert.equal(local.modelCalls, 2);
});
test('수동 머지 이후에만 이슈 완료를 인계하고 모델과 머지를 반복하지 않는다', async (t) => {
  const f = project(t, 'manual');
  const { local, rt, hooks } = f;
  hooks.runner = () => ({ ok: true });
  const s = await run(rt, 'develop', hooks);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  const { scan, posted } = handoff(f);
  assert.deepEqual(await scan(), []);
  await rt.repo.call('/pulls/8/merge', 'PUT', { sha: s.head });
  assert.equal((await scan())[0].reason, 'completion');
  const next = {
    ...rt,
    runId: 124,
    triggerLabel: undefined,
    checkpoint: posted[0].inputs.checkpoint,
  };
  assert.equal((await run(next, 'develop', hooks)).status, 'completed');
  assert.equal(local.mergeCount, 1);
  assert.equal(local.closeCount, 1);
  assert.equal(local.modelCalls, 2);
});
test('서명 완료 전후의 순차 인계는 현재 순서와 실제 머지 및 CI를 다시 확인한다', async () => {
  const parent = { ...issue, number: 11, labels: [{ name: 'ai:sequential' }] };
  const child = { ...issue, state: 'closed', state_reason: 'completed' };
  const next = { ...issue, number: 19 };
  const parentOrder = hash(JSON.stringify([11, [17, 19]]));
  const prior = {
    ...state,
    status: 'merged',
    parentOrder,
    mergedSha: merged,
    pullNumber: 18,
    reviewed: base + ':' + head,
    validated: base + ':' + head,
  };
  const waiting = {
    ...state,
    issue: 19,
    status: 'waiting_dependency',
    parentOrder,
    head: undefined,
    base: undefined,
  };
  const posted = [];
  let ci = 'pass';
  let active = false;
  const api = {
    repo: state.repo,
    writer: async () => true,
    ci: async () => ci,
    list: async (path) => {
      if (path.includes('/runs?') && active)
        return [
          {
            id: prior.runId,
            run_attempt: prior.attempt,
            status: 'in_progress',
            head_branch: config.base,
            display_title: 'AI 자동 개발 · 이슈 #17',
          },
        ];
      if (path === '/issues/11/events') return [{ ...grant, label: parent.labels[0] }];
      if (path === '/issues/11/sub_issues') return [child, next];
      if (path === '/issues/17/comments') return [comment(prior)];
      if (path === '/issues/19/comments') return [comment(waiting)];
      if (path === '/issues/19/events') return [grant];
      if (path.includes('state=open&labels=ai%3Adevelop')) return [next];
      return [];
    },
    call: async (path, method, body) => {
      if (path.endsWith('/dispatches')) return posted.push(body);
      if (path.endsWith('/parent')) return parent;
      if (path === '/issues/17') return child;
      if (path === '/pulls/18') return completed;
      throw Error(path);
    },
  };
  const scan = () => reconcile(api, config, key, now, state.policy, undefined, true);
  assert.deepEqual(await scan(), []);
  prior.status = 'completed';
  ci = 'failed';
  assert.deepEqual(await scan(), []);
  ci = 'pass';
  prior.status = 'merged';
  active = true;
  let pauses = 0;
  const delayed = () =>
    reconcile(api, config, key, now, state.policy, undefined, true, async () => {
      pauses++;
    });
  assert.deepEqual(await delayed(), []);
  assert.equal(pauses, 1);
  assert.equal(posted.length, 0);
  prior.status = 'waiting_merge';
  assert.deepEqual(await delayed(), []);
  assert.equal(pauses, 1);
  prior.pending = { kind: 'merge', sha: head };
  pauses = 0;
  const work = await reconcile(api, config, key, now, state.policy, undefined, true, async (ms) => {
    delete prior.pending;
    assert.equal(ms, 25000);
    pauses++;
    active = false;
    prior.status = 'completed';
  });
  assert.equal(pauses, 1);
  assert.equal(work[0].reason, 'dependency');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].inputs.issue, '19');
});
test('CI 완료 직전 3분 이내 요청은 다음 대조까지 보류한다', async () => {
  const { scan, history } = mock({ ...state, status: 'waiting_ci', pullNumber: 18 }, 'success');
  history[0].created_at = new Date(now - 120000).toISOString();
  assert.deepEqual(await scan(), []);
  history[0].created_at = old;
  assert.equal((await scan())[0].reason, 'ci');
});

test('개발 종료 인계는 실행 중과 최근 미확정 요청을 지키고 현재 성공한 시도만 재개한다', async () => {
  const s = { ...state, status: 'waiting_ci', pullNumber: 18 };
  const { history, posted, scan } = mock(s, 'success');
  Object.assign(history[0], {
    status: 'in_progress',
    created_at: new Date(now - 1000).toISOString(),
    id: s.runId,
    run_attempt: 1,
  });
  assert.deepEqual(await scan(undefined, true), []);
  history[0].status = 'completed';
  history.unshift({ ...history[0], id: 19, conclusion: 'failure' });
  assert.deepEqual(await scan(undefined, true), []);
  history.shift();
  assert.equal((await scan(undefined, true))[0].reason, 'ci');
  assert.deepEqual(await scan(undefined, true), []);
  assert.equal(posted.length, 1);
  assert.match(posted[0].inputs.checkpoint, /^[a-f0-9]{64}$/);
});
test('정상 이벤트는 대기 상태 변화나 증빙 없이 실행을 반복하지 않는다', async () => {
  for (const status of [
    'completed',
    'needs_human',
    'failed',
    'ci_failed',
    'stopped',
    'developing',
    'waiting_merge',
  ]) {
    const m = mock({ ...state, status, pullNumber: 18 }, 'success');
    assert.deepEqual(await m.scan(undefined, true), []);
  }
  const manual = { ...state, status: 'waiting_merge', reasonCode: 'manual_merge', pullNumber: 18 };
  assert.deepEqual(await mock(manual, 'success').scan(undefined, true), []);
  assert.equal(
    (await mock(manual, 'success', completed).scan(undefined, true))[0].reason,
    'completion',
  );
  assert.deepEqual(
    await mock({ ...manual, pending: { kind: 'merge', sha: head } }, 'success', completed).scan(
      undefined,
      true,
    ),
    [],
  );
});

test('대조 이벤트는 출처와 경로를 검사하고 payload의 승인·증빙을 사용하지 않는다', () => {
  const run = {
    head_repository: repo,
    head_branch: 'ai/issue-17',
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
    conclusion: 'failure',
  };
  const signal = (patch, c = config) =>
    reconcileSignal('workflow_run', { action: 'completed', workflow_run: { ...run, ...patch } }, c);
  assert.equal(signal({}), true);
  for (const patch of [
    { head_repository: { full_name: 'fork/x' } },
    { head_branch: 'ai/issue-17-extra' },
    { path: '.github/workflows/other.yml' },
    { event: 'push' },
  ])
    assert.equal(signal(patch), false);
  const done = {
    path: '.github/workflows/ai-development.yml',
    event: 'workflow_dispatch',
    head_branch: config.base,
    conclusion: 'success',
  };
  assert.equal(signal(done), true);
  assert.equal(signal({ ...done, conclusion: 'failure' }), false);
  const published = { ...done, path: '.github/workflows/publish.yml', event: 'workflow_run' };
  assert.equal(signal(published), false);
  assert.equal(
    signal(published, {
      ...config,
      preview: { vercel: { publisher: { workflow: 'publish.yml' } } },
    }),
    true,
  );
  assert.equal(reconcileSignal('schedule', {}, config), false);
  assert.equal(reconcileSignal('workflow_dispatch', {}, config), true);
  assert.equal(reconcileSignal('issues', { action: 'closed' }, config), true);
  assert.equal(
    reconcileSignal(
      'pull_request_target',
      { action: 'closed', pull_request: { merged: false, base: { ref: 'main' } } },
      config,
    ),
    false,
  );
  assert.equal(
    reconcileSignal(
      'pull_request_target',
      { action: 'closed', pull_request: { merged: true, base: { ref: 'main' } } },
      config,
    ),
    false,
  );
  assert.equal(
    reconcileSignal(
      'repository_dispatch',
      { action: 'ai-preview-ready-v1', client_payload: { resume: true } },
      config,
    ),
    true,
  );
  assert.equal(
    reconcileSignal('repository_dispatch', { action: 'ai-dependencies-changed-v1' }, config),
    true,
  );
  assert.equal(reconcileSignal('repository_dispatch', { action: 'approve' }, config), false);
});
test('뒤늦은 CI와 위조된 연결, 변경된 승인 및 한도 소진은 인계하지 않는다', async () => {
  const waiting = { ...state, status: 'waiting_ci', pullNumber: 18 };
  for (const pr of [
    { ...ready, body: '' },
    { ...ready, number: 44 },
    { ...ready, head: { ...ready.head, sha: base } },
  ]) {
    assert.deepEqual(await mock(waiting, 'success', pr).scan(undefined, true), []);
  }
  for (const patch of [{ approval: 999 }, { scope: 'edited' }, { developer: 'claude' }])
    assert.deepEqual(await mock({ ...waiting, ...patch }, 'success').scan(undefined, true), []);
  const { history, scan } = mock(waiting, 'failure');
  for (let i = 0; i < config.limits.attempts; i++)
    history.push({ ...history[0], event: 'workflow_dispatch' });
  assert.deepEqual(await scan(undefined, true), []);
});

test('여러 PR의 CI 완료를 한 번에 인계하고 대기열의 기존 요청을 대체하지 않는다', async () => {
  const children = [19, 17, 18].map((number) => ({ ...issue, number }));
  const runs = [],
    posted = [];
  const api = {
    repo: state.repo,
    writer: async () => true,
    ci: async () => 'pass',
    list: async (path) => {
      if (path.startsWith('/actions/')) return runs;
      if (path.includes('state=open&labels=ai%3Adevelop')) return children;
      if (path.endsWith('/events')) return [grant];
      if (path.endsWith('/comments')) {
        const id = Number(path.split('/')[2]);
        return [
          comment({
            ...state,
            issue: id,
            pullNumber: id + 10,
            status: 'waiting_ci',
            queueAt: new Date(now + id).toISOString(),
          }),
        ];
      }
      return [];
    },
    call: async (path, method, body) => {
      if (path.startsWith('/pulls/')) {
        const number = Number(path.split('/')[2]),
          id = number - 10;
        return {
          ...ready,
          number,
          head: { ...ready.head, ref: 'ai/issue-' + id },
          body: '<!-- ai-dev-workflows ' + state.repo + ' issue ' + id + ' -->',
        };
      }
      assert.ok(path.endsWith('/dispatches'));
      posted.push(body.inputs.issue);
      runs.push({
        display_title: 'AI 자동 개발 · 이슈 #' + body.inputs.issue,
        head_branch: config.base,
        status: 'queued',
      });
    },
  };
  const scan = () => reconcile(api, config, key, now, state.policy, undefined, true);
  await scan();
  assert.deepEqual(posted, ['17', '18', '19']);
  assert.deepEqual(await scan(), []);
});
test('외부 프리뷰는 정확한 HEAD 배포와 최종 성공 상태가 함께 준비되면 인계한다', async (t) => {
  const f = project(t, 'manual');
  const { local, rt, hooks } = f;
  hooks.runner = () => ({ ok: true });
  local.issue.labels.push({ name: 'preview' });
  const s = await run(rt, 'develop', hooks);
  const deployment = { sha: base, id: 15, environment: 'Preview' };
  const status = { state: 'pending', environment_url: 'https://preview.example.com' };
  const list = rt.repo.list;
  rt.repo.list = async (path, ...args) => {
    if (path.startsWith('/deployments?')) return [deployment];
    if (path === '/deployments/15/statuses') return [status];
    return list(path, ...args);
  };
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'building_preview');
  const { scan, posted } = handoff(f);
  assert.deepEqual(await scan(), []);
  deployment.sha = s.head;
  assert.deepEqual(await scan(), []);
  status.state = 'success';
  assert.equal((await scan())[0].reason, 'preview');
  const next = {
    ...rt,
    runId: 124,
    triggerLabel: undefined,
    checkpoint: posted[0].inputs.checkpoint,
  };
  await run(next, 'develop', hooks);
  assert.equal((await run(next, 'complete', hooks)).reasonCode, 'waiting_preview');
  assert.equal(local.mergeCount, 0);
  assert.equal(local.modelCalls, 2);
});

test('보호된 기본 브랜치의 갱신만 대조 신호로 사용한다', () => {
  const event = {
    repository: { full_name: config.repository, default_branch: config.base },
    ref: 'refs/heads/' + config.base,
    deleted: false,
    after: merged,
  };
  assert.equal(reconcileSignal('push', event, config), true);
  for (const patch of [
    { deleted: true },
    { deleted: undefined },
    { ref: 'refs/tags/main' },
    { ref: 'refs/heads/topic' },
    { repository: { ...event.repository, default_branch: 'dev' } },
    { repository: { ...event.repository, full_name: 'other/repo' } },
    { after: '0'.repeat(40) },
  ])
    assert.equal(reconcileSignal('push', { ...event, ...patch }, config), false);
});

function handoverFixture() {
  const f = directFixture();
  const final = 'd'.repeat(40);
  const actor = { login: 'maintainer', type: 'User' };
  const at = (ms) => new Date(now - ms).toISOString();
  const stop = { event: 'labeled', label: { name: 'ai:stop' }, actor, created_at: at(400000) };
  const events = [grant, stop, { ...stop, event: 'unlabeled', created_at: at(0) }];
  Object.assign(f.prev, { status: 'ci_failed', pullNumber: 18 });
  Object.assign(f.engine, completed, {
    head: { ...ready.head, sha: final },
    merged_by: actor,
    merged_at: at(100000),
  });
  const ci = {
    id: 41,
    head_commit: { id: final, timestamp: at(350000) },
    head_sha: final,
    head_branch: ready.head.ref,
    created_at: at(300000),
    actor,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
  };
  const jobs = config.ci.jobs.map((name) => ({
    name,
    head_sha: final,
    run_attempt: 2,
    conclusion: 'success',
  }));
  const { call, list } = f.api;
  const comparison = { status: 'ahead', merge_base_commit: { sha: head } };
  Object.assign(f.api, {
    writer: async (name) => name === actor.login,
    closingPulls: async () => [18],
    ciRun: async (c, h, n) => {
      assert.equal(h, final);
      assert.equal(n, 18);
      return ci;
    },
    ciJobs: GitHub.prototype.ciJobs,
    call: async (p) =>
      p === '/compare/' + head + '...' + final + '?per_page=1' ? comparison : call(p),
    list: async (p) =>
      p === '/issues/17/events'
        ? events
        : p === '/actions/runs/41/attempts/2/jobs'
          ? jobs
          : list(p),
  });
  return { ...f, events, ci, jobs, comparison };
}
test('수동 인계한 동일 PR은 최종 HEAD의 필수 CI로만 후속 작업을 허용한다', async () => {
  for (const status of ['ci_failed', 'needs_human', 'failed']) {
    const f = handoverFixture();
    f.prev.status = status;
    const original = structuredClone(f.prev);
    assert.equal((await f.check()).ready, true);
    assert.deepEqual(f.prev, original);
  }
  for (const mutate of [
    (f) => (f.child.state_reason = 'not_planned'),
    (f) => (f.child.labels = [{ name: 'ai:stop' }]),
    (f) => (f.prev.pending = { kind: 'push', sha: head }),
    (f) => (f.prev.mergedSha = merged),
    (f) => (f.prev.status = 'completed'),
    (f) => (f.prev.status = 'waiting_ci'),
    (f) => (f.child.title = 'changed'),
    (f) => (f.policy.dependencies.githubCompletion = false),
    (f) => (f.engine.merged = false),
    (f) => (f.engine.body = ''),
    (f) => (f.engine.head.sha = head),
    (f) => (f.engine.head.repo = { full_name: 'other/repo' }),
    (f) => (f.engine.base = { ...ready.base, ref: 'other' }),
    (f) => (f.engine.merged_by = { login: 'outsider', type: 'User' }),
    (f) => f.events.splice(1),
    (f) => (f.events[1].created_at = old),
    (f) => (f.events[1].actor = { login: 'bot', type: 'Bot' }),
    (f) => (f.ci.actor = { type: 'User', login: 'outsider' }),
    (f) => (f.ci.head_commit.timestamp = old),
    (f) => (f.ci.head_commit.id = head),
    (f) => (f.ci.created_at = old),
    (f) => (f.ci.conclusion = 'failure'),
    (f) => (f.jobs[0].run_attempt = 1),
    (f) => (f.jobs[0].head_sha = head),
    (f) => (f.api.ciRun = async () => undefined),
    (f) => (f.comparison.merge_base_commit.sha = base),
    (f) => {
      f.api.head = async () => base;
      const { call } = f.api;
      f.api.call = (p) => (p.startsWith('/compare/' + merged) ? { status: 'diverged' } : call(p));
    },
    (f) => (f.api.head = async () => null),
    (f) => (f.api.closingPulls = async () => [18, 21]),
  ]) {
    const f = handoverFixture();
    mutate(f);
    assert.equal((await f.check()).ready, false, String(mutate));
  }
});

test('중단 라벨 해제만 대조하고 모든 선행 증빙이 확인된 뒤 한 번 인계한다', async () => {
  const signal = (name) =>
    reconcileSignal('issues', { action: 'unlabeled', label: { name } }, config);
  assert.equal(signal('ai:stop'), true);
  assert.equal(signal('ai:develop'), false);
  const f = handoverFixture();
  const next = { ...state, issue: 19, status: 'waiting_dependency', head: undefined };
  const { list, call } = f.api;
  const posted = [],
    history = [];
  f.api.list = async (p) => {
    if (p.startsWith('/actions/workflows/')) return history;
    if (p.startsWith('/issues?'))
      return p === '/issues?state=open&labels=ai%3Adevelop' ? [f.next] : [];
    if (p === '/issues/19/comments') return [comment(next)];
    if (p === '/issues/19/events') return [{ ...grant, actor: f.ci.actor }];
    return list(p);
  };
  f.api.call = async (p, m, b) => {
    if (p.endsWith('/dispatches')) {
      posted.push(b);
      history.push({
        display_title: 'AI 자동 개발 · 이슈 #19',
        head_branch: config.base,
        status: 'queued',
      });
      return;
    }
    return call(p, m, b);
  };
  const scan = () => reconcile(f.api, f.policy, key, now, state.policy, undefined, true);
  f.child.labels = [{ name: 'ai:stop' }];
  await scan();
  assert.equal(posted.length, 0);
  f.child.labels = [];
  f.engine.merged = false;
  await scan();
  assert.equal(posted.length, 0);
  f.engine.merged = true;
  f.child.state = 'open';
  await scan();
  assert.equal(posted.length, 0);
  f.child.state = 'closed';
  const links = f.api.closingPulls;
  f.api.closingPulls = async () => new Set();
  await scan();
  assert.equal(posted.length, 0);
  f.api.closingPulls = links;
  await scan();
  await scan();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].inputs.issue, '19');
  assert.equal(posted[0].inputs.checkpoint, hash(JSON.stringify(next)));
});

test('머지 후 중단 라벨을 다시 붙였다 떼어도 기존 인계 근거만 인정한다', async () => {
  const f = handoverFixture();
  const added = { ...f.events[1], created_at: new Date(now + 1000).toISOString() };
  f.events.push(added);
  f.child.labels = [{ name: 'ai:stop' }];
  assert.equal((await f.check()).ready, false);
  f.child.labels = [];
  assert.equal((await f.check()).ready, false);
  f.events.push({ ...added, event: 'unlabeled', created_at: new Date(now + 2000).toISOString() });
  assert.equal((await f.check()).ready, true);
  f.events[1].actor = { type: 'User', login: 'outsider' };
  assert.equal((await f.check()).ready, false);
  f.events.splice(1, 2);
  assert.match((await f.check()).reason, /ai:stop.*새 커밋/);
});
test('stopped 상태와 기존 HEAD 그대로의 머지는 수동 인계가 아니다', async () => {
  const f = handoverFixture();
  f.prev.status = 'stopped';
  assert.match((await f.check()).reason, /stopped/);
  f.prev.status = 'ci_failed';
  f.engine.head.sha = head;
  assert.match((await f.check()).reason, /새 커밋/);
});
