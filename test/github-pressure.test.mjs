import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub, unconditional } from '../src/github/client.ts';
import { HttpCounts } from '../src/github/http-counts.ts';
import { RateLimitError } from '../src/github/rate-limit.ts';

const ok = (value = 1) => Response.json({ value }, { headers: { etag: 'W/"version"' } });
const limited = (headers = {}, status = 403, message = '') =>
  Response.json({ message }, { status, headers });
function mock(t, queue) {
  t.mock.method(console, 'error', () => {});
  const counts = new HttpCounts();
  const calls = [];
  const api = new GitHub(
    'a/b',
    'fixture',
    async (url, options) => {
      calls.push({
        url,
        method: options.method,
        tag: new Headers(options.headers).get('if-none-match'),
      });
      return queue.shift();
    },
    counts,
  );
  let ms = 0;
  const epoch = 1800000000000;
  api.clock = {
    now: () => ms,
    sleep: async (n) => {
      ms += n;
    },
  };
  api.wallNow = () => epoch + ms;
  api.deadline = epoch + 90000;
  return { api, calls, counts, epoch };
}
test('조건부 GET은 정확한 경로와 쿼리에만 적용하고 304를 별도 집계한다', async (t) => {
  const { api, calls, counts } = mock(t, [
    ok(),
    new Response(null, { status: 304 }),
    ok(2),
    ok(3),
    ok(4),
  ]);
  const path = '/issues/7/comments?page=1';
  (await api.call(path)).value = 666;
  assert.equal((await api.call(path)).value, 1);
  assert.equal((await api.call('/issues/7/comments?page=2')).value, 2);
  assert.equal((await unconditional(() => api.call(path))).value, 3);
  const other = new GitHub('a/b', 'fixture', api.fetcher);
  assert.equal((await other.call(path)).value, 4);
  assert.deepEqual(
    calls.map((x) => x.tag),
    [null, 'W/"version"', null, null, null],
  );
  const s = counts.summary();
  assert.equal(s.total, 4);
  assert.equal(s.notModified, 1);
  assert.equal(s.requests[0].notModified, 1);
  assert.doesNotMatch(JSON.stringify(s), /version|page=/);
});
test('쓰기와 오류 후에는 예전 응답을 재사용하지 않는다', async (t) => {
  const { api, calls } = mock(t, [
    ok(),
    ok(),
    ok(),
    new Response(null, { status: 404 }),
    new Response(null, { status: 304 }),
  ]);
  await api.call('/issues/7');
  await api.call('/issues/7', 'PATCH', {});
  await api.call('/issues/7');
  assert.equal(await api.call('/issues/7', 'GET', undefined, true), null);
  await assert.rejects(api.call('/issues/7'), { code: 'github_304' });
  assert.deepEqual(
    calls.map((x) => x.tag),
    [null, null, null, 'W/"version"', null],
  );
});
test('GitHub 한도 초기화까지 기다린 뒤 조회만 한 번 재시도하고 실제 대기를 집계한다', async (t) => {
  const { api, calls, counts } = mock(t, [
    limited({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000040' }),
    ok(),
  ]);
  assert.equal((await api.call('/issues/7')).value, 1);
  assert.equal(calls.length, 2);
  const summary = counts.summary();
  assert.equal(summary.retries, 1);
  assert.equal(summary.retryWaitMs, 40000);
  assert.equal(summary.requestMs, 0);
});
test('2차 한도, 한도 재발과 권한 거절, 쓰기 거절을 구분한다', async (t) => {
  const { api, counts } = mock(t, [
    limited({ 'retry-after': '2' }, 429),
    limited({}, 403, 'You have exceeded a secondary rate limit.'),
    limited(),
    limited({ 'retry-after': '4' }),
  ]);
  await assert.rejects(
    api.call('/issues/7'),
    (e) => e instanceof RateLimitError && e.kind === 'secondary',
  );
  assert.equal(counts.summary().retryWaitMs, 2000);
  await api.clock.sleep(60000);
  api.deadline = api.wallNow() + 90000;
  await assert.rejects(api.call('/issues/7'), { code: 'github_403' });
  await assert.rejects(api.call('/pulls/7/merge', 'PUT', {}), { code: 'github_rate_limit' });
  assert.equal(counts.summary().total, 4);
  assert.equal(counts.summary().retryWaitMs, 6000);
});
test('Job 잔여 시간이 부족하면 전송하지 않고 대조 가능한 시각을 남긴다', async (t) => {
  const { api, counts, epoch } = mock(t, [limited({ 'retry-after': '120' })]);
  await assert.rejects(api.call('/issues/7'), (e) => e.retryAt === epoch + 120000);
  assert.equal(counts.summary().retryWaitMs, 0);
});

test('머지 한도 거절은 미반영 검증 뒤 대기하고 초기화 전에 재전송하지 않는다', async (t) => {
  const { fixture } = await import('./v3-fixture.mjs');
  const { RateLimitError } = await import('../src/github/rate-limit.ts');
  const f = fixture(t);
  await f.run();
  const api = f.rt.pub,
    call = api.call;
  let calls = 0;
  api.call = async (path, ...args) => {
    if (path === '/pulls/8/merge') {
      calls++;
      throw new RateLimitError(Date.now() + 60000, 'primary');
    }
    return call(path, ...args);
  };
  assert.equal((await f.run('merge')).reason, 'github_rate_limit');
  const c = await f.read();
  assert.equal(c.execution.status, 'waiting_merge');
  assert.equal(c.execution.pending, undefined);
  assert.ok(c.execution.retryAt > Date.now());
  assert.equal((await f.run('merge')).reason, 'github_rate_limit');
  assert.equal(calls, 1);
});
test('PR 한도 거절 뒤 후보를 다시 검증하고 개발 모델을 재호출하지 않는다', async (t) => {
  const { fixture } = await import('./v3-fixture.mjs');
  const f = fixture(t),
    api = f.rt.pub,
    call = api.call;
  api.call = async (p, m, ...args) => {
    if (p === '/pulls' && m === 'POST') throw new RateLimitError(Date.now() - 1, 'secondary');
    return call(p, m, ...args);
  };
  assert.equal((await f.run()).reason, 'github_rate_limit');
  api.call = call;
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 2);
});
test('상태 댓글 한도 거절은 기존 본문 확인 뒤 한 번만 다시 시도한다', async (t) => {
  const { fixture } = await import('./v3-fixture.mjs');
  const f = fixture(t),
    repo = f.rt.repo,
    call = repo.call;
  repo.wallNow = Date.now;
  repo.deadline = Date.now() + 90000;
  let attempts = 0;
  repo.call = async (p, m, ...args) => {
    if (p === '/issues/7/comments' && m === 'POST' && ++attempts === 1)
      throw new RateLimitError(Date.now() - 1, 'secondary');
    return call(p, m, ...args);
  };
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(attempts, 2);
});
test('GitHub gzip 200과 304의 강도 표시는 달라도 불투명 태그는 같아야 한다', async (t) => {
  const { api } = mock(t, [
    ok(),
    new Response(null, { status: 304, headers: { etag: '"version"' } }),
    new Response(null, { status: 304, headers: { etag: '"different"' } }),
  ]);
  await api.call('/issues/7');
  assert.equal((await api.call('/issues/7')).value, 1);
  await assert.rejects(api.call('/issues/7'), { code: 'api_contract' });
});
test('GraphQL 200 한도는 초기화 뒤 1회 조회하고 마지막 포인트를 쓴 성공도 인정한다', async (t) => {
  const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000010' };
  const { api, counts } = mock(t, [
    Response.json({ errors: [{ type: 'RATE_LIMITED' }] }, { headers }),
    Response.json({ data: { rateLimit: { cost: 3 }, node: { lastEditedAt: null } } }, { headers }),
    ok(),
  ]);
  assert.equal(await api.lastEdit('id'), null);
  await api.call('/issues/7');
  const s = counts.summary();
  assert.equal(s.retryWaitMs, 10000);
  assert.equal(s.graphql.requests, 2);
  assert.equal(s.graphql.cost, 3);
  assert.equal(s.graphql.measured, 1);
  assert.equal(s.rest.requests, 1);
});
test('GraphQL 부분 응답과 2차 한도는 200이어도 대기하고 mutation은 반복하지 않는다', async (t) => {
  const { api, calls } = mock(t, [
    Response.json({
      errors: [{ message: 'You have exceeded a secondary rate limit.' }],
      data: { node: null },
    }),
    Response.json({ errors: [{ type: 'RATE_LIMITED' }] }),
  ]);
  await assert.rejects(api.lastEdit('a'), (e) => e.kind === 'secondary');
  await api.clock.sleep(60000);
  await assert.rejects(api.ready('a'), (e) => e.kind === 'primary');
  assert.equal(calls.length, 2);
});
test('REST 여력이 부족하면 종료 예약 전에 대기한다', async (t) => {
  const { fixture } = await import('./v3-fixture.mjs');
  const f = fixture(t);
  await f.run();
  await f.run('merge');
  f.rt.repo.restRemaining = 2;
  assert.equal((await f.run('followup')).reason, 'github_rate_limit');
  const c = await f.read();
  assert.equal(c.execution.status, 'waiting_merge');
  assert.ok(c.evidence.mergedSha);
  assert.equal(c.execution.pending, undefined);
  assert.ok(c.execution.retryAt > Date.now());
});
