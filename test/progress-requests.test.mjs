import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './v3-fixture.mjs';
import { reconcileV3 } from '../src/reconcile.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { readSigned } from '../src/github/journal.ts';
import { state, config, key, merged } from './reconciliation-fixtures.mjs';
import { proof, hash } from '../src/policy.ts';

test('요청 수와 모델은 예약과 함께 저장하고 같은 단계를 다시 쓰지 않는다', async (t) => {
  const f = fixture(t);
  const { repo, key } = f.rt;
  const call = repo.call;
  const rows = [];
  repo.call = async (path, method, data, ...args) => {
    if (data?.body && ['/issues/comments/1', '/issues/7/comments'].includes(path))
      rows.push(readSigned(data.body, repo.repo, 7, key));
    return call(path, method, data, ...args);
  };
  assert.equal((await f.run()).action, 'queue_merge');
  for (const [i, c] of rows.entries()) {
    const last = rows[i - 1];
    for (const [counter, kind] of [
      ['development', 'develop'],
      ['review', 'review'],
    ]) {
      if ((c.usage[counter] ?? 0) > (last?.usage[counter] ?? 0))
        assert.equal(c.execution.reservation?.kind, kind);
    }
  }
  // Each write stores a fact that a resumption needs. A phase alone never causes one.
  const facts = (c) => {
    const { reservation, receipts, model, status, lastRepair } = c?.execution ?? {};
    return {
      reserved: reservation?.kind,
      settled: receipts?.length ?? 0,
      model,
      waiting: status?.startsWith('waiting'),
      lastRepair,
      usage: c?.usage,
      evidence: c?.evidence,
    };
  };
  assert.deepEqual(
    rows.map((c, i) => {
      const now = facts(c),
        last = facts(rows[i - 1]);
      return Object.keys(now).filter((k) => JSON.stringify(now[k]) !== JSON.stringify(last[k]));
    }),
    [
      ['waiting', 'usage', 'evidence'], // 승인·계획과 실행 횟수
      ['reserved', 'usage', 'evidence'], // 개발 요청 예약과 기준
      ['model', 'usage'], // 개발 응답과 기본 전략 사용량
      ['reserved', 'settled', 'model'], // 응답 사용 확정
      ['reserved', 'usage'], // 푸시 예약
      ['reserved', 'settled', 'evidence'], // 푸시 결과와 검증 근거
      ['reserved', 'usage'], // PR 예약
      ['reserved', 'settled', 'evidence'], // PR 번호
      ['reserved', 'usage'], // 리뷰 요청 예약
      ['model', 'usage'], // 리뷰 응답과 기본 전략 사용량
      ['reserved', 'settled', 'evidence'], // 리뷰 승인
      ['reserved', 'usage'], // Draft 해제 예약
      ['reserved', 'settled', 'model', 'waiting'], // 해제 결과와 CI 대기
    ],
  );
  assert.equal(rows.at(-1).usage.requests, 2);
  assert.equal(rows.at(-1).execution.receipts.length, 5);
});

async function record(number) {
  let body;
  const api = {
    repo: config.repository,
    list: async () => [],
    call: async (_, method, b) => {
      body = b.body;
      return { id: 1, user: { login: 'github-actions[bot]' }, body };
    },
  };
  const checked = proof(state.base, state.head);
  const s = {
    ...state,
    issue: number,
    status: 'completed',
    phase: 'completion',
    pullNumber: number + 100,
    policy: hash('config'),
    validated: checked,
    reviewed: checked,
    mergedSha: merged,
  };
  await new CheckpointJournal(api, number, key).save(s);
  return body;
}

test('완료 이슈의 서명된 진행 댓글을 일괄 조회하고 불완전한 근거만 개별 확인한다', async () => {
  const issues = Array.from({ length: 10 }, (_, i) => ({
    number: i + 1,
    node_id: 'I' + i,
    state: 'closed',
    state_reason: 'completed',
    comments: 1,
    labels: [{ name: 'ai:develop' }],
  }));
  const nodes = await Promise.all(
    issues.map(async (i) => ({
      id: i.node_id,
      number: i.number,
      repository: { nameWithOwner: config.repository },
      state: 'CLOSED',
      __typename: 'Issue',
      stateReason: 'COMPLETED',
      comments: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [
          { body: await record(i.number), author: { __typename: 'Bot', login: 'github-actions' } },
        ],
      },
    })),
  );
  const rest = [],
    batches = [];
  const api = {
    repo: config.repository,
    list: async (path) => {
      if (path.startsWith('/issues?state=closed') && !path.includes('claude')) return issues;
      if (path.endsWith('/comments')) rest.push(Number(path.split('/')[2]));
      return [];
    },
    restRemaining: 100,
    query: async ({ variables: { ids } }) => {
      batches.push(ids);
      return { data: { nodes: ids.map((id) => nodes.find((node) => node.id === id)) } };
    },
  };
  const scan = async () =>
    reconcileV3(api, config, key, hash('config'), () => {}, Date.now(), { automatic: true });
  await scan();
  assert.equal(batches.length, 2);
  assert.deepEqual(rest, []);
  nodes[0].comments.nodes[0].body = nodes[1].comments.nodes[0].body;
  nodes[1].state = 'OPEN';
  nodes[2].comments.nodes[0].author.__typename = 'User';
  nodes[3].comments.nodes[0].body += '<!-- ' + config.repository.split('/')[1] + '-ai-state:';
  nodes[4].comments.pageInfo.hasNextPage = true;
  nodes[5].comments.nodes[0].body = '**완료**';
  nodes[6].number = 8;
  nodes[7].repository.nameWithOwner = 'other/repo';
  nodes[8].id = 'wrong';
  await scan();
  assert.deepEqual(rest, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  rest.length = 0;
  api.query = async () => ({ errors: [{}] });
  await scan();
  assert.equal(rest.length, 10);
  for (const remaining of [0, undefined, 9]) {
    api.restRemaining = remaining;
    rest.length = 0;
    await assert.rejects(scan(), {
      code: remaining === undefined ? 'completion_unverified' : 'github_rate_limit',
    });
    assert.equal(rest.length, 0);
  }
  const list = api.list;
  const reset = Date.now() + 120000;
  for (const left of [0, 9, undefined]) {
    api.restRemaining = 100;
    api.restReset = reset;
    rest.length = 0;
    api.list = async (path) => {
      const result = await list(path);
      if (path.endsWith('/comments')) api.restRemaining = left;
      return result;
    };
    await assert.rejects(
      scan(),
      left === undefined
        ? { code: 'completion_unverified' }
        : { code: 'github_rate_limit', retryAt: reset },
    );
    assert.deepEqual(rest, [1]);
  }
  api.list = list;
  api.restRemaining = 11;
  rest.length = 0;
  await scan();
  assert.equal(rest.length, 10);
});
