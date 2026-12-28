import { HttpCounts } from '../src/github/http-counts.ts';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportError, reportHalt } from '../src/diagnostic.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { Readable } from 'node:stream';
import { GitHub } from '../src/github/client.ts';
import { run } from './v2-pipeline.ts';
import { decode } from './v2-journal.ts';
import { project } from './fixtures.mjs';

function broken(code = 'EPIPE') {
  return new TypeError('private-url', {
    cause: Object.assign(new Error('private-token'), { code }),
  });
}
for (const code of [
  'EPIPE',
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]) {
  test(code + ' · 조회만 새 연결로 한 번 복구한다', async (t) => {
    const logs = t.mock.method(console, 'error', () => {});
    let signal;
    const initial = t.mock.method(globalThis, 'fetch', async (url, opts) => {
      signal = opts.signal;
      throw broken(code);
    });
    const fresh = t.mock.method(https, 'get', (url, opts, reply) => {
      assert.equal(opts.agent, false);
      assert.equal(opts.signal, signal);
      assert.equal(opts.headers.authorization, 'Bearer private-token');
      assert.equal(url, 'https://api.github.com/repos/a/b/issues/7?private-url');
      reply(
        Object.assign(Readable.from([Buffer.from('{"id":7}')], { objectMode: false }), {
          statusCode: 200,
          headers: {},
        }),
      );
      return { on() {} };
    });
    t.mock.method(performance, 'now', () => 0);
    const counts = new HttpCounts();
    counts.stage = 'v3-merge';
    const api = new GitHub('a/b', 'private-token', fetch, counts);
    assert.deepEqual(await api.call('/issues/7?private-url'), { id: 7 });
    assert.equal(initial.mock.callCount(), 1);
    assert.equal(fresh.mock.callCount(), 1);
    assert.deepEqual(counts.summary().requests, [
      {
        stage: 'v3-merge',
        method: 'GET',
        route: '/issues/:id',
        count: 2,
        retries: 1,
        requestMs: 0,
        retryWaitMs: 0,
      },
    ]);
    const messages = JSON.stringify(logs.mock.calls.map((x) => x.arguments));
    assert.match(messages, /issue/);
    assert.match(messages, new RegExp(code));
    assert.doesNotMatch(messages, /private|issues\/7/);
  });
}
test('쓰기, DNS 오류, HTTP 오류와 본문 오류는 재시도하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'GET']) {
    const fetcher = t.mock.fn(async () => {
      throw broken(method === 'GET' ? 'ENOTFOUND' : 'ETIMEDOUT');
    });
    await assert.rejects(new GitHub('a/b', 'stub', fetcher).call('/issues', method), TypeError);
    assert.equal(fetcher.mock.callCount(), 1);
  }
  for (const result of [
    new Response(null, { status: 429 }),
    {
      ok: true,
      json: async () => {
        throw broken();
      },
    },
  ]) {
    const fetcher = t.mock.fn(async () => result);
    await assert.rejects(new GitHub('a/b', 'stub', fetcher).call('/issues'), (e) =>
      result.status === 429 ? e.code === 'github_rate_limit' : e instanceof TypeError,
    );
    assert.equal(fetcher.mock.callCount(), 1);
  }
});
test('검사 직후 조회 두 번 실패 시 개발을 반복하지 않고 failed를 기록한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { rt, hooks, local } = project(t, 'automatic');
  let checked = false;
  hooks.runner = () => {
    checked = true;
    return { ok: true, ms: 1 };
  };
  const fetcher = t.mock.fn(async () => {
    throw broken();
  });
  const offline = new GitHub('a/b', 'stub', fetcher);
  const call = rt.repo.call;
  rt.repo.call = (path, method, ...rest) =>
    checked && path === '/issues/7' && (!method || method === 'GET')
      ? offline.call(path)
      : call(path, method, ...rest);
  await assert.rejects(run(rt, 'develop', hooks), { code: 'github_unavailable' });
  assert.equal(fetcher.mock.callCount(), 2);
  const state = decode(local.comment.body, rt.config.repository, 7, rt.key);
  assert.equal(state.status, 'failed');
  assert.equal(state.reasonCode, 'github_unavailable');
  assert.equal(local.modelCalls, 1);
  assert.equal(local.prCount, 0);
});

