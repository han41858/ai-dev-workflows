import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { GitHub, botComments } from '../src/github/client.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { errorCode, failureKind } from '../src/diagnostic.ts';
import { summarize } from '../src/reconcile.ts';
import { hash, proof } from '../src/policy.ts';
import { state, key, config, ready } from './reconciliation-fixtures.mjs';
import { fixture } from './v3-fixture.mjs';

const broken = (code) =>
  new TypeError('private-url', {
    cause: Object.assign(new AggregateError([], 'private-token'), { code }),
  });
const rows = (logs) => logs.mock.calls.map((c) => JSON.parse(c.arguments[0]));
const limited = (promise) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('응답 대기가 끝나지 않음')), 2000);
    }),
  ]).finally(() => clearTimeout(timer));
};

// Raw replies through the real transports. Only the destination is replaced.
async function raw(t, fresh) {
  const server = createServer((req) => {
    const status = Number(req.url.match(/issues\/(\d+)/)[1]);
    req.socket.end(
      'HTTP/1.1 ' +
        status +
        ' Fixture\r\n' +
        (status === 101 ? 'upgrade: fixture\r\nconnection: upgrade\r\n' : 'connection: close\r\n') +
        (status >= 300 && status < 400 ? 'location: /private-location\r\n' : '') +
        'content-length: 0\r\n\r\n',
    );
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  if (!fresh) return new GitHub('a/b', 'stub', (url, o) => fetch(base + new URL(url).pathname, o));
  t.mock.method(globalThis, 'fetch', async () => {
    throw broken('ECONNRESET');
  });
  const get = http.get;
  t.mock.method(https, 'get', (url, { agent, ...o }, reply) =>
    get(base + new URL(url).pathname, o, reply),
  );
  return new GitHub('a/b', 'stub');
}
for (const fresh of [false, true])
  test(
    '304·리다이렉트·비표준 상태를 구분한다 · ' + (fresh ? '새 연결' : '최초 연결'),
    async (t) => {
      const logs = t.mock.method(console, 'error', () => {});
      const api = await raw(t, fresh);
      for (const status of [302, 304, 307, 600, 999]) {
        await assert.rejects(limited(api.call('/issues/' + status)), {
          code: 'github_' + status,
          message:
            status === 302 || status === 307
              ? 'GitHub redirect · GET HTTP ' + status
              : 'GitHub GET HTTP ' + status,
        });
        assert.equal(rows(logs).at(-1).httpStatus, status);
      }
      assert.doesNotMatch(JSON.stringify(rows(logs)), /private|issues\//);
    },
  );
test('새 연결이 응답 없이 전환·종료돼도 대기를 끝내고 원인을 남긴다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const api = await raw(t, true);
  await assert.rejects(limited(api.call('/issues/101')), { code: 'github_101' });
});

for (const code of ['ENETUNREACH', 'EHOSTUNREACH'])
  test(code + ' · 조회는 재시도 가능, 쓰기는 결과 확인 대상으로 구분한다', async (t) => {
    const logs = t.mock.method(console, 'error', () => {});
    assert.equal(errorCode(broken(code)), code);
    assert.equal(failureKind(broken(code), 'execution_error', 'development'), 'environment');
    let calls = 0;
    const once = new GitHub('a/b', 'stub', async () => {
      if (!calls++) throw broken(code);
      return Response.json({ id: 7 });
    });
    assert.deepEqual(await once.call('/issues/7'), { id: 7 });
    assert.equal(calls, 2);

    calls = 0;
    const down = new GitHub('a/b', 'stub', async () => {
      calls++;
      throw broken(code);
    });
    await assert.rejects(down.call('/issues/7'), { code: 'github_unavailable' });
    assert.equal(calls, 2);
    assert.partialDeepStrictEqual(rows(logs).at(-1), {
      result: 'failed',
      retries: 1,
      code,
      recovery: 'retry',
    });
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'ready']) {
      calls = 0;
      await assert.rejects(
        method === 'ready' ? down.ready('node') : down.call('/issues/7', method, {}),
        TypeError,
      );
      assert.equal(calls, 1);
      assert.partialDeepStrictEqual(rows(logs).at(-1), {
        result: 'failed',
        retries: 0,
        code,
        recovery: 'verify',
      });
    }
    assert.doesNotMatch(JSON.stringify(rows(logs)), /private|stub/);
  });

