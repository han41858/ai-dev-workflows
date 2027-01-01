import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, resign } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { reconcileV3, summarize, reconcileSignal } from '../src/reconcile.ts';
import { handoverFixture, key, comment, now, state } from './reconciliation-fixtures.mjs';
import { hash } from '../src/policy.ts';

function graph(t, n, prior = [], name = 'automatic', raw) {
  const f = fixture(t, name, n, raw);
  const { repo, config, key, policySHA } = f.rt;
  config.dependencies = { githubCompletion: true };
  const { call, list } = repo;
  const sources = prior.map((number) => ({
    ...f.local.issue,
    number,
    node_id: String(number),
    labels: [],
  }));
  const sent = [],
    messages = [],
    history = [];
  let marker;
  repo.closingPulls = async (id) => [100 + Number(id)];
  repo.list = async (p, k) => {
    if (p.includes('/runs?created=')) return history;
    if (p.startsWith('/issues?'))
      return p.includes('open') && !p.includes('sequential') ? [f.local.issue] : [];
    if (p === '/issues/' + n + '/comments')
      return [...(await list(p)), ...(marker ? [marker] : [])];
    if (sources.some((i) => p === '/issues/' + i.number + '/comments')) return [];
    return list(p, k);
  };
  repo.call = async (p, m, b, ...rest) => {
    const path = p.split('?')[0];
    if (path === '/issues/' + n + '/dependencies/blocked_by') return sources;
    for (const i of sources) {
      if (path === '/issues/' + i.number) return i;
      if (path === '/issues/' + i.number + '/dependencies/blocked_by') return [];
      if (path === '/pulls/' + (100 + i.number))
        return {
          number: 100 + i.number,
          state: 'closed',
          merged: true,
          merge_commit_sha: await repo.head(config.base),
          base: { ref: config.base, repo: { full_name: repo.repo } },
        };
    }
    if (p.endsWith('/dispatches')) {
      sent.push(b.inputs);
      if (f.drop) throw Error('lost');
      return;
    }
    if (b?.body?.startsWith('<!-- ai-v3-dispatch:'))
      return (marker = {
        id: 54,
        updated_at: new Date().toISOString(),
        user: { login: 'github-actions[bot]' },
        body: b.body,
      });
    return call(p, m, b, ...rest);
  };
  return {
    ...f,
    sources,
    sent,
    messages,
    history,
    lose: () => (f.drop = true),
    scan: (now, automatic = true, rerun = false) =>
      reconcileV3(repo, config, key, policySHA, (x) => messages.push(x), now, { automatic, rerun }),
  };
}
function finish(i) {
  Object.assign(i, { state: 'closed', state_reason: 'completed' });
}
test('A 완료 뒤 B·C는 한 번씩 시작하고 D는 두 선행을 모두 기다린다', async (t) => {
  const b = graph(t, 7, [1]),
    c = graph(t, 17, [1]),
    d = graph(t, 27, [7, 17]);
  for (const f of [b, c, d]) {
    assert.equal((await f.run()).reason, 'waiting_dependency');
    await f.scan();
    assert.equal(f.sent.length, 0);
    assert.deepEqual((await f.read()).usage, {});
    finish(f.sources[0]);
    await f.scan();
    await f.scan();
  }
  assert.equal(d.sent.length, 0);
  for (const f of [b, c]) {
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].resume, 'false');
    const opts = { checkpoint: f.sent[0].checkpoint, triggerLabel: undefined };
    assert.equal((await f.run('issue', opts)).action, 'queue_merge');
    assert.equal((await f.run('issue', opts)).reason, 'stale_state');
    assert.equal(f.local.modelCalls, 2);
  }
  finish(d.sources[1]);
  await d.scan();
  assert.equal(d.sent.length, 1);
});
test('CI 재실행과 중복 신호, 접수 유실을 대조하며 새 호출을 만들지 않는다', async (t) => {
  const f = graph(t, 7);
  f.local.ci = 'fail';
  await f.run();
  await f.scan();
  assert.equal(f.sent.length, 0);
  f.local.ci = 'pass';
  f.history.push({
    head_branch: f.rt.config.base,
    display_title: 'AI 자동 개발 · 이슈 #7',
    status: 'queued',
  });
  await f.scan();
  assert.equal(f.sent.length, 0);
  f.history.pop();
  f.lose();
  await assert.rejects(f.scan());
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.match(f.messages.join(' '), /수동/);
  assert.equal(f.local.modelCalls, 2);
});
for (const [first, expected] of [
  ['pending', 'waiting_ci'],
  ['fail', 'ci_failed'],
]) {
  for (const name of ['manual', 'self']) {
    test('CI 통과 후 수동 머지 대기 상태를 한 번 기록한다 · ' + first + '/' + name, async (t) => {
      const self = name === 'self';
      const raw = self
        ? JSON.stringify({
            ...JSON.parse(readConfig('automatic')),
            repository: 'han41858/ai-dev-workflows',
          })
        : undefined;
      const f = graph(t, 7, [], self ? 'automatic' : 'manual', raw);
      f.local.ci = first;
      await f.run();
      const before = await f.read();
      assert.equal(before.execution.status, expected);
      f.local.ci = 'pass';
      const at = Date.now();
      await f.scan(at);
      assert.equal(f.sent.length, 1);
      assert.equal(f.sent[0].resume, 'false');
      const opts = { checkpoint: f.sent[0].checkpoint, triggerLabel: undefined, runId: 124 };
      assert.equal((await f.run('issue', opts)).reason, 'manual_merge');
      const saved = await f.read();
      assert.equal(saved.execution.status, 'waiting_merge');
      assert.equal(saved.execution.phase, 'merge');
      assert.equal(saved.execution.reasonCode, 'manual_merge');
      assert.match(f.local.comment.body, /수동 머지 대기.*merge.*manual_merge/);
      assert.deepEqual(saved.usage, before.usage);
      assert.equal(f.local.modelCalls, 2);
      assert.equal(f.local.mergeCount, 0);
      for (const elapsed of [60_000, 600_000]) await f.scan(at + elapsed);
      assert.equal(f.sent.length, 1);
      assert.doesNotMatch(f.messages.join(' '), /dispatch_stalled|dispatch_incomplete/);
      await f.rt.repo.call('/pulls/8/merge', 'PUT', { sha: saved.evidence.head });
      await f.run('followup', { runId: 125 });
      assert.equal((await f.read()).execution.status, 'completed');
      assert.equal(f.local.issue.state_reason, 'completed');
      assert.equal(f.local.modelCalls, 2);
    });
  }
}