test('중단 기록은 사유 코드와 한도 수치만 남기고 숫자가 아닌 값은 버린다', (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  reportHalt({
    stage: 'develop',
    phase: 'development',
    issue: 7,
    status: 'needs_human',
    code: 'input_limit',
    limit: 350000,
    size: 'private-token',
  });
  assert.deepEqual(JSON.parse(logs.mock.calls[0].arguments[0]), {
    event: 'automation_halt',
    stage: 'develop',
    phase: 'development',
    issue: 7,
    status: 'needs_human',
    code: 'input_limit',
    limit: 350000,
  });
});
test('진단은 허용한 코드와 엔진 위치만 남긴다', (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  const error = broken('private-token');
  error.stack =
    'TypeError: private-token\n    at private-function (/private-path/src/development.ts:123:9)';
  reportError(error, 'develop', 'validation');
  assert.deepEqual(JSON.parse(logs.mock.calls[0].arguments[0]), {
    event: 'execution_error',
    stage: 'develop',
    phase: 'validation',
    location: 'development.ts:123:9',
    type: 'TypeError',
  });
  for (const [stack, expected] of [
    ['    at run (/repo/src/model/models.mjs:518:19)', 'model/models.mjs:518:19'],
    ['    at execute (/repo/src/v3/execute.ts:201:11)', 'v3/execute.ts:201:11'],
    ['    at scope (/repo/src/dependencies.ts:44:5)', 'dependencies.ts:44:5'],
    ['    at external (/outside/secret.ts:10:1)', undefined],
  ]) {
    logs.mock.resetCalls();
    const item = broken('private-token');
    item.stack = 'Error: private-token\n' + stack;
    reportError(item, 'v3-issue', 'development');
    const row = JSON.parse(logs.mock.calls[0].arguments[0]);
    assert.equal(row.location, expected);
    assert.ok(!JSON.stringify(row).includes('private-token'));
    assert.ok(!JSON.stringify(row).includes('/outside/'));
  }
});
test('재시도 응답에도 선택적 404와 API 한도 정책을 유지한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const status of [404, 403]) {
    const fetcher = t.mock.fn(
      async () => new Response(null, { status, headers: { 'x-ratelimit-remaining': '0' } }),
    );
    fetcher.mock.mockImplementationOnce(async () => {
      throw broken();
    });
    const result = new GitHub('a/b', 'stub', fetcher).call('/issues/7', 'GET', undefined, true);
    if (status === 404) assert.equal(await result, null);
    else await assert.rejects(result, { code: 'github_rate_limit' });
    assert.equal(fetcher.mock.callCount(), 2);
  }
});
test('격리 검사 직후 조회 복구 시 개발과 게시를 반복하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { rt, hooks, local } = project(t, 'automatic');
  let checked = false;
  hooks.runner = () => {
    checked = true;
    return { ok: true, ms: 1 };
  };
  const call = rt.repo.call;
  const fetcher = t.mock.fn(async () => Response.json(await call('/issues/7')));
  fetcher.mock.mockImplementationOnce(async () => {
    throw broken();
  });
  const api = new GitHub('a/b', 'stub', fetcher);
  rt.repo.call = (path, method, ...rest) =>
    checked && path === '/issues/7' && (!method || method === 'GET') && !fetcher.mock.callCount()
      ? api.call(path)
      : call(path, method, ...rest);
  assert.equal((await run(rt, 'develop', hooks)).status, 'waiting_merge');
  assert.equal(fetcher.mock.callCount(), 2);
  assert.equal(local.modelCalls, 2);
  assert.equal(local.prCount, 1);
});

test('재시도 중 다른 네트워크 오류도 같은 사유로 중단하고 추가 요청하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const code of [
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'EACCES',
    'ABORT_ERR',
  ]) {
    const fetcher = t.mock.fn(async () => {
      throw broken(code);
    });
    fetcher.mock.mockImplementationOnce(async () => {
      throw broken('ECONNRESET');
    });
    const result = new GitHub('a/b', 'stub', fetcher).call('/issues/7');
    await assert.rejects(
      result,
      ['EACCES', 'ABORT_ERR'].includes(code) ? TypeError : { code: 'github_unavailable' },
    );
    assert.equal(fetcher.mock.callCount(), 2);
  }
});

