import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { project } from './fixtures.mjs';
import { runV3 } from '../src/pipeline.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';

function fixture(t, name = 'automatic', n = 7) {
  const { rt, local, hooks } = project(t, name);
  const api = rt.repo,
    call = api.call;
  rt.issue = local.issue.number = n;
  const map = (p) =>
    p
      .replace('/issues/' + n + '/', '/issues/7/')
      .replace('/pulls/' + (n + 1), '/pulls/8')
      .replace(/^\/issues\/17$/, '/issues/7');
  if (n !== 7 || name !== 'automatic' || !t.name.startsWith('이슈에서 검증'))
    hooks.runner = () => ({ ok: true, ms: 1 });
  local.issue.repository_url = 'https://api.github.com/repos/' + api.repo;
  local.issue.node_id = 'issue7';
  const list = api.list;
  api.list = async (p, k) => (p.startsWith('/actions/') ? (await api.call(p))[k] : list(map(p)));
  const events = local.issue.labels.map((label, i) => ({
    id: i + 1,
    event: 'labeled',
    label,
    actor: { login: 'maintainer' },
    created_at: '2026-01-01T00:00:00Z',
  }));
  api.call = async (path, ...args) => {
    path = map(path);
    if (path.startsWith('/deployments?')) return [];
    if (path.startsWith('/branches/'))
      return {
        name: rt.config.base,
        protected: true,
        commit: { sha: await api.head(rt.config.base) },
      };
    if (path.startsWith('/issues/7/events')) return events;
    if (path.startsWith('/issues/7/dependencies/') || path.startsWith('/issues/7/sub_issues'))
      return [];
    if (path.startsWith('/actions/')) {
      const sha = await api.head('ai/issue-' + n);
      const run = {
        id: 91,
        head_sha: sha,
        head_repository: { full_name: api.repo },
        event: 'pull_request',
        path: '.github/workflows/' + rt.config.ci.workflow,
        run_attempt: 1,
        status: 'completed',
        conclusion: local.ci === 'pass' ? 'success' : 'failure',
        pull_requests: [{ number: n + 1, head: { sha } }],
      };
      if (path.includes('/artifacts'))
        return {
          total_count: local.artifact ? 1 : 0,
          artifacts: local.artifact
            ? [
                {
                  id: local.artifact,
                  name: rt.config.preview.artifact,
                  expired: false,
                  expires_at: '2099-01-01T00:00:00Z',
                },
              ]
            : [],
        };
      if (path.includes('/jobs'))
        return {
          total_count: 1,
          jobs: [
            {
              id: 22,
              name: rt.config.ci.jobs[0],
              head_sha: sha,
              run_attempt: 1,
              conclusion: 'success',
            },
          ],
        };
      return { total_count: 1, workflow_runs: [run] };
    }
    const value = await call(path, ...args);
    if (path === '/pulls' && args[0] === 'POST') local.pr.number = n + 1;
    return value;
  };
  const run = (stage = 'issue', extra = {}) => runV3({ ...rt, ...extra }, stage, hooks);
  const read = () => new CheckpointJournal(api, n, rt.key).load();
  return { rt, local, run, read, hooks, events };
}