test('수동 머지 대기 갱신을 새 승인 이벤트로 요청하지 않는다', async (t) => {
  const f = graph(t, 7, [], 'manual');
  f.local.ci = 'fail';
  await f.run();
  const before = f.local.comment.body;
  f.local.ci = 'pass';
  f.events.push({ ...f.events[0], id: 3, event: 'unlabeled' }, { ...f.events[0], id: 4 });
  await f.scan();
  assert.equal(f.sent.length, 0);
  assert.equal(f.local.comment.body, before);
  assert.equal(f.local.modelCalls, 2);
});

test('수동 머지 보류와 중단은 대조로 해제할 수 없다', async (t) => {
  const f = graph(t, 7, [], 'manual');
  await f.run();
  await f.scan();
  assert.equal(f.sent.length, 0);
  f.local.issue.labels = [{ name: 'ai:develop' }, { name: 'ai:stop' }];
  await f.scan();
  assert.equal(f.sent.length, 0);
});

test('사람이 변경한 HEAD의 머지는 대조에 남기고 기존 검증 증빙을 바꾸지 않는다', async (t) => {
  const f = graph(t, 7, [], 'manual');
  f.rt.config.dependencies = undefined;
  await f.run();
  const prior = await f.read();
  const calls = f.local.modelCalls;
  const { git } = f.local;
  const branch = 'ai/issue-7';
  git('checkout', '-q', branch);
  f.local.advance();
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', f.rt.config.base);
  await f.rt.repo.call('/pulls/8/merge', 'PUT', { sha: head });
  finish(f.local.issue);
  const { list } = f.rt.repo;
  f.rt.repo.list = (path, key) =>
    path.startsWith('/issues?state=closed') ? [f.local.issue] : list(path, key);

  await f.scan();
  assert.equal(f.sent.length, 1);
  const opts = { checkpoint: f.sent[0].checkpoint, triggerLabel: undefined, runId: 124 };
  assert.equal((await f.run('issue', opts)).reason, 'merged_head_changed');
  const current = await f.read();
  assert.equal(current.execution.status, 'needs_human');
  assert.equal(current.execution.reasonCode, 'merged_head_changed');
  assert.deepEqual(current.evidence, prior.evidence);
  assert.deepEqual(current.usage, prior.usage);
  assert.match(f.local.comment.body, /다른 커밋이 머지/);
  assert.match(f.local.comment.body, /재개할 작업은 없습니다/);
  assert.doesNotMatch(f.local.comment.body, /완료 절차를 재개하세요/);
  await f.scan();
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.local.modelCalls, calls);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 0);
});

