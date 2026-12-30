import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './graphql-world.mjs';
import { RateLimitError } from '../src/github/rate-limit.ts';
import { readIssues, readPulls, Seeds } from '../src/github/batch.ts';

const all = [301, 302, 303, 304, 401, 402];
const sorted = (w) => [...w.dispatched].sort();

test('선행 6건·완료 10건·CI가 함께 끝난 PR 4건을 한 번씩 요청하고 조회 상한을 지킨다', async (t) => {
  const w = await world(t);
  assert.deepEqual((await w.scan()).result, all);
  assert.deepEqual(sorted(w), all);
  t.diagnostic(JSON.stringify({ rest: w.rest.length, graphql: w.queries }));
  assert.ok(w.rest.length <= 75, 'REST ' + w.rest.length);
  assert.ok(w.queries <= 7, 'GraphQL ' + w.queries);
  assert.equal(w.reads('/pulls/').length, 0);
  assert.equal(w.reads('/collaborators/').length, 1);
  assert.equal(w.rest.filter((x) => x.startsWith('GET /branches/')).length, 1);
  // Receipts are still read directly before each request.
  assert.equal(w.reads('/comments').length, all.length);
  w.clear();
  await w.scan();
  assert.deepEqual(sorted(w), all);
});

test('묶음 응답의 오류·누락·불일치는 REST로 확인하고 완료나 라벨 없음으로 보지 않는다', async (t) => {
  for (const [name, change] of Object.entries({
    errors: (w) => (w.errors = true),
    null: (w) => (w.issueNode = () => null),
    repository: (w) => (w.issueNode = (n) => ({ ...n, repository: { nameWithOwner: 'o/r' } })),
    number: (w) => (w.issueNode = (n) => ({ ...n, number: n.number + 1 })),
    commentPage: (w) =>
      (w.issueNode = (n) => ({
        ...n,
        comments: { totalCount: 9, pageInfo: { hasNextPage: true }, nodes: n.comments.nodes },
      })),
    commentCount: (w) =>
      (w.issueNode = (n) => ({ ...n, comments: { ...n.comments, totalCount: 9, nodes: [] } })),
    pullType: (w) => (w.pullNode = (n) => ({ ...n, __typename: 'Issue' })),
    pullNull: (w) => (w.pullNode = () => null),
    pullNumber: (w) => (w.pullNode = (n) => ({ ...n, number: 1 })),
    pullHead: (w) => (w.pullNode = (n) => ({ ...n, headRepository: null })),
    pullMerge: (w) => (w.pullNode = (n) => ({ ...n, mergeCommit: null, merged: true })),
  })) {
    const w = await world(t);
    change(w);
    assert.deepEqual((await w.scan()).result, all, name);
    const source = name.startsWith('pull') ? '/pulls/' : '/comments';
    assert.ok(w.reads(source).length > all.length, name + ' ' + w.reads(source).length);
  }
});

test('라벨이 잘렸거나 목록과 달라진 이슈는 현재 상태를 다시 읽는다', async (t) => {
  for (const patch of [
    { labels: { totalCount: 40, pageInfo: { hasNextPage: true }, nodes: [] } },
    { updatedAt: '2020-01-01T00:00:00Z' },
    { labels: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ name: 'ai:stop' }] } },
  ]) {
    const w = await world(t);
    w.issueNode = (n) => ({ ...n, ...patch });
    await w.scan();
    for (const n of all)
      assert.equal(w.reads('/issues/' + n).filter((x) => x.endsWith(n)).length, 1);
  }
});