test('이슈에서 검증과 독립 리뷰를 마친 뒤 차례에서 조건부 머지만 하고 종료는 이슈에서 수행한다', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).action, 'queue_merge');
  const c = await f.read();
  assert.equal(c.evidence.reviewed, c.evidence.validated);
  assert.equal(c.usage.requests, 2);
  assert.equal(f.local.modelCalls, 2);
  await f.run('merge');
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 0);
  await f.run('followup');
  assert.equal(f.local.closeCount, 1);
  assert.equal((await f.read()).execution.status, 'completed');
  await f.run();
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  assert.equal(f.local.modelCalls, 2);
});
test('기준 변경은 차례를 반환하고 갱신·재검증은 다른 이슈의 머지를 막지 않는다', async (t) => {
  const a = fixture(t),
    b = fixture(t, 'automatic', 17);
  await a.run();
  await b.run();
  const old = await a.read();
  a.local.advance();
  assert.equal((await a.run('merge')).action, 'release');
  assert.equal(a.local.modelCalls, 2);
  const request = a.hooks.request;
  a.hooks.request = async (...args) => {
    const c = await a.read();
    assert.equal(c.evidence.reviewed, undefined);
    assert.notEqual(c.evidence.validated, old.evidence.validated);
    await b.run('merge');
    assert.equal(b.local.mergeCount, 1);
    return request(...args);
  };
  await a.run('followup');
  const next = await a.read();
  assert.equal(next.usage.base_refresh, 1);
  assert.equal(next.evidence.reviewed, next.evidence.validated);
  assert.equal(a.local.mergeCount, 0);
  assert.equal(b.local.mergeCount, 1);
  a.hooks.request = request;
  a.local.git('commit', '-qm', 'again', '--allow-empty');
  await a.run('followup');
  a.local.git('commit', '-qm', 'again', '--allow-empty');
  assert.equal((await a.run('followup')).reason, 'budget_exhausted');
});
test('차례 직전 보류·필수 검사 실패·보호 설정 변경을 재확인한다', async (t) => {
  const f = fixture(t);
  await f.run();
  for (const label of ['ai:stop', 'ai:manual-merge', 'preview']) {
    f.local.issue.labels.push({ name: label });
    await f.run('merge');
    f.local.issue.labels.pop();
  }
  f.local.ci = 'fail';
  await f.run('merge');
  f.local.ci = 'pass';
  const list = f.rt.repo.list;
  f.rt.repo.list = async (p) => (p.startsWith('/rules/') ? [] : list(p));
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  assert.equal(f.local.modelCalls, 2);
});
test('모델 응답 유실은 미확정으로 남고 다음 요청에서 자동 재호출하지 않는다', async (t) => {
  const f = fixture(t);
  let calls = 0;
  f.hooks.request = async () => {
    calls++;
    throw Error('secret');
  };
  await f.run();
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'operation_uncertain');
  assert.equal(c.usage.requests, 1);
  assert.equal(calls, 1);
});
test('v3 호출부만 명시적으로 선택하며 머지 차례에는 공급자 키를 전달하지 않는다', () => {
  const template = parse(readFileSync('templates/v3/ai-development.yml', 'utf8'));
  const normal = readFileSync('templates/ai-development.yml', 'utf8');
  assert.doesNotMatch(normal, /v3-|AI_V3_ENABLED/);
  assert.match(template.jobs.develop.if, /AI_V3_ENABLED == 'true'/);
  assert.equal(
    template.concurrency.group,
    'ai-issue-${{ github.event.issue.number || inputs.issue }}',
  );
  assert.equal(
    template.jobs.complete.concurrency.group,
    'ai-merge-${{ github.event.repository.default_branch }}',
  );
  assert.equal(template.jobs.followup.needs, 'complete');
  assert.equal(
    template.jobs.followup.if,
    "!cancelled() && (needs.complete.result == 'success' || needs.complete.result == 'failure')",
  );
  assert.equal(template.jobs.followup.concurrency, undefined);
  assert.deepEqual(
    Object.values(template.jobs).map((j) => j.steps[0].with.stage),
    ['v3-issue', 'v3-merge', 'v3-followup'],
  );
  assert.doesNotMatch(JSON.stringify(template.jobs.complete), /OPENAI_API_KEY|ANTHROPIC_API_KEY/);
});
test('승인 후 편집과 보호 경로 변경은 게시되지 않는다', async (t) => {
  const f = fixture(t);
  f.rt.repo.lastEdit = async () => '2026-02-01T00:00:00Z';
  assert.equal((await f.run()).reason, 'scope_changed');
  assert.equal(f.local.modelCalls, 0);
  f.rt.repo.lastEdit = async () => null;
  f.local.respond = (dev, result) =>
    dev
      ? { ...result, edits: [{ path: '.github/workflows/ci.yml', before: null, after: 'x' }] }
      : result;
  await f.run();
  assert.equal(f.local.prCount, 0);
  assert.equal((await f.read()).execution.status, 'needs_human');
});
test('사람 확인 요청 시 승인되지 않은 후보는 머지하지 않는다', async (t) => {
  const f = fixture(t);
  f.local.respond = (dev, result) =>
    dev
      ? result
      : { ...result, status: 'needs_human', verdict: 'hold', reasonDetailCode: 'human_decision' };
  await f.run();
  assert.equal((await f.read()).execution.reasonCode, 'review_blocked');
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  f.local.respond = undefined;
  await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 });
  assert.equal(f.local.modelCalls, 3);
  assert.equal((await f.read()).execution.status, 'waiting_merge');
});
test('머지 예약 직후 보류가 생기면 요청을 보내지 않고 미확정 예약도 남기지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  const api = f.rt.repo,
    call = api.call;
  api.call = async (path, ...args) => {
    const result = await call(path, ...args);
    if (path === '/issues/comments/1' && args[0] === 'PATCH') {
      const body = args[1].body;
      const marker = JSON.parse(
        Buffer.from(body.split('-ai-state:')[1].split(' -->')[0], 'base64').toString(),
      );
      if (marker.engine.execution.reservation?.kind === 'merge')
        f.local.issue.labels.push({ name: 'ai:manual-merge' });
    }
    return result;
  };
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  assert.equal((await f.read()).execution.reservation, undefined);
  assert.equal((await f.run('followup')).reason, 'manual_merge');
});
test('프리뷰 게시와 승인 이후 산출물이 바뀌면 같은 HEAD도 새 확인을 요구한다', async (t) => {
  const f = fixture(t);
  f.local.issue.labels.push({ name: 'preview' });
  f.events.push({ ...f.events[0], id: 2, label: { name: 'preview' } });
  f.local.artifact = 101;
  assert.equal((await f.run()).action, 'publish_preview');
  assert.match(f.local.comment.body, /artifacts\/101/);
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled', created_at: '2090-02-02T00:00:00Z' });
  assert.equal((await f.run()).action, 'queue_merge');
  f.local.artifact = 102;
  assert.equal((await f.run('merge')).action, 'release');
  await f.run('followup');
  assert.match(f.local.comment.body, /artifacts\/102/);
  assert.equal(f.local.mergeCount, 0);
});
test('머지와 이슈 종료 응답이 유실돼도 실제 기록을 확인해 한 번만 실행한다', async (t) => {
  const f = fixture(t);
  await f.run();
  f.local.failAfter = 'merge';
  await f.run('merge');
  f.local.failAfter = 'close';
  await f.run('followup');
  await f.run();
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  assert.equal((await f.read()).execution.status, 'completed');
});