test('누락된 프리뷰 신호는 다음 대조에서 복구하고 승인 전에는 머지하지 않는다', async (t) => {
  const f = graph(t, 7);
  f.local.issue.labels.push({ name: 'preview' });
  f.events.push({ ...f.events[0], id: 2, label: { name: 'preview' } });
  assert.equal((await f.run()).reason, 'building_preview');
  await f.scan();
  assert.equal(f.sent.length, 0);
  f.local.artifact = 99;
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(
    (await f.run('issue', { checkpoint: f.sent[0].checkpoint })).action,
    'publish_preview',
  );
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.local.mergeCount, 0);
});

test('순차 진행표는 수동 인계를 구분하며 검증된 하위가 모두 완료되면 상위를 닫는다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: now - 600000 });
  const f = handoverFixture();
  f.child.repository_url = 'https://api.github.com/repos/' + f.api.repo;
  const parent = {
    number: 33,
    state: 'open',
    repository_url: f.child.repository_url,
    labels: [{ name: 'ai:sequential' }],
  };
  const policy = hash('config');
  Object.assign(f.prev, { policy, parentOrder: hash(JSON.stringify([33, [17]])) });
  let row;
  const book = new CheckpointJournal(
    {
      ...f.api,
      list: async () => [],
      call: async (_, method, payload) => (row = { ...comment(f.prev), body: payload.body }),
    },
    17,
    key,
  );
  await book.save(f.prev);
  const { list, call } = f.api;
  const writes = [];
  f.api.list = async (p) =>
    p === '/issues/33/events'
      ? [{ id: 9, event: 'labeled', label: parent.labels[0], actor: { login: 'maintainer' } }]
      : p === '/issues/33/sub_issues'
        ? [f.child]
        : p === '/issues/17/comments'
          ? [row]
          : list(p);
  f.api.call = async (p, m, b) => {
    if (m === 'POST' || m === 'PATCH') {
      writes.push({ p, b });
      return m === 'PATCH' && p === '/issues/33' ? { ...parent, ...b } : undefined;
    }
    if (p.startsWith('/contents/')) return { content: Buffer.from('config').toString('base64') };
    return p === '/issues/33' ? parent : call(p, m, b);
  };

  await summarize(f.api, f.policy, key, policy, 33);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].p, '/issues/33');
  assert.equal(writes[0].p, '/issues/33/comments');
  assert.match(writes[0].b.body, /1\/1.*\n- #17 · 완료\(수동 인계\)/);
  f.jobs[0].conclusion = 'failure';
  await summarize(f.api, f.policy, key, policy, 33);
  assert.match(writes[2].b.body, /0\/1/);
});

test('순차 상위의 모든 앞선 하위와 개별 승인이 필요하며 순서 변경을 승계하지 않는다', async (t) => {
  const f = graph(t, 7, [1, 2]);
  const repo = f.rt.repo,
    call = repo.call;
  const parent = { ...f.local.issue, number: 33, labels: [{ name: 'ai:sequential' }] };
  const siblings = [...f.sources, f.local.issue];
  for (const s of siblings) s.sub_issues_summary = { total: 0 };
  repo.call = async (p, ...args) => {
    const path = p.split('?')[0];
    if (path === '/issues/7/parent') return parent;
    if (path === '/issues/7/dependencies/blocked_by') return [];
    if (path === '/issues/33/sub_issues') return siblings;
    if (path === '/issues/33/events') return [{ ...f.events[0], id: 22, label: parent.labels[0] }];
    return call(p, ...args);
  };
  assert.equal((await f.run()).reason, 'waiting_dependency');
  finish(f.sources[1]);
  await f.scan();
  assert.equal(f.sent.length, 0);
  finish(f.sources[0]);
  siblings.reverse();
  await f.scan();
  assert.equal(f.sent.length, 0);
  siblings.reverse();
  const labels = f.local.issue.labels;
  f.local.issue.labels = [];
  await f.scan();
  assert.equal(f.sent.length, 0);
  f.local.issue.labels = labels;
  await f.scan();
  assert.equal(f.sent.length, 1);
});
test('중단과 해제가 요청 사이에 들어오면 늦은 승인은 무효이며 대조는 시도를 소비하지 않는다', async (t) => {
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  await f.scan();
  const stop = { ...f.events[0], id: 2, label: { name: 'ai:stop' } };
  f.events.push(stop, { ...stop, id: 3, event: 'unlabeled' });
  const d = await f.run('issue', { checkpoint: f.sent[0].checkpoint });
  assert.equal(d.reason, 'stale_state');
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.deepEqual((await f.read()).usage, {});
});
test('CI 재실행 성공의 최신 판정만 머지 차례를 얻고 종료 뒤 중복 신호를 무시한다', async (t) => {
  const f = graph(t, 7);
  f.local.ci = 'fail';
  await f.run();
  f.local.ci = 'pass';
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.equal((await f.run('issue', { checkpoint: f.sent[0].checkpoint })).action, 'queue_merge');
  await f.run('merge');
  await f.scan();
  assert.equal(f.sent.length, 2);
  await f.run('issue', { checkpoint: f.sent[1].checkpoint });
  await f.scan();
  assert.equal(f.sent.length, 2);
  assert.equal(f.local.modelCalls, 2);
  assert.equal(f.local.closeCount, 1);
});
test('v3 대조 호출부는 예약 없이 기본 브랜치와 후속 신호만 받고 실패한 개발도 대조한다', () => {
  const w = parse(readFileSync('templates/ai-reconcile.yml', 'utf8'));
  const dev = parse(readFileSync('templates/ai-development.yml', 'utf8'));
  assert.equal(w.on.schedule, undefined);
  assert.equal(w.concurrency, undefined);
  assert.deepEqual(w.jobs.reconcile.concurrency, {
    group: 'ai-reconcile',
    'cancel-in-progress': false,
  });
  assert.equal(w.jobs.reconcile.steps[0].with.stage, 'v3-reconcile');
  assert.doesNotMatch(w.jobs.reconcile.if, /AI_V3_ENABLED/);
  assert.equal(dev.on.workflow_dispatch.inputs.checkpoint.type, 'string');
  const c = { base: 'main', repository: 'o/r', ci: { workflow: 'ci.yml' } };
  const event = {
    action: 'completed',
    workflow_run: {
      event: 'workflow_dispatch',
      head_repository: { full_name: 'o/r' },
      path: '.github/workflows/ai-development.yml',
      head_branch: 'main',
      conclusion: 'failure',
    },
  };
  assert.equal(reconcileSignal('workflow_run', event, c), true);
  event.workflow_run.head_repository.full_name = 'fork/r';
  assert.equal(reconcileSignal('workflow_run', event, c), false);
});

