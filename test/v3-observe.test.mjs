import assert from 'node:assert/strict';
import { test } from 'node:test';
import { current, observationReader } from '../src/v3/live.ts';
import { GitHub, approval } from '../src/github/client.ts';
import { observe } from '../src/v3/observe.ts';
import { readConfig } from './fixtures.mjs';

const sha = 'a'.repeat(40),
  base = 'b'.repeat(40);
function fixture() {
  const policy = JSON.parse(readConfig('automatic'));
  policy.dependencies = { body: true };
  policy.preview = { environment: 'Preview', host: 'example.org' };
  const repo = { full_name: policy.repository };
  const issue = (number, body = null) => ({
    number,
    repository_url: 'https://api.github.com/repos/' + policy.repository,
    state: 'open',
    title: 'sample',
    labels: [],
    body,
    sub_issues_summary: { total: 0 },
  });
  const pull = (number) => ({
    number,
    state: 'open',
    merged: false,
    draft: false,
    head: { sha, ref: 'ai/issue-7', repo },
    base: { sha: base, ref: 'main', repo },
  });
  const ci = {
    id: 31,
    run_attempt: 2,
    event: 'pull_request',
    head_repository: repo,
    head_sha: sha,
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    pull_requests: [{ number: 8, head: { sha } }],
  };
  const data = {
    '/issues/7': issue(7, '선행 이슈: #2\n선행 PR: #9\n선행 PR: #6'),
    '/issues/7/dependencies/blocked_by': [issue(3), issue(2), issue(3)],
    '/issues/7/parent': null,
    '/issues/7/sub_issues': [],
    '/issues/7/events': [
      { id: 3, event: 'labeled', actor: { login: 'writer' }, label: { name: 'ai:develop' } },
    ],
    '/issues/2': issue(2, '선행 이슈: #1'),
    '/issues/3': issue(3, '선행 이슈: #1'),
    '/issues/1': issue(1),
    '/issues/2/dependencies/blocked_by': [],
    '/issues/3/dependencies/blocked_by': [],
    '/issues/1/dependencies/blocked_by': [],
    '/pulls/6': pull(6),
    '/pulls/9': pull(9),
    '/pulls/8': pull(8),
    '/branches/main': { name: 'main', commit: { sha: base }, protected: true },
    '/actions/workflows/ci.yml': { total_count: 2, workflow_runs: [{ ...ci, id: 30 }, ci] },
    '/actions/runs/31/attempts/2/jobs': {
      total_count: 1,
      jobs: [{ id: 1, name: '테스트', head_sha: sha, run_attempt: 2, conclusion: 'success' }],
    },
    '/deployments': [{ id: 15, sha, environment: 'Preview' }],
    '/deployments/15/statuses': [
      { id: 91, state: 'failure' },
      { id: 90, state: 'success' },
    ],
  };
  const calls = [];
  const api = new GitHub(policy.repository, 'test', async (url, opts) => {
    const u = new URL(url);
    const path = u.pathname
      .slice(('/repos/' + policy.repository).length)
      .replace('/ci.yml/runs', '/ci.yml');
    calls.push({ path, method: opts.method });
    const item = data[path];
    assert.notEqual(item, undefined, path);
    if (item === null) return new Response(null, { status: 404 });
    return Response.json(typeof item === 'function' ? await item(u) : item);
  });
  const read = (n, saved) => observe(api, policy, 7, n, saved);
  return { api, policy, read, data, calls, issue, ci };
}

