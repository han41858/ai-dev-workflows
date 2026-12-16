import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github/client.ts';
import { run } from '../src/pipeline.ts';
import { verifiedChild } from '../src/session.ts';
import { project, readConfig } from './fixtures.mjs';

const config = JSON.parse(readConfig('automatic'));
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const created = '2025-01-01T00:00:00Z';
const during = '2025-01-01T00:10:00Z';
const merged = '2025-01-01T00:20:00Z';

function evidence(c = config, head = sha) {
  const repo = { full_name: c.repository };
  const pr = {
    merged: true,
    number: 8,
    head: { sha: head, repo, ref: 'ai/issue-7' },
    base: { repo, ref: c.base },
    created_at: created,
    merged_at: merged,
  };
  const link = { number: 8, head: { sha: head } };
  const candidate = {
    id: 10,
    run_attempt: 2,
    status: 'completed',
    conclusion: 'success',
    head_sha: head,
    head_repository: repo,
    event: 'pull_request',
    path: '.github/workflows/' + c.ci.workflow,
    head_branch: pr.head.ref,
    created_at: during,
    pull_requests: [],
  };
  const direct = { ...candidate, id: 9, pull_requests: [link] };
  const jobs = c.ci.jobs.map((name) => ({
    name,
    head_sha: head,
    run_attempt: 2,
    conclusion: 'success',
  }));
  const related = [structuredClone(link)];
  const runs = [candidate];
  const api = new GitHub(c.repository, 'stub');
  api.call = async (path) => {
    assert.equal(path, '/pulls/8');
    return pr;
  };
  api.list = async (path) => {
    if (path.startsWith('/actions/workflows/')) return runs;
    if (path === '/commits/' + head + '/pulls') return related;
    assert.match(path, /^\/actions\/runs\/(9|10)\/attempts\/2\/jobs$/);
    return jobs;
  };
  return { candidate, direct, pr, related, runs, jobs, api, check: () => api.ci(c, head, 8) };
}

test('머지 직후 CI 연결이 사라져도 자식 종료와 순차 선행 검증에 같은 최종 HEAD를 사용한다', async (t) => {
  const { rt, hooks, local } = project(t, 'automatic');
  const state = await run(rt, 'develop', hooks);
  const e = evidence(rt.config, state.head);
  local.pr.created_at = created;
  const list = rt.repo.list;
  delete rt.repo.ci;
  rt.repo.list = async (path, key) => {
    if (path.startsWith('/actions/workflows/')) return local.pr.merged ? [e.candidate] : [e.direct];
    if (path.startsWith('/actions/runs/') || path.startsWith('/commits/'))
      return e.api.list(path, key);
    return list(path, key);
  };
  assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
  assert.equal(local.issue.state_reason, 'completed');
  assert.equal(local.closeCount, 1);
  const verify = () => verifiedChild(rt.repo, rt.config, rt.key, rt.policySHA, 7);
  assert.equal(await verify(), true);
  e.candidate.conclusion = 'failure';
  assert.equal(await verify(), false);
});

test('머지 전에는 직접 연결만 인정하고 최신 직접 연결에는 추가 조회를 하지 않는다', async () => {
  const e = evidence();
  e.pr.merged = false;
  assert.equal(await e.check(), 'unknown');
  e.runs.push(e.direct);
  assert.equal(await e.check(), 'pass');
  e.direct.id = 10;
  e.candidate.id = 9;
  e.api.call = async () => assert.fail('불필요한 PR 조회');
  assert.equal(await e.check(), 'pass');
});

test('직접 연결이 없는 실행은 머지된 PR과 커밋의 유일한 연결 및 실행 범위를 검증한다', async () => {
  assert.equal(await evidence().check(), 'pass');
  for (const change of [
    (e) => e.pr.number++,
    (e) => (e.pr.head.sha = other),
    (e) => (e.pr.head.repo = null),
    (e) => (e.pr.base.repo = null),
    (e) => (e.pr.base.ref = 'other'),
    (e) => (e.candidate.head_sha = other),
    (e) => (e.candidate.event = 'push'),
    (e) => (e.candidate.head_repository = { full_name: 'other/repo' }),
    (e) => (e.candidate.path = 'other.yml'),
    (e) => (e.candidate.head_branch = 'other'),
    (e) => (e.candidate.created_at = '2024-12-31T23:59:59Z'),
    (e) => (e.candidate.created_at = '2025-01-01T00:20:01Z'),
    (e) => (e.pr.merged_at = null),
    (e) => (e.candidate.pull_requests = [{ number: 9, head: { sha } }]),
    (e) => delete e.candidate.pull_requests,
    (e) => e.related.pop(),
    (e) => e.related.push({ number: 9 }),
    (e) => e.related[0].number++,
    (e) => (e.related[0].head.sha = other),
  ]) {
    const e = evidence();
    change(e);
    assert.equal(await e.check(), 'unknown', String(change));
  }
});

test('최신 실행이나 현재 시도의 필수 Job을 이전 성공으로 대체하지 않는다', async () => {
  const e = evidence();
  e.runs.unshift(e.direct);
  e.candidate.conclusion = 'failure';
  assert.equal(await e.check(), 'failed');
  e.candidate.conclusion = 'cancelled';
  assert.equal(await e.check(), 'cancelled');
  e.candidate.status = 'in_progress';
  assert.equal(await e.check(), 'waiting');
  e.candidate.status = 'completed';
  e.candidate.conclusion = 'success';
  e.jobs[0].conclusion = 'failure';
  assert.equal(await e.check(), 'failed');
  e.jobs[0].conclusion = 'success';
  e.jobs[0].run_attempt = 1;
  assert.equal(await e.check(), 'unknown');
  e.jobs[0].run_attempt = 2;
  e.jobs[0].head_sha = other;
  assert.equal(await e.check(), 'unknown');
  e.jobs[0].head_sha = sha;
  e.related.push({ number: 9 });
  assert.equal(await e.check(), 'unknown');
});

test('다른 브랜치 또는 PR 기간 밖의 최신 빈 연결 실행은 직접 연결된 성공을 대체하지 않는다', async () => {
  for (const mismatch of [
    { head_branch: 'ai/issue-9' },
    { created_at: '2024-12-31T23:59:59Z' },
    { created_at: '2025-01-01T00:20:01Z' },
  ]) {
    const e = evidence();
    e.runs.push(e.direct);
    Object.assign(e.candidate, mismatch, { conclusion: 'failure' });
    assert.equal(await e.check(), 'pass', JSON.stringify(mismatch));
  }
});
