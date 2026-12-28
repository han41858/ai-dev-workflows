import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';

async function dependencies(t) {
  const f = fixture(t);
  const { repo, config } = f.rt;
  config.dependencies = { body: true, githubCompletion: true };
  f.local.issue.body = '선행 이슈: #5';
  const prior = {
    ...f.local.issue,
    number: 5,
    node_id: 'issue5',
    body: '',
    labels: [],
    state: 'closed',
    state_reason: 'completed',
  };
  const base = await repo.head(config.base);
  const origin = { full_name: repo.repo };
  const pr = {
    number: 3,
    state: 'closed',
    merged: true,
    merge_commit_sha: base,
    base: { sha: base, ref: config.base, repo: origin },
    head: { sha: 'a'.repeat(40), ref: 'previous', repo: origin },
  };
  const { call, list, writer } = repo;
  const counts = { config: 0, events: 0, graph: 0, permissions: 0, proofs: 0 };
  repo.call = async (path, ...args) => {
    if (path.startsWith('/contents/')) {
      assert.match(path, /ref=[0-9a-f]{40}$/);
      counts.config++;
    }
    if (path.startsWith('/issues/7/events')) counts.events++;
    if (path.startsWith('/issues/5/dependencies/blocked_by')) {
      counts.graph++;
      return [];
    }
    if (path === '/issues/5') return prior;
    if (path === '/pulls/3') return pr;
    return call(path, ...args);
  };
  repo.list = async (path, ...args) => (path === '/issues/5/comments' ? [] : list(path, ...args));
  repo.writer = async (login) => {
    counts.permissions++;
    return writer(login);
  };
  repo.closingPulls = async () => {
    counts.proofs++;
    return [3];
  };
  return { ...f, prior, pr, counts };
}

test('모델 추가 요청에는 설정·승인·선행 근거를 다시 읽지 않고 리뷰 단계에서 재확인한다', async (t) => {
  const f = await dependencies(t);
  const reads = [];
  f.local.respond = (dev, result) => {
    reads.push({ ...f.counts });
    if (dev && reads.length === 1) return { ...result, status: 'in_progress', title: '' };
    if (dev)
      return {
        ...result,
        edits: [
          {
            path: 'src/sum.mjs',
            before: 'a - b;',
            after: 'a - b;\nexport const negate = (a) => -a;',
          },
        ],
      };
    return result;
  };
  await f.run();
  assert.equal(f.local.prCount, 1);
  assert.equal(reads.length, 3);
  assert.deepEqual(reads[0], { config: 1, events: 1, graph: 1, permissions: 1, proofs: 1 });
  assert.deepEqual(reads[1], reads[0]);
  assert.ok(reads[0].proofs > 0 && reads[2].proofs > reads[1].proofs);
  assert.equal(f.counts.config, 1);
  t.diagnostic(JSON.stringify({ reads, total: f.counts }));
});

for (const [name, change] of [
  ['선행 중단', (f) => f.prior.labels.push({ name: 'ai:stop' })],
  ['선행 재열기', (f) => (f.prior.state = 'open')],
  ['머지 취소', (f) => (f.pr.merged = false)],
  ['승인 권한 취소', (f) => (f.rt.repo.writer = async () => false)],
  ['본문 편집', (f) => (f.local.issue.body += '\n새 요청')],
])
  test(name + ' 후 이전 사전 확인으로 게시하지 않는다', async (t) => {
    const f = await dependencies(t);
    f.local.respond = (dev, result) => {
      if (dev) change(f);
      return result;
    };
    const decision = await f.run();
    assert.ok(['dependency_changed', 'scope_changed'].includes(decision.reason), decision.reason);
    assert.equal(f.local.modelCalls, 1);
    assert.equal(await f.rt.repo.head('ai/issue-7'), null);
    assert.equal(f.local.prCount, 0);
  });

test('작업 도중 기준 커밋이 바뀌면 해당 SHA의 설정을 다시 검증한다', async (t) => {
  const f = fixture(t);
  const { repo, config } = f.rt;
  const { call } = repo;
  const refs = [];
  const initial = await repo.head(config.base);
  repo.call = async (path, ...args) => {
    if (path.startsWith('/contents/')) {
      const ref = path.split('ref=')[1];
      refs.push(ref);
      if (ref !== initial) return { type: 'file', content: Buffer.from('{}').toString('base64') };
    }
    return call(path, ...args);
  };
  f.local.respond = (dev, result) => {
    if (dev) f.local.advance();
    return result;
  };
  assert.equal((await f.run()).reason, 'policy_changed');
  assert.deepEqual(refs, [initial, await repo.head(config.base)]);
  assert.equal(await repo.head('ai/issue-7'), null);
});