test('관측 · 본문과 네이티브 선행 집합을 정규화하고 공통 선행을 한 번만 읽는다', async (t) => {
  const { read, data, calls, policy } = fixture();
  const first = await read();
  assert.equal(first.kind, 'observed');
  assert.deepEqual(first.relations, { parent: null, order: [], issues: [2, 3], pulls: [6, 9] });
  const paths = calls.map((c) => c.path);
  t.diagnostic(
    JSON.stringify({ get: paths.length, duplicates: paths.length - new Set(paths).size }),
  );
  assert.equal(paths.filter((p) => p === '/issues/1').length, 1);
  assert.equal(paths.length, new Set(paths).size);
  assert.equal(first.events[0].id, 3);
  data['/issues/7/dependencies/blocked_by'].reverse();
  data['/issues/7'].body = '선행 PR: #6\n선행 PR: #9\n선행 이슈: #2';
  assert.deepEqual((await read()).relations, first.relations);
  policy.dependencies.body = false;
  assert.deepEqual((await read()).relations.pulls, []);
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('관측 · 순차 하위의 실제 순서와 암묵적 선행을 유지하고 중첩과 순환을 거부한다', async () => {
  const { read, data, issue } = fixture();
  const parent = issue(10);
  parent.sub_issues_summary.total = 3;
  parent.labels = [{ name: 'ai:sequential' }];
  data['/issues/7/parent'] = parent;
  data['/issues/10/events'] = [];
  const siblings = [issue(3), issue(2), issue(7)];
  data['/issues/10/sub_issues'] = siblings;
  data['/issues/7/dependencies/blocked_by'] = [];
  const first = await read();
  assert.deepEqual(first.relations, {
    parent: 10,
    order: [3, 2, 7],
    issues: [2, 3],
    pulls: [6, 9],
  });
  siblings.splice(0, 2, issue(2), issue(3));
  assert.deepEqual((await read()).relations.order, [2, 3, 7]);
  siblings[0].sub_issues_summary.total = 1;
  assert.equal((await read()).code, 'nested');
  siblings[0].sub_issues_summary.total = 0;
  data['/issues/1'].body = '선행 이슈: #7';
  assert.equal((await read()).code, 'dependency_cycle');
});

test('관측 · HEAD의 최신 CI 실행·시도와 배포 상태를 읽고 새 관측에서 이전 결과를 재사용하지 않는다', async () => {
  const { read, data, calls, ci } = fixture();
  data['/issues/7'].labels.push({ name: 'preview' });
  const first = await read(8);
  assert.equal(first.kind, 'observed');
  assert.equal(first.candidate.run.id, 31);
  assert.equal(first.candidate.run.run_attempt, 2);
  assert.equal(first.candidate.jobs.length, 1);
  assert.equal(first.candidate.preview.status.id, 91);
  assert.equal(first.candidate.preview.status.state, 'failure');
  data['/branches/main'].commit.sha = 'c'.repeat(40);
  Object.assign(ci, { run_attempt: 3, conclusion: 'failure' });
  const next = await read(8);
  assert.equal(first.base.commit.sha, base);
  assert.notEqual(next.base.commit.sha, base);
  assert.equal(next.candidate.run.run_attempt, 3);
  assert.deepEqual(next.candidate.jobs, []);
  assert.equal(calls.filter((c) => c.path === '/pulls/8').length, 2);
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('관측 · 응답 지연 뒤 조회 실패, 부분 응답, 실제 빈 목록을 구별한다', async () => {
  const { read, data } = fixture();
  data['/issues/7/events'] = async () => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    throw Error('sensitive');
  };
  const error = await read();
  assert.equal(error.kind, 'unavailable');
  assert.ok(!JSON.stringify(error).includes('sensitive'));
  data['/issues/7/events'] = [];
  data['/actions/workflows/ci.yml'].total_count = 3;
  assert.equal((await read(8)).kind, 'partial');
  data['/actions/workflows/ci.yml'] = { total_count: 0, workflow_runs: [] };
  data['/deployments'] = [];
  const empty = await read(8);
  assert.equal(empty.kind, 'observed');
  assert.equal(empty.candidate.run, null);
  assert.equal(empty.candidate.preview, null);
  assert.equal(empty.parent, null);
  data['/pulls/8'] = null;
  assert.equal((await read(8)).kind, 'unavailable');
});

test('관측 · HEAD 전환 후 다른 시도와 이전 HEAD의 CI·배포 결과를 섞지 않는다', async () => {
  const { read, data } = fixture();
  data['/issues/7'].labels.push({ name: 'preview' });
  data['/actions/runs/31/attempts/2/jobs'].jobs[0].run_attempt = 1;
  assert.equal((await read(8)).kind, 'partial');
  data['/pulls/8'].head.sha = 'e'.repeat(40);
  const current = await read(8);
  assert.equal(current.candidate.run, null);
  assert.equal(current.candidate.preview, null);
});
test('관측 · 아티팩트 목록과 같은 실행의 최신 증빙을 읽고 잘린 입력은 보류한다', async () => {
  const { read, policy, data } = fixture();
  data['/issues/7'].labels.push({ name: 'preview' });
  policy.preview = { artifact: 'preview' };
  const item = { id: 91, name: 'preview', expired: false, expires_at: '2030-01-01T00:00:00Z' };
  data['/actions/runs/31/artifacts'] = { total_count: 1, artifacts: [item] };
  assert.deepEqual((await read(8)).candidate.preview.artifacts, [item]);
  delete data['/issues/7'].body;
  assert.equal((await read(8)).kind, 'partial');
});

test('관측 · 응답 요약과 고유 항목 수가 다르거나 라벨 작업자가 없으면 보류한다', async () => {
  const { read, data } = fixture();
  const root = data['/issues/7'];
  root.issue_dependencies_summary = { blocked_by: 2, total_blocked_by: 2 };
  assert.equal((await read()).kind, 'observed');
  root.issue_dependencies_summary.blocked_by = 3;
  assert.equal((await read()).kind, 'partial');
  root.issue_dependencies_summary.blocked_by = 2;
  root.sub_issues_summary.total = 1;
  assert.equal((await read()).kind, 'partial');
  root.sub_issues_summary.total = 0;
  const label = data['/issues/7/events'][0];
  delete label.actor;
  for (const event of ['labeled', 'unlabeled']) {
    label.event = event;
    assert.equal((await read()).kind, 'partial');
  }
});

test('관측 · 선택적인 상위 404와 필수 선행 목록 404를 구분한다', async () => {
  const { read, data } = fixture();
  assert.equal((await read()).parent, null);
  data['/issues/7/dependencies/blocked_by'] = null;
  assert.deepEqual(await read(), { kind: 'unavailable', code: 'github_404' });
});

test('관측 · 선행 형제끼리 암묵적 순차 관계와 반대되는 의존을 만들면 거부한다', async () => {
  const { read, data, issue } = fixture();
  const parent = issue(10);
  parent.sub_issues_summary.total = 3;
  parent.labels = [{ name: 'ai:sequential' }];
  data['/issues/7/parent'] = parent;
  data['/issues/10/events'] = [];
  data['/issues/10/sub_issues'] = [issue(2), issue(3), issue(7)];
  data['/issues/2'].body = '선행 이슈: #3';
  assert.equal((await read()).code, 'dependency_cycle');
});

test('관측 · 이미 완료된 선행도 전체 관계 수에 포함한다', async () => {
  const { data, read } = fixture();
  const summary = { blocked_by: 0, total_blocked_by: 2 };
  data['/issues/7'].issue_dependencies_summary = summary;
  for (const item of data['/issues/7/dependencies/blocked_by']) item.state = 'closed';
  for (const id of [2, 3]) data['/issues/' + id].state = 'closed';
  const facts = await read();
  assert.equal(facts.kind, 'observed');
  assert.deepEqual(facts.relations.issues, [2, 3]);
  summary.total_blocked_by = 3;
  assert.equal((await read()).kind, 'partial');
});
test('관측 · 선행 대상의 종류·저장소·404를 루트 조회 장애와 구분한다', async () => {
  for (const field of [
    { pull_request: {} },
    { repository_url: 'https://api.github.com/repos/other/project' },
  ]) {
    const { data, read } = fixture();
    Object.assign(data['/issues/7/dependencies/blocked_by'][0], field);
    assert.deepEqual(await read(), { kind: 'invalid', code: 'dependency' });
  }
  for (const path of ['/issues/2', '/pulls/6']) {
    const { data, read } = fixture();
    data[path] = null;
    assert.deepEqual(await read(), { kind: 'invalid', code: 'dependency_not_found' });
  }
  const { data, read } = fixture();
  data['/issues/7'] = null;
  assert.equal((await read()).kind, 'unavailable');
});
test('관측 · 무관한 라벨의 삭제된 작업자는 무시하고 보류 라벨은 확인한다', async () => {
  const { data, read } = fixture();
  const label = { name: 'bug' };
  data['/issues/7/events'].push({ id: 77, event: 'unlabeled', label, actor: null });
  assert.equal((await read()).kind, 'observed');
  for (const name of [
    'ai:develop:claude',
    'ai:sequential',
    'preview',
    'ai:manual-merge',
    'ai:stop',
  ]) {
    label.name = name;
    assert.equal((await read()).kind, 'partial');
  }
});

test('프리뷰 설정만 있으면 생략하고 해제 이력과 저장 증거는 새로 확인한다', async () => {
  const { read, data, calls, policy } = fixture();
  for (const artifact of [false, true]) {
    if (artifact) {
      policy.preview = { artifact: 'preview' };
      data['/actions/runs/31/artifacts'] = { total_count: 0, artifacts: [] };
    }
    const path = artifact ? '/actions/runs/31/artifacts' : '/deployments';
    const count = () => calls.filter((c) => c.path === path).length;
    const before = count();
    assert.equal((await read(8)).candidate.preview, null);
    assert.equal(count(), before);
    data['/issues/7/events'].push({
      id: 55,
      event: 'unlabeled',
      actor: { login: 'writer' },
      label: { name: 'preview' },
    });
    await read(8);
    data['/issues/7/events'].pop();
    assert.equal(count(), before + 1);
    await read(8, true);
    assert.equal(count(), before + 2);
  }
});

test('승인과 관측이 같은 페이지와 권한만 공유하고 다음 검증에서는 다시 읽는다', async () => {
  const { api, policy, data, calls } = fixture();
  const path = '/issues/7/events';
  const [grant] = data[path];
  data['/issues/7'].labels = [grant.label];
  const permission = '/collaborators/writer/permission';
  data[permission] = { permission: 'write' };
  const first = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, event: 'commented' }));
  let last = [{ ...grant, id: 101 }];
  data[path] = (u) => (u.searchParams.get('page') === '1' ? first : last);
  const check = async () => {
    const reader = observationReader(api);
    const issue = await reader.call('/issues/7');
    const approved = await approval(reader, issue, grant.label.name);
    const observation = await observe(reader, policy, 7);
    const allowed = await reader.writer('writer');
    return { approved, observation, allowed };
  };
  const initial = await check();
  assert.equal(initial.approved.id, 101);
  assert.equal(initial.allowed, true);
  assert.equal(initial.observation.events.length, 101);
  for (const [p, n] of [
    [path, 2],
    [permission, 1],
    ['/issues/7', 1],
  ])
    assert.equal(calls.filter((c) => c.path === p).length, n);
  data[permission] = { permission: 'read' };
  assert.equal((await check()).approved, undefined);
  data[permission] = { permission: 'write' };
  last.push({ ...grant, id: 102, label: { name: 'ai:stop' } });
  assert.equal((await check()).approved.stopId, 102);
  last.push({ ...grant, id: 103 });
  assert.equal((await check()).approved.id, 103);
  last.push({ id: 104, event: 'unlabeled', label: { name: 'preview' } });
  assert.equal((await check()).observation.kind, 'partial');
  last = first;
  await assert.rejects(check(), { code: 'pagination' });
  data[path] = () => {
    throw new Error('unavailable');
  };
  await assert.rejects(check(), /unavailable/);
});

test('검증 읽기는 인증 주체·조회 조건을 분리하고 쓰기 요청은 거부한다', async () => {
  const { api, policy, calls, data } = fixture();
  const reader = observationReader(api);
  const other = new GitHub(policy.repository, 'different', () =>
    assert.fail('unexpected transport'),
  );
  await assert.rejects(
    current({ repo: other, config: policy, issue: 7 }, null, false, { reader }),
    { code: 'api_contract' },
  );
  const path = '/issues/7/parent';
  data[path] = null;
  assert.equal(await reader.call(path, 'GET', undefined, true), null);
  await assert.rejects(reader.call(path), { code: 'github_404' });
  await assert.rejects(reader.call(path, 'POST', {}), { code: 'api_contract' });
  assert.equal(calls.length, 2);
});