test('성공 상태의 잘못된 본문은 사유 코드로 중단하고 다시 보내지 않는다', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  for (const method of ['GET', 'PATCH', 'ready'])
    for (const body of ['', '{"private-body":', 'null', '"text"', '7', undefined]) {
      let calls = 0;
      const api = new GitHub('a/b', 'stub', async () => {
        calls++;
        return new Response(body, { status: 200 });
      });
      const result =
        method === 'ready'
          ? api.ready('node')
          : api.call('/issues/7', method, method === 'GET' ? undefined : {}, method === 'GET');
      await assert.rejects(result, { code: 'api_contract' });
      assert.equal(calls, 1);
      assert.partialDeepStrictEqual(rows(logs).at(-1), {
        result: 'invalid_response',
        httpStatus: 200,
        recovery: method === 'GET' ? 'retry' : 'verify',
      });
    }
  assert.doesNotMatch(JSON.stringify(rows(logs)), /private|stub/);
  const empty = new GitHub('a/b', 'stub', async () => new Response(null, { status: 204 }));
  assert.equal(await empty.call('/actions/workflows/a.yml/dispatches', 'POST', {}), null);
  // Absence needs a 404. An empty success is not evidence that the target is missing.
  await assert.rejects(empty.call('/issues/7/parent', 'GET', undefined, true), {
    code: 'api_contract',
  });
});
test('쓰기 HTTP 오류는 거부와 결과 미확정을 구분한다', async (t) => {
  const logs = t.mock.method(console, 'error', () => {});
  for (const [status, recovery] of [
    [403, undefined],
    [422, undefined],
    [408, 'verify'],
    [500, 'verify'],
    [503, 'verify'],
  ]) {
    const api = new GitHub('a/b', 'stub', async () => new Response('<html>', { status }));
    for (const run of [() => api.call('/pulls', 'POST', {}), () => api.ready('node')]) {
      await assert.rejects(run(), { code: 'github_' + status });
      assert.equal(rows(logs).at(-1).recovery, recovery);
    }
  }
});

test('필수 필드가 빠진 조회는 부재·권한 없음·중단으로 확정하지 않는다', async () => {
  const api = new GitHub('a/b', 'stub', async () => Response.json({}));
  await assert.rejects(api.head('ai/issue-7'), { code: 'api_contract' });
  await assert.rejects(api.writer('someone'), { code: 'api_contract' });
  await assert.rejects(
    new GitHub('a/b', 'stub', async () => Response.json([null])).list('/pulls'),
    {
      code: 'api_contract',
    },
  );
  const missing = new GitHub('a/b', 'stub', async () => new Response(null, { status: 404 }));
  assert.equal(await missing.head('ai/issue-7'), null);
});
test('PR 응답의 draft가 빠지면 준비 완료로 판정하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = fixture(t);
  const { call } = f.rt.repo;
  let drop = false;
  f.rt.repo.call = async (path, method, ...rest) => {
    const value = await call(path, method, ...rest);
    if (drop && path === '/pulls/8') delete value.draft;
    return value;
  };
  const { list } = f.rt.repo;
  f.rt.repo.list = async (...args) => {
    // Drop the field only after the PR exists.
    drop = !!f.local.pr;
    return list(...args);
  };
  const result = await f.run();
  assert.notEqual(result.action, 'queue_merge');
  assert.equal((await f.read()).execution.reasonCode, 'api_contract');
  assert.equal(f.local.pr.draft, true);
});

