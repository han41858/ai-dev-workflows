import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { HttpCounts } from '../src/github/http-counts.ts';
import { GitHub } from '../src/github/client.ts';

test('HTTP 전송 횟수는 페이지·재시도·GraphQL과 실패를 포함하고 원본 값은 제외한다', async (t) => {
  let sent = 0;
  const server = createServer((req, res) => {
    sent++;
    if (sent === 1) return req.socket.destroy();
    if (sent === 5) res.statusCode = 403;
    res.end(
      JSON.stringify(
        sent === 2
          ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))
          : sent === 4
            ? { data: { node: { lastEditedAt: null } } }
            : [],
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const counts = new HttpCounts();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const send = async (url, options) => {
    now += 10;
    return fetch('http://127.0.0.1:' + server.address().port + new URL(url).pathname, options);
  };
  const api = new GitHub('private/project', 'credential', send, counts);
  counts.stage = 'v3-reconcile';
  await api.list('/issues/777/events?key=secret');
  counts.stage = 'v3-issue';
  await api.lastEdit('hidden');
  await assert.rejects(
    new GitHub('private/project', 'pat', send, counts).call('/issues/777/comments', 'POST', {
      body: 'sensitive',
    }),
  );
  const result = counts.summary();
  assert.equal(sent, 5);
  assert.equal(result.total, sent);
  assert.deepEqual(result.requests, [
    {
      stage: 'v3-reconcile',
      method: 'GET',
      route: '/issues/:id/events',
      count: 3,
      retries: 1,
      requestMs: 30,
      retryWaitMs: 0,
    },
    {
      stage: 'v3-issue',
      method: 'POST',
      route: '/graphql',
      count: 1,
      retries: 0,
      requestMs: 10,
      retryWaitMs: 0,
    },
    {
      stage: 'v3-issue',
      method: 'POST',
      route: '/issues/:id/comments',
      count: 1,
      retries: 0,
      requestMs: 10,
      retryWaitMs: 0,
    },
  ]);
  counts.stage = 'private';
  counts.record('/branches/secret?token=pat', 'SECRET');
  counts.record('/unlisted/secret', 'GET');
  assert.doesNotMatch(
    JSON.stringify(counts.summary()),
    /777|private|project|secret|hidden|sensitive|pat|credential|unlisted/i,
  );
});

test('CLI가 설정 확인 중 중단돼도 전송 요약을 한 번 남긴다', () => {
  const result = spawnSync(process.execPath, ['src/cli.ts'], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    event: 'github_http',
    total: 0,
    initial: 0,
    retries: 0,
    requestMs: 0,
    retryWaitMs: 0,
    requests: [],
  });
});

// Each step is [headers ms, status or error code, body ms]. No real waiting.
function timed(t, steps) {
  t.mock.method(console, 'error', () => {});
  const f = { now: 0, waits: [], sent: 0, counts: new HttpCounts() };
  f.api = new GitHub(
    'a/b',
    'stub',
    async () => {
      const [ms, result, bodyMs = 0] = steps[f.sent++];
      f.now += ms;
      if (typeof result === 'string') throw Object.assign(new TypeError('stub'), { code: result });
      const reply = new Response(null, { status: result });
      reply.json = async () => {
        f.now += bodyMs;
        return { data: { node: { lastEditedAt: null } } };
      };
      return reply;
    },
    f.counts,
  );
  f.api.clock = {
    now: () => f.now,
    sleep: async (ms) => {
      f.waits.push(ms);
      // Timers may fire late. Count the actual wait, not the planned pause.
      f.now += ms + 3;
    },
  };
  f.counts.stage = 'v3-issue';
  f.total = () => {
    const { event, requests, rest, graphql, quotas, ...total } = f.counts.summary();
    assert.equal(event, 'github_http');
    assert.equal(rest.requests + graphql.requests, total.total);
    for (const key of ['requestMs', 'retryWaitMs', 'retries'])
      assert.equal(
        total[key],
        requests.reduce((sum, row) => sum + row[key], 0),
      );
    return total;
  };
  return f;
}
for (const [name, steps, code, expected, waits] of [
  [
    '즉시 성공',
    [[120, 200, 30]],
    undefined,
    { total: 1, initial: 1, retries: 0, requestMs: 150, retryWaitMs: 0 },
    [],
  ],
  [
    '재시도 후 성공',
    [
      [100, 503],
      [40, 200, 10],
    ],
    undefined,
    { total: 2, initial: 1, retries: 1, requestMs: 150, retryWaitMs: 503 },
    [500],
  ],
  [
    '재시도 소진',
    [
      [100, 502],
      [200, 503],
      [300, 504],
    ],
    'github_504',
    { total: 3, initial: 1, retries: 2, requestMs: 600, retryWaitMs: 1506 },
    [500, 1000],
  ],
])
  test('요청 시간과 재시도 대기를 겹치지 않게 나눈다 · ' + name, async (t) => {
    for (const send of [(api) => api.call('/issues/7'), (api) => api.lastEdit('node')]) {
      const f = timed(t, steps);
      if (code) await assert.rejects(send(f.api), { code });
      else await send(f.api);
      assert.deepEqual(f.total(), expected);
      assert.deepEqual(f.waits, waits);
      assert.equal(f.sent, steps.length);
      // Every elapsed millisecond belongs to exactly one bucket.
      assert.equal(expected.requestMs + expected.retryWaitMs, f.now);
    }
  });
test('연결 오류 재시도는 대기 없이 두 시도의 요청 시간만 남긴다', async (t) => {
  const f = timed(t, [
    [70, 'ECONNRESET'],
    [30, 'ENOTFOUND'],
  ]);
  await assert.rejects(f.api.call('/issues/7'), { code: 'github_unavailable' });
  assert.deepEqual(f.total(), {
    total: 2,
    initial: 1,
    retries: 1,
    requestMs: 100,
    retryWaitMs: 0,
  });
});
test('쓰기와 PR 준비 변경은 실패해도 한 번의 요청 시간으로 집계한다', async (t) => {
  for (const result of [503, 'ETIMEDOUT'])
    for (const send of [(api) => api.call('/pulls', 'POST', {}), (api) => api.ready('node')]) {
      const f = timed(t, [[80, result]]);
      await assert.rejects(send(f.api));
      assert.deepEqual(f.total(), {
        total: 1,
        initial: 1,
        retries: 0,
        requestMs: 80,
        retryWaitMs: 0,
      });
    }
});
test('대기 중 취소되면 실제로 지난 시간만 세고 추가 요청을 보내지 않는다', async (t) => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const f = timed(t, [[100, 503]]);
  f.api.clock.sleep = async (ms, signal) => {
    assert.equal(ms, 500);
    f.now += 120;
    controller.abort();
    signal.throwIfAborted();
  };
  await assert.rejects(f.api.call('/issues/7'), { code: 'github_503' });
  assert.deepEqual(f.total(), {
    total: 1,
    initial: 1,
    retries: 0,
    requestMs: 100,
    retryWaitMs: 120,
  });
});
test('본문 수신 실패도 요청 시간에 포함하고 단계별 합계를 유지한다', async (t) => {
  const f = timed(t, [
    [10, 200, 5],
    [20, 200, 0],
  ]);
  await f.api.call('/issues/7');
  f.counts.stage = 'v3-merge';
  const send = f.api.fetcher;
  f.api.fetcher = async (...args) => {
    const reply = await send(...args);
    reply.json = async () => {
      f.now += 40;
      throw Object.assign(new TypeError('stub'), { code: 'ECONNRESET' });
    };
    return reply;
  };
  await assert.rejects(f.api.call('/issues/7'), TypeError);
  assert.deepEqual(
    f.counts.summary().requests.map((r) => [r.stage, r.requestMs]),
    [
      ['v3-issue', 15],
      ['v3-merge', 60],
    ],
  );
  assert.equal(f.total().requestMs, 75);
});
