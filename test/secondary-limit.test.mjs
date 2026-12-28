import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github/client.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { rateLimit, RateLimitError } from '../src/github/rate-limit.ts';

const now = 1800000000000;
const message = 'You have exceeded a secondary rate limit.';
const reply = (body, status, headers = {}) =>
  Response.json(body, {
    status,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000300', ...headers },
  });
test('기본 한도와 겹쳐도 2차 한도 신호를 우선하고 더 늦은 시각까지 기다린다', async () => {
  const errors = [{ message }];
  for (const [name, response, list, kind, wait] of [
    ['REST 403', reply({ message }, 403, { 'retry-after': '900' }), undefined, 'secondary', 900],
    ['REST 429', reply({ message }, 429, { 'retry-after': '900' }), undefined, 'secondary', 900],
    ['GraphQL 200', reply({}, 200, { 'retry-after': '900' }), errors, 'secondary', 900],
    ['reset이 늦음', reply({ message }, 429, { 'retry-after': '60' }), undefined, 'secondary', 300],
    ['GraphQL reset이 늦음', reply({}, 200, { 'retry-after': '60' }), errors, 'secondary', 300],
    ['Retry-After 없음', reply({ message }, 403), undefined, 'secondary', 300],
    [
      'Retry-After만 있음',
      reply({ message: '' }, 429, { 'retry-after': '900' }),
      undefined,
      'secondary',
      900,
    ],
    ['기본 한도', reply({ message: 'API rate limit exceeded' }, 403), undefined, 'primary', 300],
    ['본문을 읽을 수 없음', new Response('x', reply({}, 403)), undefined, 'primary', 300],
  ]) {
    const error = await rateLimit(response, now, list);
    assert.equal(error.kind, kind, name);
    assert.equal(error.retryAt, now + wait * 1000, name);
  }
});

function client(first, token = 'fixture') {
  const sent = [];
  const api = new GitHub('a/b', token, async (url, options) => {
    sent.push(options.method + ' ' + new URL(url).pathname);
    return sent.length === 1 ? first() : Response.json({ id: 1, data: {} });
  });
  let clock = now;
  api.wallNow = () => clock;
  api.deadline = now + 30000;
  return { api, sent, pass: (ms) => (clock += ms) };
}
const both = () => reply({ message }, 429, { 'retry-after': '900' });
test('2차 한도로 거절되면 대기 시각까지 REST와 GraphQL을 모두 보내지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const query = { query: 'query($id:ID!){node(id:$id){id}}', variables: { id: 'I' } };
  for (const first of [
    (api) => api.call('/issues/7'),
    (api) => api.call('/issues/7', 'PATCH', {}),
    (api) => api.query(query),
  ]) {
    const { api, sent, pass } = client(both);
    await assert.rejects(first(api), { kind: 'secondary', retryAt: now + 900000 });
    for (const next of [
      () => api.call('/issues/7'),
      () => api.list('/issues/7/comments'),
      () => api.call('/issues/7', 'PATCH', {}),
      () => api.query(query),
      () => api.commentBody('IC_1', 1, 7),
      () => api.ready('PR_1'),
    ])
      await assert.rejects(next(), {
        kind: 'secondary',
        retryAt: now + 900000,
        refused: false,
      });
    assert.equal(sent.length, 1);
    pass(900001);
    await api.call('/issues/7');
    assert.equal(sent.length, 2);
  }
});
test('기본 한도 거절은 별도 한도인 GraphQL을 막지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { api, sent } = client(() => reply({ message: 'API rate limit exceeded' }, 403));
  await assert.rejects(api.call('/issues/7'), { kind: 'primary' });
  await api.query({ query: 'query($id:ID!){node(id:$id){id}}', variables: {} });
  assert.equal(sent.length, 2);
});
test('다른 토큰의 2차 한도는 GraphQL 우회만 막고 같은 토큰이면 모두 막는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const token of ['publisher', 'fixture']) {
    const pub = client(both, token);
    const { api, sent } = client(() => Response.json({ id: 1 }));
    api.shareLimits(pub.api);
    const error = await pub.api.call('/pulls/8/merge', 'PUT', {}).catch((e) => e);
    assert.ok(error instanceof RateLimitError);
    await assert.rejects(api.commentBody('IC_1', 1, 7), { kind: 'secondary' });
    assert.equal(sent.length, 0);
    if (token === 'publisher') await api.call('/issues/7');
    else await assert.rejects(api.call('/issues/7'), { kind: 'secondary' });
    assert.equal(sent.length, token === 'publisher' ? 1 : 0);
  }
});
test('두 한도가 겹친 저장 거절 뒤에는 확인 조회도 GraphQL 저장도 하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const sent = [];
  const api = new GitHub('a/b', 'fixture', async (_url, options) => {
    sent.push(options.method);
    return options.method === 'GET'
      ? Response.json({ id: 1, body: 'old', user: { login: 'github-actions[bot]' } })
      : both();
  });
  api.wallNow = () => now;
  api.deadline = now + 30000;
  const journal = new CheckpointJournal(api, 7, 's'.repeat(48));
  Object.assign(journal, { id: 1, node: 'IC_1', last: 'old' });
  await assert.rejects(
    journal.publish(() => 'new'),
    { kind: 'secondary', retryAt: now + 900000 },
  );
  assert.deepEqual(sent, ['GET', 'PATCH']);
  assert.equal(journal.last, 'old');
});