test('여러 신호 중 마지막 기본 브랜치 CI 실패 신호만 남아도 선행 완료를 한 번 인계한다', async (t) => {
  const f = graph(t, 7, [1]);
  const { config } = f.rt;
  assert.equal((await f.run()).reason, 'waiting_dependency');
  await f.scan();
  finish(f.sources[0]);
  const signal = {
    action: 'completed',
    workflow_run: {
      head_repository: { full_name: config.repository },
      path: '.github/workflows/' + config.ci.workflow,
      event: 'push',
      head_branch: config.base,
      conclusion: 'failure',
    },
  };
  for (const [name, event] of [
    ['issues', { action: 'closed', issue: { number: 1 } }],
    ['issues', { action: 'edited', issue: { number: 35 } }],
    ['workflow_dispatch', {}],
    ['workflow_run', signal],
  ])
    assert.equal(reconcileSignal(name, event, config), true);
  await f.scan();
  await f.scan();
  assert.equal(f.sent.length, 1);
  const allowed = (patch) =>
    reconcileSignal(
      'workflow_run',
      { ...signal, workflow_run: { ...signal.workflow_run, ...patch } },
      config,
    );
  for (const patch of [
    { path: '.github/workflows/unknown.yml' },
    { head_branch: 'elsewhere' },
    { conclusion: 'cancelled' },
    { head_repository: { full_name: 'fork/r' } },
  ])
    assert.equal(allowed(patch), false);
  assert.equal(allowed({ event: 'pull_request', head_branch: 'ai/issue-7-extra' }), true);
  assert.equal(allowed({ event: 'pull_request', head_branch: 'feature/issue-7' }), false);
  config.preview = { vercel: { publisher: { workflow: 'preview.yml' } } };
  assert.equal(allowed({ path: '.github/workflows/preview.yml' }), true);
});

test('서명 손상은 요청하지 않고 기존 사용량을 다시 쓰지 않는다', async (t) => {
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  const { repo } = f.rt;
  const list = repo.list;
  repo.list = async (path, k) =>
    path === '/issues/7/comments'
      ? [
          {
            ...f.local.comment,
            body: f.local.comment.body.replace('-ai-state:', '-ai-state:invalid'),
          },
        ]
      : list(path, k);
  const before = f.local.comment.body;
  await assert.rejects(f.scan());
  assert.equal(f.sent.length, 0);
  assert.equal(f.local.comment.body, before);
});
test('요청 뒤 기준이 전진하면 기존 요청을 버리고 최신 대상으로 한 번만 인계한다', async (t) => {
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  await f.scan();
  const { repo, config } = f.rt;
  const head = repo.head;
  repo.head = async (name) => (name === config.base ? 'f'.repeat(40) : head(name));
  assert.equal((await f.run('issue', { checkpoint: f.sent[0].checkpoint })).reason, 'stale_state');
  await f.scan();
  await f.scan();
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.sent[0].checkpoint, f.sent[1].checkpoint);
  assert.equal(f.local.modelCalls, 0);
});