function journal(reply) {
  let row,
    writes = 0;
  const rt = { config, policySHA: hash('config') };
  const refs = { tip: state.head };
  const api = new GitHub(state.repo, 'stub', async (url, o) => {
    const path = new URL(url).pathname;
    if (path.includes('/git/ref/')) return Response.json(refs.tip);
    if (path.includes('/pulls')) return Response.json(path.endsWith('/pulls') ? [ready] : ready);
    if (o.method !== 'GET') {
      writes++;
      row = { id: 1, user: { login: 'github-actions[bot]' }, body: JSON.parse(o.body).body };
      return reply?.(row) ?? Response.json(row);
    }
    return Response.json(path.endsWith('/comments') ? (row ? [row] : []) : row);
  });
  const checked = proof(state.base, state.head);
  const s = {
    ...state,
    validated: checked,
    reviewed: checked,
    issue: 17,
    pullNumber: 18,
    policy: rt.policySHA,
  };
  const open = () => new CheckpointJournal(api, 17, key);
  return { rt, refs, s, open, writes: () => writes, api };
}
test('상태 댓글 쓰기의 불완전한 성공 응답은 재전송 없이 실제 댓글로 확인한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const body of ['', 'null', '{}', '{"id":"1"}']) {
    const f = journal(() => new Response(body));
    const j = f.open();
    await j.save(f.s);
    assert.equal(f.writes(), 1);
    assert.equal(j.id, 1);
  }
});
test('작성자나 ID를 판별할 수 없는 상태 댓글을 부재로 보고 새로 만들지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const damage of [
    (row) => delete row.user,
    (row) => (row.user = null),
    (row) => (row.user = {}),
    ...[
      '',
      '   ',
      'github-actions[bot] ',
      ' github-actions[bot]',
      'github-actions[bot]\u200b',
      7,
    ].map((login) => (row) => (row.user = { login })),
    (row) => delete row.id,
    (row) => (row.id = '1'),
  ]) {
    const f = journal();
    await f.open().save(f.s);
    assert.ok(await f.open().load());
    const { list } = f.api;
    f.api.list = async (...args) => {
      const rows = structuredClone(await list.apply(f.api, args));
      rows.forEach(damage);
      return rows;
    };
    await assert.rejects(f.open().load(), { code: 'api_contract' });
    await assert.rejects(f.open().save(f.s), { code: 'api_contract' });
    assert.equal(f.writes(), 1);
    f.api.list = list;
    assert.ok(await f.open().load());
  }
});
test('봇 댓글 조회는 표식이 있는 행만 작성자와 ID를 요구한다', () => {
  const bot = { id: 1, user: { login: 'github-actions[bot]' }, body: 'mark 상태' };
  const marked = (body) => body.startsWith('mark');
  const other = { body: '일반 댓글', user: null };
  const quoted = ['someone', 'some-one', 'some_one', 'other[bot]'].map((login, i) => ({
    id: i + 2,
    body: 'mark 인용',
    user: { login },
  }));
  assert.deepEqual(botComments([other, bot, ...quoted], marked), [bot]);
  assert.deepEqual(botComments([], marked), []);
  for (const row of [{ ...bot, user: undefined }, { ...bot, id: undefined }, { id: 3 }])
    assert.throws(() => botComments([other, row], marked), { code: 'api_contract' });
});
test('작성자가 빠진 상위 진행 댓글이 있으면 새 댓글을 만들거나 이슈를 닫지 않는다', async (t) => {
  const f = fixture(t);
  const { repo, key, policySHA } = f.rt;
  const parent = { ...f.local.issue, number: 33, labels: [], state: 'open' };
  const child = { ...parent, number: 1, state: 'closed', state_reason: 'completed' };
  const { call } = repo;
  let writes = 0;
  repo.list = async (path) =>
    path.endsWith('/sub_issues')
      ? [child]
      : path === '/issues/33/comments'
        ? [{ id: 5, body: '<!-- ai-sequence:33 -->\n이전 진행' }]
        : [];
  repo.call = async (path, method, ...rest) => {
    if (method === 'POST' || method === 'PATCH') return (writes++, {});
    if (path === '/issues/33') return structuredClone(parent);
    if (path === '/issues/1') return child;
    return call(path, method, ...rest);
  };
  await assert.rejects(summarize(repo, f.rt.config, key, policySHA, 33), { code: 'api_contract' });
  assert.equal(writes, 0);
});
test('머지의 불완전한 성공 응답은 완료도 미적용도 아닌 예약으로 남긴다', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const body of ['', '{}', '{"merged":true}']) {
    const f = journal();
    const j = f.open();
    await j.save(f.s);
    let sent = 0;
    const pub = new GitHub(state.repo, 'stub', async () => {
      sent++;
      return new Response(body);
    });
    await assert.rejects(
      j.perform(f.rt, { kind: 'merge', sha: state.head, sequence: 1 }, () =>
        pub.call('/pulls/18/merge', 'PUT', { sha: state.head }),
      ),
      { code: 'uncertain' },
    );
    const saved = await f.open().load();
    assert.equal(sent, 1);
    assert.equal(saved.execution.reservation.kind, 'merge');
    assert.equal(saved.execution.reasonCode, 'operation_uncertain');
    assert.equal(saved.evidence.mergedSha, undefined);
  }
});
test('브랜치 조회 응답이 불완전하면 첫 게시를 미적용으로 확정하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = journal();
  const j = f.open();
  await j.save({
    ...f.s,
    head: undefined,
    pullNumber: undefined,
    validated: undefined,
    reviewed: undefined,
  });
  f.refs.tip = {};
  const push = { kind: 'push', sha: state.head, previous: null, base: state.base, sequence: 1 };
  await assert.rejects(j.perform(f.rt, push, async () => {}));
  const { id } = (await j.load()).execution.reservation;
  f.api.writer = async () => true;
  await assert.rejects(j.abandon(f.rt, id, 'writer'), { code: 'api_contract' });
  assert.equal((await j.load()).execution.reservation.id, id);
});

test('상위 종료는 응답이 아니라 실제 완료 상태로 확인한다', async (t) => {
  for (const [reply, applied, code] of [
    [{}, false, 'close_unconfirmed'],
    [{}, true],
    ['lost', true],
    ['lost', false, 'lost'],
  ]) {
    const f = fixture(t);
    const { repo, key, policySHA } = f.rt;
    const parent = { ...f.local.issue, number: 33, labels: [], state: 'open' };
    const child = { ...parent, number: 1, state: 'closed', state_reason: 'completed' };
    const { call } = repo;
    let sent = 0;
    repo.list = async (path) => (path.endsWith('/sub_issues') ? [child] : []);
    repo.call = async (path, method, body, ...rest) => {
      if (method === 'POST') return { id: 5, body: body.body };
      if (method === 'PATCH') {
        sent++;
        if (applied) Object.assign(parent, body);
        if (reply === 'lost') throw Object.assign(new Error('lost'), { code: 'lost' });
        return reply;
      }
      if (path === '/issues/33') return structuredClone(parent);
      if (path === '/issues/1') return child;
      return call(path, method, body, ...rest);
    };
    const result = summarize(repo, f.rt.config, key, policySHA, 33);
    if (code) await assert.rejects(result, { code });
    else await result;
    assert.equal(sent, 1);
  }
});