test('위조 작성자나 중복 상태 표식은 묶음에서도 신뢰하지 않는다', async (t) => {
  for (const author of [
    { __typename: 'User', login: 'github-actions' },
    { __typename: 'Bot', login: 'other' },
    null,
  ]) {
    const w = await world(t);
    w.issueNode = (n) => ({
      ...n,
      comments: { ...n.comments, nodes: n.comments.nodes.map((c) => ({ ...c, author })) },
    });
    await w.scan();
    // A missing author is unknown and is read again. A different one proves nothing was signed.
    assert.deepEqual(sorted(w), author ? [] : all);
  }
  const w = await world(t);
  const [first] = w.comments.get(302);
  w.comments.get(302).push({ ...first, id: first.id + 9000 });
  const { result, text } = await w.scan();
  assert.equal(result.code, 'dispatch_incomplete');
  assert.match(text, /#302 · duplicate_state/);
  assert.ok(!w.dispatched.includes(302));
});

test('댓글 ID는 32비트를 넘어도 보존하고 PR 번호는 중복 없이 묶는다', async (t) => {
  const w = await world(t);
  const seeds = new Seeds();
  const item = { ...w.issues.get(301) };
  await readIssues(w.client(), [item, item], seeds);
  assert.equal(seeds.lists.get('/issues/301/comments')[0].id, w.comments.get(301)[0].id);
  assert.ok(w.comments.get(301)[0].id > 2 ** 31);
  await readPulls(w.client(), [1301, 1302, 1301], seeds);
  await readPulls(w.client(), [1301, 1302], seeds);
  assert.equal(w.queries, 2);
  assert.equal(seeds.calls.get('/pulls/1302').head.sha, w.pulls.get(1302).head.sha);
});

test('묶음을 확인할 수 없고 REST 여력이 부족하면 대량 개별 조회로 전환하지 않는다', async (t) => {
  const w = await world(t);
  w.errors = true;
  w.remaining = 9;
  const { result } = await w.scan();
  assert.equal(result.code, 'github_rate_limit');
  assert.equal(result.retryAt, Math.floor(w.reset / 1000) * 1000);
  assert.equal(w.rest.length, 3);
  assert.equal(w.dispatched.length, 0);
});

const bulkReads = (w) => [...w.reads('/comments'), ...w.reads('/pulls/')].length;
test('REST 여력을 모르면 진행 이슈와 연결 PR을 대량 개별 조회로 전환하지 않는다', async (t) => {
  for (const [name, change] of Object.entries({
    issues: (w) => (w.errors = w.unknown = true),
    'issues, later': (w) => {
      w.errors = true;
      // Workflow history and the two lists for the single approval label.
      w.onRest = () => (w.unknown = w.rest.length >= 3);
    },
    pulls: (w) => {
      w.pullNode = () => null;
      w.unknown = true;
    },
  })) {
    const w = await world(t);
    change(w);
    assert.equal((await w.scan()).result.code, 'completion_unverified', name);
    assert.equal(bulkReads(w), 0, name);
    assert.equal(w.dispatched.length, 0, name);
    assert.ok(w.rest.length <= 3, name + ' ' + w.rest.length);
  }
  // Nothing falls back here, so missing headers alone stop nothing.
  const w = await world(t);
  w.unknown = true;
  assert.deepEqual((await w.scan()).result, all);
});
test('개별 조회 도중 REST 여력이 줄거나 사라지면 다음 조회 전에 멈춘다', async (t) => {
  for (const [part, change] of [
    ['/comments', (w) => (w.errors = true)],
    ['/pulls/', (w) => (w.pullNode = () => null)],
  ])
    for (const [left, code] of [
      [3, 'github_rate_limit'],
      [undefined, 'completion_unverified'],
    ]) {
      const w = await world(t);
      change(w);
      w.onRest = (path) => {
        if (!path.includes(part)) return;
        if (left === undefined) w.unknown = true;
        else w.remaining = left;
      };
      const { result } = await w.scan();
      assert.equal(result.code, code, part + ' ' + left);
      assert.ok(w.reads(part).length <= 2, part + ' ' + w.reads(part).length);
      assert.ok(w.dispatched.length <= 1);
    }
});
test('시작 여력이 부족하면 거절될 요청을 보내지 않는다', async (t) => {
  const w = await world(t);
  w.errors = true;
  w.remaining = 11;
  assert.equal((await w.scan()).result.code, 'github_rate_limit');
  assert.ok(w.remaining > 0);
  assert.equal(bulkReads(w), 0);
});
test('실행의 선행 조회도 여력을 모르면 사람 확인 없이 대기한다', async (t) => {
  const w = await world(t);
  w.errors = w.unknown = true;
  await assert.rejects(w.observe(401, null), (error) => {
    assert.ok(error instanceof RateLimitError);
    assert.equal(error.code, 'completion_unverified');
    return error.retryAt > Date.now();
  });
  assert.equal(bulkReads(w), 0);
});

test('조회 도중 한도가 소진되면 멈추고 초기화 뒤 동시 신호에도 한 번씩만 요청한다', async (t) => {
  const w = await world(t);
  w.onRest = (path) => {
    if (path.endsWith('/issues/303/events')) w.remaining = 0;
  };
  const before = await w.scan();
  assert.equal(before.result.code, 'github_rate_limit');
  assert.deepEqual(w.dispatched, [301, 302]);
  const { length } = w.rest;
  assert.ok(w.rest.at(-1).endsWith('/issues/303/events'), w.rest.at(-1));
  assert.ok(length < 60);
  w.onRest = undefined;
  w.clear();
  // The workflow serializes scans, so signals after the reset arrive one after another.
  await w.scan();
  await w.scan();
  assert.deepEqual(sorted(w), all);
});

test('이슈 갱신 시각이 그대로여도 중단·HEAD·권한·CI·선행 변경을 반영한다', async (t) => {
  for (const [name, change, blocked] of [
    ['중단', (w) => w.issues.get(302).labels.push({ name: 'ai:stop' }), [302]],
    ['HEAD 변경', (w) => (w.pulls.get(1302).head.sha = 'c'.repeat(40)), [302]],
    ['권한 철회', (w) => (w.writer = 'read'), all],
    ['CI 재실행', (w) => (w.runs.find((r) => r.id === 7302).status = 'queued'), [302]],
    [
      '선행 재열기',
      (w) => Object.assign(w.issues.get(104), { state: 'open', state_reason: 'reopened' }),
      [301, 401, 402],
    ],
    ['선행 중단', (w) => w.issues.get(101).labels.push({ name: 'ai:stop' }), [301, 401, 402]],
    [
      '선행 머지 무효',
      (w) => Object.assign(w.pulls.get(1105), { merged: false, merge_commit_sha: null }),
      [301, 401, 402],
    ],
  ]) {
    const w = await world(t);
    change(w);
    await w.scan();
    assert.deepEqual(
      sorted(w),
      all.filter((n) => !blocked.includes(n)),
      name,
    );
  }
});

test('실행의 관측마다 선행 묶음을 새로 읽고 이전 판정을 넘기지 않는다', async (t) => {
  const w = await world(t);
  const api = w.client();
  const grant = async () =>
    (await w.observe(401, null, Object.assign(api, {}))).input.issues.length;
  assert.equal(await grant(), 6);
  const { queries } = w;
  w.issues.get(106).labels.push({ name: 'ai:stop' });
  assert.equal(await grant(), 5);
  assert.ok(w.queries - queries >= 2);
});

test('상위 진행표는 대조의 근거를 쓰고 종료 직전에는 하위 완료를 새로 확인한다', async (t) => {
  for (const changed of [false, true]) {
    const w = await world(t);
    w.parent(500, [201, 202]);
    w.onRest = (path) => {
      if (changed && path === '/issues/500/comments' && w.rest.at(-1).startsWith('POST'))
        w.pulls.get(1201).merged = false;
    };
    await w.scan();
    assert.match(w.comments.get(500)[0].body, /2\/2/);
    assert.equal(w.issues.get(500).state, changed ? 'open' : 'closed');
  }
});

test('Issue 타입이 다르거나 식별자가 충돌하면 같은 대조에서도 사실을 채우지 않는다', async (t) => {
  const w = await world(t);
  const item = w.issues.get(301);
  w.issueNode = (n) => ({ ...n, __typename: 'PullRequest' });
  assert.equal((await readIssues(w.client(), [item])).size, 0);
  w.issueNode = undefined;
  for (const conflict of [
    { ...item, number: 302 },
    { ...item, node_id: 'I302' },
  ]) {
    const seeds = new Seeds();
    assert.equal((await readIssues(w.client(), [item, conflict], seeds)).size, 0);
    assert.equal(seeds.calls.size, 0);
  }
});
test('라벨 페이지만 누락돼도 개별 이슈 재조회 예산부터 검사한다', async (t) => {
  const w = await world(t);
  w.unknown = true;
  w.issueNode = (n) => ({ ...n, labels: { ...n.labels, pageInfo: { hasNextPage: true } } });
  assert.equal((await w.scan()).result.code, 'completion_unverified');
  assert.equal(w.rest.filter((p) => /^GET \/issues\/\d+$/.test(p)).length, 0);
  assert.equal(w.dispatched.length, 0);
});

test('GraphQL 마지막 성공은 사용하고 초기화 전 다음 묶음은 전송하지 않는다', async (t) => {
  const w = await world(t);
  w.graphRemaining = 0;
  w.reset = Date.now() + 30 * 60000;
  const api = w.client(),
    rows = [...w.issues.values()];
  api.deadline = Date.now() + 14 * 60000;
  const seeds = new Seeds();
  await assert.rejects(readIssues(api, rows, seeds), { code: 'github_rate_limit' });
  assert.equal(w.queries, 1);
  assert.equal(seeds.calls.get('/issues/' + rows[0].number).number, rows[0].number);
  api.wallNow = () => w.reset + 10;
  assert.equal((await readIssues(api, rows.slice(0, 1))).size, 1);
  assert.equal(w.queries, 2);
});

test('GraphQL 초기화가 마감 안이면 마지막 성공을 보존하고 대기 후 다음 묶음을 조회한다', async (t) => {
  const w = await world(t);
  let now = Date.UTC(2026, 11, 28, 10);
  w.reset = now + 5 * 60000;
  w.graphRemaining = 0;
  const api = w.client();
  api.wallNow = () => now;
  api.deadline = now + 14 * 60000;
  const pauses = [];
  api.clock.sleep = async (ms) => {
    pauses.push([w.queries, ms]);
    now += ms;
    w.graphRemaining = 100;
  };
  const rows = [...w.issues.values()];
  assert.equal((await readIssues(api, rows)).size, rows.length);
  assert.deepEqual(pauses, [[1, 300000]]);
  assert.equal(api.waits, 1);
  assert.equal(w.queries, 3);
});