test('같은 요청이 진행 없이 남으면 재전송하지 않고 대조 실패로 알린다', async (t) => {
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  await f.scan();
  await f.scan();
  await assert.rejects(f.scan(Date.now() + 181000), { code: 'dispatch_incomplete' });
  assert.equal(f.sent.length, 1);
  assert.equal(f.local.modelCalls, 0);
  assert.match(f.messages.join(' '), /dispatch_stalled/);
});

test('대조에서 기록이 없는 이슈에 실행기를 단정하지 않는다', async (t) => {
  const f = graph(t, 7);
  await f.scan();
  assert.equal(f.sent.length, 0);
  assert.match(f.messages.join(' '), /서명된 상태가 없습니다/);
  assert.doesNotMatch(f.messages.join(' '), /v3 승인/);
});

// Share signed checkpoints and PR facts across isolated Git fixtures. The
// comparison endpoint models commits merged into the common base.
function connect(child, parents, manual) {
  const repo = child.rt.repo,
    { call, list } = repo;
  const prior = parents.map((p) => p.local);
  repo.list = async (p, ...args) => {
    for (const a of prior)
      if (p === '/issues/' + a.issue.number + '/comments') return a.comment ? [a.comment] : [];
    if (
      manual &&
      (p === '/issues/17/events' ||
        p.startsWith('/actions/runs/41/') ||
        (p.startsWith('/pulls?state=open&head=') && p.endsWith('issue-17')))
    )
      return manual.api.list(p);
    return list(p, ...args);
  };
  repo.call = async (p, ...args) => {
    for (const a of prior) {
      if (p === '/issues/' + a.issue.number) return structuredClone(a.issue);
      if (a.pr && p === '/pulls/' + a.pr.number) return structuredClone(a.pr);
      if (a.pr?.merged && p.startsWith('/compare/' + a.pr.merge_commit_sha + '...'))
        return { status: 'ahead', merge_base_commit: { sha: a.pr.merge_commit_sha } };
    }
    if (manual && p.startsWith('/compare/') && p.includes('...' + manual.engine.head.sha))
      return manual.comparison;
    return call(p, ...args);
  };
  if (manual)
    Object.assign(repo, {
      ciRun: manual.api.ciRun,
      ciJobs: manual.api.ciJobs,
      closingPulls: manual.api.closingPulls,
    });
}
for (const human of [false, true])
  test(
    '통합 · A ' + (human ? '수동 인계' : '엔진 완료') + ' 후 늦은 재개와 B·C 병렬 시작, D 합류',
    async (t) => {
      const a = graph(t, 17),
        b = graph(t, 7, [17]),
        c = graph(t, 27, [17]),
        d = graph(t, 37, [7, 27]);
      const manual = human ? handoverFixture() : undefined;
      connect(b, [a], manual);
      connect(c, [a], manual);
      connect(d, [b, c]);
      for (const f of [b, c, d]) assert.equal((await f.run()).reason, 'waiting_dependency');
      if (human) a.local.ci = 'fail';
      await a.run();
      if (manual) {
        const stop = Date.parse((await a.read()).interruptions.at(-1).at);
        const at = (n) => new Date(stop + n * 1000).toISOString();
        manual.events[1].created_at = at(1);
        manual.events[2].created_at = at(5);
        manual.ci.head_commit.timestamp = at(2);
        manual.ci.created_at = at(3);
        manual.engine.merged_at = at(4);
        manual.comparison.merge_base_commit.sha = a.local.pr.head.sha;
        Object.assign(a.local.pr, manual.engine);
        finish(a.local.issue);
        const { call } = a.rt.repo;
        a.rt.repo.call = async (p, ...args) =>
          p === '/pulls/18'
            ? structuredClone(a.local.pr)
            : p.startsWith('/compare/' + a.local.pr.merge_commit_sha + '...')
              ? { status: 'ahead', merge_base_commit: { sha: a.local.pr.merge_commit_sha } }
              : call(p, ...args);
        a.events.push(...manual.events.slice(1).map((e, i) => ({ ...e, id: i + 2 })));
        manual.jobs[0].conclusion = 'failure';
        await b.scan();
        assert.equal(b.sent.length, 0);
        manual.jobs[0].conclusion = 'success';
      } else {
        await a.run('merge');
        await a.run('followup');
      }
      const before = a.local.comment.body;
      await a.run('issue', {
        resume: true,
        actor: 'maintainer',
        runId: 125,
        triggerLabel: undefined,
      });
      assert.equal(a.local.comment.body, before);
      assert.equal(a.local.modelCalls, 2);
      async function start(f) {
        await f.scan();
        await f.scan();
        assert.equal(f.sent.length, 1);
        const extra = { checkpoint: f.sent[0].checkpoint, triggerLabel: undefined };
        assert.equal((await f.run('issue', extra)).action, 'queue_merge');
        assert.equal((await f.run('issue', extra)).reason, 'stale_state');
        assert.equal(f.local.modelCalls, 2);
      }
      // The reconciler is serialized. Start C inside B's first model call, while B is still developing.
      const request = b.hooks.request;
      let started = false;
      b.hooks.request = async (...args) => {
        if (started) return request(...args);
        started = true;
        await start(c);
        return request(...args);
      };
      await start(b);
      assert.equal(c.local.modelCalls, 2);
      for (const f of [b, c]) {
        await d.scan();
        assert.equal(d.sent.length, 0);
        await f.run('merge');
        await f.run('followup');
        assert.equal(f.local.mergeCount, 1);
        assert.equal(f.local.closeCount, 1);
      }
      await start(d);
    },
  );