test('수동 머지 보류는 상태로 표시하고 권한자가 해제한 뒤에만 차례를 요청한다', async (t) => {
  const f = fixture(t, 'manual');
  assert.equal((await f.run()).reason, 'manual_merge');
  assert.equal((await f.read()).execution.reasonCode, 'manual_merge');
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled', actor: { login: 'reader' } });
  assert.equal((await f.run()).reason, 'manual_merge');
  f.events.push({ ...f.events[1], id: 4, event: 'unlabeled' });
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 2);
});

test('늦은 재개가 이미 게시된 중단 기록을 덮어쓰지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  f.local.ci = 'fail';
  await f.run();
  const before = f.local.comment.body;
  f.local.issue.labels.push({ name: 'ai:stop' });
  await f.run('issue', { runId: 124, resume: true, actor: 'maintainer' });
  assert.equal(before, f.local.comment.body);
});
test('머지 대기 중 중단은 승인자의 명시적 재개 뒤에만 기존 후보로 돌아간다', async (t) => {
  const f = fixture(t);
  await f.run();
  f.local.issue.labels.push({ name: 'ai:stop' });
  f.events.push({ ...f.events[0], id: 2, label: { name: 'ai:stop' } });
  await f.run('issue');
  assert.equal((await f.read()).execution.status, 'stopped');
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled' });
  assert.equal((await f.run()).reason, 'stop_confirmation');
  assert.equal(
    (await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 })).action,
    'queue_merge',
  );
  assert.equal((await f.read()).approval.confirmedStop, 2);
  await f.run('merge', { runId: 124 });
  assert.equal(f.local.mergeCount, 1);
});

test('입력 한도와 검증된 중간 제출 범위를 상태에 남긴다', async (t) => {
  const f = fixture(t);
  f.rt.config.limits.inputBytes = 10000;
  f.local.respond = (dev) =>
    dev
      ? {
          status: 'in_progress',
          title: '',
          summary: '작성 중',
          edits: [
            { path: 'src/sum.mjs', before: 'a + b;', after: 'a + b; // ' + 'x'.repeat(20000) },
          ],
        }
      : undefined;
  assert.equal((await f.run()).reason, 'input_limit');
  const c = await f.read();
  assert.equal(c.limit.limit, 10000);
  assert.ok(c.limit.size > 10000);
  assert.deepEqual(c.limit.progress, { submissions: 1, edits: 1, paths: ['src/sum.mjs'] });
  assert.match(f.local.comment.body, /바이트 초과/);
});