test('새 HTTPS 연결에서 분할된 JSON 본문을 읽고 리다이렉트를 거부한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'github-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'pipe' },
  );
  const cert = readFileSync(join(dir, 'cert.pem'));
  let requests = 0;
  const server = https.createServer(
    { cert, key: readFileSync(join(dir, 'key.pem')) },
    (req, res) => {
      requests++;
      if (req.headers['user-agent'] !== 'ai-dev-workflows' || req.url.endsWith('/9')) {
        res.writeHead(403);
        res.end('private-response');
        return;
      }
      if (req.url.endsWith('/8')) {
        res.writeHead(302, { location: '/repos/a/b/issues/7' });
        res.end();
        return;
      }
      res.write('{"title":');
      res.end('"조회"}');
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const logs = t.mock.method(console, 'error', () => {});
  const initial = t.mock.method(globalThis, 'fetch', async () => {
    throw broken();
  });
  // Change only the destination and trust anchor. Keep the real HTTPS transport.
  const get = https.get;
  t.mock.method(https, 'get', (url, opts, reply) =>
    get(
      'https://127.0.0.1:' + server.address().port + new URL(url).pathname,
      { ...opts, ca: cert },
      reply,
    ),
  );
  const api = new GitHub('a/b', 'stub');
  assert.deepEqual(await api.call('/issues/7'), { title: '조회' });
  await assert.rejects(api.call('/issues/8'), /GitHub redirect/);
  await assert.rejects(api.call('/issues/9'), { code: 'github_403' });
  assert.equal(requests, 3);
  assert.equal(initial.mock.calls[0].arguments[1].headers['user-agent'], 'ai-dev-workflows');
  const events = logs.mock.calls.map((c) => JSON.parse(c.arguments[0]));
  assert.equal(events.find((e) => e.result === 'response').httpStatus, 200);
  assert.deepEqual(
    events.filter((e) => e.result === 'http_error').map((e) => e.httpStatus),
    [302, 403],
  );
  assert.doesNotMatch(JSON.stringify(events), /private-response|stub|issues\//);
});

test('30초 예산이 끝나면 타이머 콜백이 늦어도 ETIMEDOUT을 재시도하지 않는다', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const fetcher = t.mock.fn(async () => {
    now = 30000;
    throw broken('ETIMEDOUT');
  });
  await assert.rejects(new GitHub('a/b', 'stub', fetcher).call('/issues/7'), TypeError);
  assert.equal(fetcher.mock.callCount(), 1);
  assert.equal(JSON.parse(logs.mock.calls[0].arguments[0]).elapsedMs, 30000);
});
test('이미 취소된 GET은 ETIMEDOUT이 발생해도 재시도하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const fetcher = t.mock.fn(async () => {
    controller.abort();
    throw broken('ETIMEDOUT');
  });
  await assert.rejects(new GitHub('a/b', 'stub', fetcher).call('/issues/7'), TypeError);
  assert.equal(fetcher.mock.callCount(), 1);
});

test('v3 조회 장애는 같은 30초 안에서 두 번까지 대기하고 최종 응답과 실제 전송을 기록한다', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  for (const statuses of [[503, 200], [502, 503, 504], [401], [403], [500]]) {
    const counts = new HttpCounts();
    counts.stage = 'v3-merge';
    const signals = [];
    const api = new GitHub(
      'a/b',
      'secret',
      async (_, o) => {
        signals.push(o.signal);
        return Response.json({ id: 7 }, { status: statuses[signals.length - 1] ?? 200 });
      },
      counts,
    );
    const last = statuses.at(-1);
    if (last === 200) assert.deepEqual(await api.call('/issues/7'), { id: 7 });
    else await assert.rejects(api.call('/issues/7'), { code: 'github_' + last });
    assert.equal(signals.length, statuses.length);
    assert.equal(new Set(signals).size, 1);
    assert.equal(counts.summary().requests[0].retries, statuses.length - 1);
    if (last === 504)
      assert.partialDeepStrictEqual(JSON.parse(logs.mock.calls.at(-1).arguments[0]), {
        stage: 'v3-merge',
        httpStatus: 504,
        retries: 2,
        result: 'http_error',
      });
  }
});
test('쓰기와 남은 시간보다 긴 대기에는 503을 재시도하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'GET']) {
    const fn = t.mock.fn(async () => {
      if (method === 'GET') now += 29999;
      return new Response(null, { status: 503 });
    });
    await assert.rejects(new GitHub('a/b', 'stub', fn).call('/issues', method), {
      code: 'github_503',
    });
    assert.equal(fn.mock.callCount(), 1);
  }
});

test('두 GraphQL 조회는 HTML 장애 응답을 복구하고 ready 변경은 반복하지 않는다', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  for (const op of ['lastEdit', 'closingPulls', 'ready']) {
    const calls = [];
    const api = new GitHub('a/b', 'secret', async (url, o) => {
      calls.push([url, o.method, o.body, o.signal]);
      if (calls.length === 1) return new Response('<html>', { status: 503 });
      return Response.json({
        data: {
          node: {
            lastEditedAt: null,
            closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      });
    });
    if (op === 'ready') {
      await assert.rejects(api.ready('node'));
      assert.equal(calls.length, 1);
      continue;
    }
    assert.deepEqual(await api[op]('node'), op === 'lastEdit' ? null : new Set());
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(calls[0][0], 'https://api.github.com/graphql');
    assert.equal(calls[0][1], 'POST');
    assert.equal(calls[0][3], calls[1][3]);
    assert.partialDeepStrictEqual(JSON.parse(logs.mock.calls.at(-2).arguments[0]), {
      operation: 'graphql',
      httpStatus: 503,
      result: 'retry',
    });
  }
});