test('수동 대조와 재실행은 개입으로 표시해도 같은 예약과 체크포인트를 쓴다', async (t) => {
  for (const [automatic, rerun] of [
    [false, false],
    [true, true],
    [true, false],
  ]) {
    const f = graph(t, 7, [1]);
    await f.run();
    finish(f.sources[0]);
    await f.scan(undefined, automatic, rerun);
    await f.scan();
    assert.equal(f.sent.length, 1);
    const raw = f.sent[0].checkpoint;
    assert.equal(raw.startsWith('manual:'), !automatic || rerun);
    const { handoff } = await import('../src/outcome.ts');
    const { checkpoint, manual } = handoff(raw);
    assert.equal(manual, !automatic || rerun);
    assert.match(checkpoint, /^[a-f0-9]{64}$/);
    const opts = { checkpoint, triggerLabel: undefined };
    assert.equal((await f.run('issue', opts)).action, 'queue_merge');
    assert.equal((await f.run('issue', opts)).reason, 'stale_state');
  }
});

test('이전 선행 기록은 원인 이슈를 안내하고 후속을 대기로 보존한다', async (t) => {
  const f = graph(t, 7, [1]);
  const { repo, key } = f.rt;
  const list = repo.list;
  const record = comment({ ...state, repo: repo.repo, issue: 1, status: 'completed' }, key);
  repo.list = async (p, ...a) => (p === '/issues/1/comments' ? [record] : list(p, ...a));
  const d = await f.run();
  assert.equal(d.reason, 'waiting_dependency');
  assert.equal(d.missing.legacyIssue, 1);
  assert.equal((await f.read()).execution.status, 'waiting_dependency');
  await f.scan();
  assert.match(f.messages.join(' '), /이슈 #7.*선행 이슈 #1.*이전/);
  assert.equal(f.local.modelCalls, 0);
  assert.equal(f.sent.length, 0);
});

function parentGraph(t) {
  const f = graph(t, 7);
  const { repo, config, key, policySHA } = f.rt;
  config.sequential = false;
  const parent = {
    number: 33,
    state: 'open',
    labels: [],
    repository_url: f.local.issue.repository_url,
    sub_issues_summary: { total: 2 },
  };
  const children = [1, 7].map((number) => ({
    number,
    state: 'closed',
    state_reason: 'completed',
    labels: [],
    repository_url: parent.repository_url,
  }));
  const writes = [],
    records = new Map();
  const { call, list } = repo;
  repo.list = async (p, ...a) => {
    if (p.includes('labels=ai%3Asequential')) assert.fail('unrelated parent scan');
    if (p === '/issues?state=open') return parent.state === 'open' ? [structuredClone(parent)] : [];
    if (p.startsWith('/issues?')) return [];
    if (p === '/issues/33/sub_issues') return structuredClone(children);
    if (p === '/issues/33/comments') return [];
    if (p === '/issues/33/events') return [];
    if (p.endsWith('/comments')) return records.get(p) ?? [];
    return list(p, ...a);
  };
  repo.call = async (p, m, b, ...a) => {
    if (m === 'PATCH' || m === 'POST') {
      writes.push({ p, m, b });
      if (m === 'PATCH') Object.assign(parent, b);
      return;
    }
    if (p === '/issues/33/parent') return null;
    if (p === '/issues/7/parent' || p === '/issues/33') return structuredClone(parent);
    if (p === '/issues/1' || p === '/issues/7')
      return children.find((i) => p.endsWith('/' + i.number));
    return call(p, m, b, ...a);
  };
  const scan = (automatic = true) =>
    reconcileV3(repo, config, key, policySHA, () => {}, Date.now(), {
      automatic,
    });
  return { parent, children, records, writes, scan, repo, key, config };
}
test('직속 하위가 모두 완료되면 순차 설정 없이 상위를 한 번만 닫는다', async (t) => {
  const f = parentGraph(t);
  await f.scan();
  await f.scan();
  assert.deepEqual(
    f.writes.filter((x) => x.m === 'PATCH'),
    [{ p: '/issues/33', m: 'PATCH', b: { state: 'closed', state_reason: 'completed' } }],
  );
});
for (const [name, change] of Object.entries({
  open: (f) => (f.children[0].state = 'open'),
  not_planned: (f) => (f.children[0].state_reason = 'not_planned'),
  stop: (f) => (f.children[0].labels = [{ name: 'ai:stop' }]),
  parent_stop: (f) => (f.parent.labels = [{ name: 'ai:stop' }]),
  missing: (f) => f.children.pop(),
  foreign: (f) => (f.children[0].repository_url = 'another'),
  duplicate: (f) => (f.children[1].number = 1),
}))
  test('상위 종료 보류 · ' + name, async (t) => {
    const f = parentGraph(t);
    change(f);
    await f.scan();
    assert.equal(f.parent.state, 'open');
  });
for (const status of ['completed', 'needs_human'])
  test('이전 하위 ' + status + '만 수동 확인으로 표시하고 진행표는 유지한다', async (t) => {
    const f = parentGraph(t);
    f.records.set('/issues/1/comments', [
      comment({ ...state, repo: f.repo.repo, issue: 1, status }, f.key),
    ]);
    await f.scan();
    assert.equal(f.parent.state, 'open');
    assert.match(f.writes[0].b.body, /1\/2.*\n- #1 · 이전 기록 수동 확인 필요\n- #7 · 완료/);
  });

for (const automatic of [true, false])
  test('대조 한 번으로 서로 다른 두 상위의 진행표 갱신 · automatic=' + automatic, async (t) => {
    const f = parentGraph(t);
    f.children[0].state = 'open';
    const other = { ...f.parent, number: 44, sub_issues_summary: { total: 1 } };
    const { list, call } = f.repo;
    f.repo.list = async (p, ...rest) => {
      if (p === '/issues?state=open')
        return [f.parent, other, { ...other, number: 55, pull_request: {} }];
      if (p === '/issues/44/sub_issues') return [{ ...f.children[0], number: 9 }];
      return list(p, ...rest);
    };
    f.repo.call = async (p, m, ...rest) => {
      if (p === '/issues/44') return other;
      if (p === '/issues/9') return { ...f.children[0], number: 9 };
      return call(p, m, ...rest);
    };
    await f.scan(automatic);
    assert.deepEqual(
      f.writes.map((x) => x.p),
      ['/issues/33/comments', '/issues/44/comments'],
    );
    assert.match(f.writes[1].b.body, /#9/);
  });
test('종료 직전에 하위가 다시 열리면 상위를 닫지 않는다', async (t) => {
  const f = parentGraph(t);
  const list = f.repo.list;
  f.repo.list = async (p, ...a) => {
    if (p === '/issues/33/comments') f.children[0].state = 'open';
    return list(p, ...a);
  };
  await f.scan();
  assert.equal(f.parent.state, 'open');
});

test('병렬 상위의 중단을 마지막에 해제하면 해당 상위를 다시 확인한다', async (t) => {
  const f = parentGraph(t);
  f.parent.labels = [{ name: 'ai:stop' }];
  await f.scan();
  assert.equal(f.parent.state, 'open');
  f.parent.labels = [];
  await f.scan();
  await f.scan();
  assert.equal(f.parent.state, 'closed');
  assert.equal(f.writes.filter((x) => x.m === 'PATCH').length, 1);
});
test('서명이 맞지 않는 하위는 상위 진행표에서만 격리하고 종료를 막는다', async (t) => {
  const f = parentGraph(t);
  f.records.set('/issues/1/comments', [
    comment({ ...state, repo: f.repo.repo, issue: 1 }, 'z'.repeat(32)),
  ]);
  await f.scan();
  assert.equal(f.parent.state, 'open');
  assert.match(f.writes[0].b.body, /1\/2.*\n- #1 · 기록 확인 필요\n- #7 · 완료/);
});
test('모델 구성이 바뀐 작업은 한 번만 실행해 중단 사유를 남긴다', async (t) => {
  const f = graph(t, 7);
  f.rt.config.modelProfile = 'balanced';
  await f.run();
  resign(f, 'f'.repeat(64));
  f.local.advance();
  await f.scan();
  assert.equal(f.sent.length, 1);
  const opts = { checkpoint: f.sent[0].checkpoint, triggerLabel: undefined };
  assert.equal((await f.run('issue', opts)).reason, 'model_profile_changed');
  assert.equal((await f.read()).execution.reasonCode, 'model_profile_changed');
  await f.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.local.modelCalls, 2);
});
test('모델이 바뀐 선행 대기의 재부착은 시간이 지나도 후속 실행을 만들지 않는다', async (t) => {
  const f = graph(t, 7, [1]);
  assert.equal((await f.run()).reason, 'waiting_dependency');
  resign(f, 'f'.repeat(64));
  const event = f.events[0];
  f.events.push({ ...event, id: 2, event: 'unlabeled' }, { ...event, id: 3 });
  const original = f.local.comment.body;
  const at = Date.now();
  for (const elapsed of [0, 60_000, 600_000]) {
    f.messages.length = 0;
    await f.scan(at + elapsed);
  }
  assert.equal(f.sent.length, 0);
  assert.match(f.messages.join(' '), /model_profile_changed · operator/);
  assert.equal(f.local.comment.body, original);
  assert.equal(f.local.modelCalls, 0);
});

test('dispatch 명시적 한도 거절은 리셋 이후 재대조하고 응답 유실은 재전송하지 않는다', async (t) => {
  const { RateLimitError } = await import('../src/github/rate-limit.ts');
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  const repo = f.rt.repo,
    call = repo.call,
    at = Date.now() + 60000;
  repo.call = async (p, ...args) => {
    if (p.endsWith('/dispatches')) throw new RateLimitError(at, 'primary');
    return call(p, ...args);
  };
  await assert.rejects(f.scan(), RateLimitError);
  repo.call = call;
  await f.scan(at - 1);
  assert.equal(f.sent.length, 0);
  await f.scan(at + 1);
  assert.equal(f.sent.length, 1);
});
test('다시 연 상위는 진행표만 갱신하고 새 하위 완료나 중단 해제가 있어야 종료한다', async (t) => {
  for (const signal of ['close', 'stop']) {
    const f = parentGraph(t),
      list = f.repo.list;
    const events = [{ event: 'reopened', created_at: '2026-12-28T03:00:00Z' }];
    f.repo.list = async (p, ...rest) =>
      p === '/issues/33/events' ? events : p.endsWith('/events') ? [] : list(p, ...rest);
    f.children[0].closed_at = '2026-12-28T02:00:00Z';
    await f.scan();
    await f.scan();
    assert.equal(f.parent.state, 'open');
    assert.ok(f.writes.some((x) => x.p === '/issues/33/comments'));
    if (signal === 'close') f.children[0].closed_at = '2026-12-28T04:00:00Z';
    else
      events.push({
        event: 'unlabeled',
        label: { name: 'ai:stop' },
        created_at: '2026-12-28T04:00:00Z',
      });
    await f.scan();
    assert.equal(f.parent.state, 'closed');
  }
});
test('REST 잔여 1회면 후속 요청 예약을 쓰지 않고 다음 대조에서 한 번만 요청한다', async (t) => {
  const f = graph(t, 7, [1]);
  await f.run();
  finish(f.sources[0]);
  f.rt.repo.restRemaining = 1;
  await assert.rejects(f.scan(), { code: 'github_rate_limit' });
  assert.equal(f.sent.length, 0);
  f.rt.repo.restRemaining = 100;
  await f.scan();
  await f.scan();
  assert.equal(f.sent.length, 1);
});

test('수동 후속 대조는 개별 인계를 읽기 전용으로 검증해 완료를 보고한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: now - 600000 });
  const f = handoverFixture();
  const policy = hash('config');
  f.prev.policy = policy;
  let row;
  const journal = new CheckpointJournal(
    {
      ...f.api,
      list: async () => [],
      call: async (_, method, payload) => (row = { ...comment(f.prev), body: payload.body }),
    },
    17,
    key,
  );
  await journal.save(f.prev);
  const { list, call } = f.api;
  f.api.list = async (path, ...args) => {
    if (path.includes('/runs?created=')) return [];
    if (path.startsWith('/issues?state=open')) return [];
    if (path.startsWith('/issues?state=closed')) return [f.child];
    if (path === '/issues/17/comments') return [row];
    return list(path, ...args);
  };
  f.api.call = async (path, method, ...args) => {
    assert.ok(!method || method === 'GET');
    return call(path, method, ...args);
  };
  const messages = [];
  assert.deepEqual(
    await reconcileV3(f.api, f.policy, key, policy, (x) => messages.push(x), now, {
      automatic: false,
    }),
    [],
  );
  assert(messages.some((message) => message.includes('#17 · 완료 · 수동 인계 증거 검증')));
});
