import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { fixture } from './v3-fixture.mjs';
import { GitHub } from '../src/github/client.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { RateLimitError } from '../src/github/rate-limit.ts';
import { reconcileV3 } from '../src/reconcile.ts';

const later = 3000000;
const limit = (write, kind = 'primary') => {
  const error = new RateLimitError(Date.now() + later, kind);
  error.refused = write;
  return error;
};
const graphNode = (f, row, issue) => ({
  id: row.node_id,
  fullDatabaseId: String(row.id),
  body: row.body,
  author: { __typename: 'Bot', login: 'github-actions' },
  issue: { number: issue },
  repository: { nameWithOwner: f.rt.repo.repo },
});
// Every REST request shares one quota, while GraphQL keeps working unless f.graph says otherwise.
function exhausted(t, { trip, lost = false, kind = 'primary' }) {
  const f = fixture(t);
  const api = f.rt.repo;
  const { call, list, head, writer } = api;
  Object.assign(f, { limited: false, armed: true, mutations: 0, graph: (reply) => reply() });
  const gate = (path, method = 'GET') => {
    if (f.armed && !f.limited && trip(path, method, f)) {
      f.limited = true;
      if (lost && method !== 'GET') throw Error('response lost');
    }
    if (f.limited) throw limit(method !== 'GET', kind);
  };
  const mark = (row) =>
    row?.body?.includes('-ai-state:') ? Object.assign(row, { node_id: 'IC_1' }) : row;
  api.call = async (path, method, ...rest) => {
    gate(path, method);
    return mark(await call(path, method, ...rest));
  };
  api.list = async (path, ...rest) => {
    gate(path);
    return (await list(path, ...rest)).map(mark);
  };
  api.head = async (...args) => (gate('/git/ref'), head(...args));
  api.writer = async (...args) => (gate('/collaborators'), writer(...args));
  api.send = async (path, method, { query, variables }) => {
    assert.equal(path, '/graphql');
    const row = f.local.comment;
    assert.equal(variables.id, 'IC_1');
    const mutation = query.startsWith('mutation');
    return f.graph(() => {
      if (mutation) {
        f.mutations++;
        row.body = variables.body;
        return {
          data: { updateIssueComment: { issueComment: { id: 'IC_1', body: row.body } } },
        };
      }
      return { data: { node: graphNode(f, { ...row, node_id: 'IC_1' }, 7) } };
    }, mutation);
  };
  f.reset = (tt) => {
    f.limited = f.armed = false;
    const now = Date.now;
    tt.mock.method(Date, 'now', () => now() + later + 1000);
  };
  return f;
}
const writes = {
  pr: {
    trip: (p, m) => p === '/pulls' && m === 'POST',
    prepare: [],
    stage: 'issue',
    count: 'prCount',
  },
  merge: {
    trip: (p, m) => p === '/pulls/8/merge' && m === 'PUT',
    prepare: ['issue'],
    stage: 'merge',
    count: 'mergeCount',
  },
  close: {
    trip: (p, m) => p === '/issues/7' && m === 'PATCH',
    prepare: ['issue', 'merge'],
    stage: 'followup',
    count: 'closeCount',
  },
};
for (const [kind, w] of Object.entries(writes)) {
  test('REST 전체 한도 소진 · ' + kind + ' 거절은 초기화 뒤 한 번만 이어서 실행한다', async (t) => {
    const f = exhausted(t, w);
    for (const stage of w.prepare) await f.run(stage);
    assert.equal((await f.run(w.stage)).reason, 'github_rate_limit');
    f.limited = false;
    f.armed = false;
    const saved = await f.read();
    assert.equal(saved.execution.pending.kind, kind);
    assert.equal(saved.execution.refused, saved.execution.reservation.id);
    assert.ok(saved.execution.retryAt > Date.now());
    assert.equal(f.local[w.count], 0);
    // Waiting never resolves or repeats anything.
    assert.equal((await f.run(w.stage)).reason, 'github_rate_limit');
    f.reset(t);
    await f.run('issue');
    if (kind === 'merge') await f.run('merge');
    if (kind !== 'pr') await f.run('followup');
    const c = await f.read();
    assert.equal(c.execution.status, kind === 'pr' ? 'waiting_merge' : 'completed');
    assert.equal(c.execution.refused, undefined);
    assert.equal(c.execution.pending, undefined);
    assert.ok(c.execution.abandoned.includes(saved.execution.refused));
    assert.equal(f.local[w.count], 1);
    assert.equal(c.usage['write_' + kind], 2);
    assert.equal(f.local.modelCalls, 2);
  });
  test('REST 전체 한도 소진 · ' + kind + ' 응답 유실은 거절로 기록하지 않는다', async (t) => {
    const f = exhausted(t, { ...w, lost: true });
    for (const stage of w.prepare) await f.run(stage);
    await f.run(w.stage);
    f.reset(t);
    assert.equal((await f.read()).execution.refused, undefined);
    await f.run('issue').catch((e) => assert.equal(e.code, 'uncertain'));
    const c = await f.read();
    assert.equal(c.execution.reasonCode, 'operation_uncertain');
    assert.equal(f.local[w.count], 0);
  });
}
test('거절로 기록했어도 실제 반영됐으면 다시 쓰지 않고 결과를 인정한다', async (t) => {
  const f = exhausted(t, writes.close);
  await f.run();
  await f.run('merge');
  await f.run('followup');
  f.reset(t);
  Object.assign(f.local.issue, { state: 'closed', state_reason: 'completed' });
  await f.run('followup');
  const c = await f.read();
  assert.equal(c.execution.status, 'completed');
  assert.equal(c.execution.abandoned, undefined);
  assert.equal(f.local.closeCount, 0);
});
test('이전 엔진이 남긴 다른 예약의 거절 표시는 무시한다', async (t) => {
  const f = exhausted(t, { ...writes.close, lost: true });
  await f.run();
  await f.run('merge');
  await f.run('followup').catch(() => {});
  f.reset(t);
  const { local, rt } = f;
  const [head, rest] = local.comment.body.split('-ai-state:');
  const [raw, tail] = rest.split(' -->');
  const { engine } = JSON.parse(Buffer.from(raw, 'base64').toString());
  engine.execution.refused = 'f'.repeat(64);
  const signature = createHmac('sha256', rt.key).update(JSON.stringify(engine)).digest('hex');
  const blob = Buffer.from(JSON.stringify({ engine, signature })).toString('base64');
  local.comment.body = head + '-ai-state:' + blob + ' -->' + tail;
  await assert.rejects(f.run('followup'), { code: 'uncertain' });
  assert.equal(local.closeCount, 0);
});
test('거절된 PR이 다른 내용으로 존재하면 사람 확인을 유지한다', async (t) => {
  const f = exhausted(t, writes.pr);
  await f.run();
  f.reset(t);
  const list = f.rt.repo.list;
  f.rt.repo.list = async (p, ...a) => (p.startsWith('/pulls?') ? [{ id: 1 }] : list(p, ...a));
  await assert.rejects(f.run());
  assert.equal((await f.read()).execution.reasonCode, 'operation_uncertain');
  assert.equal(f.local.prCount, 0);
});
test('모델 응답 직후 REST가 소진돼도 사용량을 저장하고 초기화 뒤 이어간다', async (t) => {
  const f = exhausted(t, { trip: (_p, _m, f) => f.local?.modelCalls === 1 });
  assert.equal((await f.run()).reason, 'github_rate_limit');
  f.limited = f.armed = false;
  const c = await f.read();
  assert.equal(c.usage.requests, 1);
  assert.equal(c.execution.reservation, undefined);
  assert.equal(c.execution.receipts.length, 1);
  assert.ok(c.execution.retryAt);
  f.reset(t);
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 3);
});
for (const [name, change] of Object.entries({
  'GraphQL도 소진': (f) => (f.graph = () => Promise.reject(limit(false))),
  'GraphQL 연결 실패': (f) => (f.graph = () => Promise.reject(Error('lost'))),
  '2차 한도': undefined,
}))
  test('거절 기록 불가 · ' + name + ' · 기존처럼 미확정으로 남긴다', async (t) => {
    const f = exhausted(t, { ...writes.close, kind: change ? 'primary' : 'secondary' });
    await f.run();
    await f.run('merge');
    change?.(f);
    assert.equal((await f.run('followup')).reason, 'github_rate_limit');
    assert.equal(f.mutations, 0);
    f.reset(t);
    await assert.rejects(f.run('followup'), { code: 'uncertain' });
    assert.equal((await f.read()).execution.reasonCode, 'operation_uncertain');
    assert.equal(f.local.closeCount, 0);
  });
test('변경 응답이 유실되면 재전송하지 않고 읽어서 반영을 확인한다', async (t) => {
  const f = exhausted(t, writes.close);
  await f.run();
  await f.run('merge');
  f.graph = (reply, mutation) => {
    const value = reply();
    if (mutation) throw Error('lost');
    return value;
  };
  assert.equal((await f.run('followup')).reason, 'github_rate_limit');
  assert.equal(f.mutations, 1);
  f.limited = f.armed = false;
  assert.ok((await f.read()).execution.refused);
});

// The transport, not a stub, decides which refusals may use the other quota.
const key = 's'.repeat(48);
function store(replies) {
  const calls = [];
  const api = new GitHub('a/b', 'fixture', async (url, options) => {
    calls.push({ url, ...JSON.parse(options.body ?? '{}'), method: options.method });
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const journal = new CheckpointJournal(api, 7, key);
  Object.assign(journal, { id: 8144306318, node: 'IC_1', last: 'old' });
  return { calls, journal, save: () => journal.publish(() => 'new') };
}
const refused = (headers = {}, status = 403, message = '') =>
  Response.json(
    { message },
    {
      status,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 3000),
        ...headers,
      },
    },
  );
const node = (patch = {}) =>
  Response.json({
    data: {
      node: {
        id: 'IC_1',
        fullDatabaseId: '8144306318',
        body: 'old',
        author: { __typename: 'Bot', login: 'github-actions' },
        issue: { number: 7 },
        repository: { nameWithOwner: 'a/b' },
        ...patch,
      },
    },
  });
const updated = () =>
  Response.json({
    data: { updateIssueComment: { issueComment: { id: 'IC_1', body: 'new' } } },
  });
test('REST 기본 한도 거절만 같은 댓글을 GraphQL로 한 번 저장한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const f = store([refused(), node(), refused(), refused(), node(), updated()]);
  await f.save();
  assert.equal(f.journal.last, 'new');
  assert.deepEqual(
    f.calls.map((c) => c.method + (c.query?.startsWith('mutation') ? ' mutation' : '')),
    ['GET', 'POST', 'PATCH', 'GET', 'POST', 'POST mutation'],
  );
  assert.deepEqual(f.calls.at(-1).variables, { id: 'IC_1', body: 'new' });
});
for (const [name, patch, code] of [
  ['다른 실행의 갱신', { body: 'other' }, 'stale_state'],
  ['다른 작성자', { author: { __typename: 'User', login: 'github-actions' } }, 'comment_changed'],
  ['다른 이슈', { issue: { number: 8 } }, 'comment_changed'],
  ['다른 댓글', { fullDatabaseId: '1' }, 'comment_changed'],
  ['다른 저장소', { repository: { nameWithOwner: 'x/b' } }, 'comment_changed'],
])
  test('GraphQL 저장 전 대상 확인 · ' + name, async (t) => {
    t.mock.method(console, 'error', () => {});
    const f = store([refused(), node(), refused(), refused(), node(patch)]);
    await assert.rejects(f.save(), { code });
    assert.equal(f.journal.last, 'old');
    assert.ok(!f.calls.some((c) => c.query?.startsWith('mutation')));
  });
test('유실된 REST 저장은 GraphQL로 다시 쓰지 않고 반영 여부만 읽는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const ok = () =>
    Response.json({ id: 8144306318, body: 'old', user: { login: 'github-actions[bot]' } });
  for (const body of ['old', 'new']) {
    const f = store([ok(), Error('lost'), refused(), node({ body })]);
    if (body === 'new') await f.save();
    else await assert.rejects(f.save(), { code: 'github_rate_limit' });
    assert.equal(f.journal.last, body);
    assert.ok(!f.calls.some((c) => c.query?.startsWith('mutation')));
  }
});
test('2차 한도와 권한 403, 식별자 없는 댓글은 GraphQL로 우회하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const plain = { 'x-ratelimit-remaining': '50' };
  for (const [reply, code] of [
    [refused({ ...plain, 'retry-after': '900' }), 'github_rate_limit'],
    [refused(plain, 403, 'Resource not accessible by integration'), 'github_403'],
  ]) {
    const f = store([reply]);
    await assert.rejects(f.save(), { code });
    assert.equal(f.calls.length, 1);
  }
  const f = store([refused()]);
  f.journal.node = undefined;
  await assert.rejects(f.save(), { code: 'github_rate_limit' });
  assert.equal(f.calls.length, 1);
});
const slow = () => refused({ 'x-ratelimit-remaining': '10', 'retry-after': '900' }, 429);
const mutations = (f) => f.calls.filter((c) => c.query?.startsWith('mutation')).length;
test('2차 한도로 거절된 저장은 확인 조회가 기본 한도에 걸려도 우회하지 않는다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const old = () =>
    Response.json({ id: 8144306318, body: 'old', user: { login: 'github-actions[bot]' } });
  for (const first of [[old()], [refused(), node()]]) {
    const now = Date.now();
    const f = store([...first, slow(), refused(), node(), updated()]);
    await assert.rejects(f.save(), (error) => {
      assert.equal(error.kind, 'secondary');
      return Math.abs(error.retryAt - now - 900000) < 5000;
    });
    assert.equal(mutations(f), 0);
    assert.equal(f.journal.last, 'old');
    // Another save before the retry time is not a way around it either.
    f.journal.api.fetcher = async (_url, o) => {
      f.calls.push(JSON.parse(o.body ?? '{}'));
      return refused();
    };
    await assert.rejects(f.save(), { code: 'github_rate_limit' });
    assert.equal(mutations(f), 0);
  }
});
test('2차 한도로 거절된 쓰기는 뒤이은 기본 한도 소진에도 GraphQL로 기록하지 않는다', async (t) => {
  const f = exhausted(t, writes.close);
  await f.run();
  await f.run('merge');
  const { call } = f.rt.repo;
  f.rt.repo.call = async (path, method, ...rest) =>
    call(path, method, ...rest).catch((error) => {
      if (path === '/issues/7' && method === 'PATCH') {
        error.kind = 'secondary';
        // The client records its own refusals. This double bypasses it.
        f.rt.repo.hold(error);
      }
      throw error;
    });
  assert.equal((await f.run('followup')).reason, 'github_rate_limit');
  assert.equal(f.mutations, 0);
  f.reset(t);
  await assert.rejects(f.run('followup'), { code: 'uncertain' });
  assert.equal(f.local.closeCount, 0);
});
test('쓰기 한도 거절만 거절로 표시한다', async (t) => {
  t.mock.method(console, 'error', () => {});
  const api = new GitHub('a/b', 'fixture', async () => refused());
  await assert.rejects(api.call('/issues/7'), { refused: false });
  await assert.rejects(api.call('/issues/7', 'PATCH', {}), { refused: true });
  api.fetcher = async () => Response.json({ errors: [{ type: 'RATE_LIMITED' }] });
  await assert.rejects(api.ready('PR_1'), { refused: true });
});

for (const kind of ['명시적 거절', '응답 유실', '2차 한도 거절'])
  test('REST 전체 한도 소진 · 후속 요청 ' + kind, async (t) => {
    const lost = kind === '응답 유실',
      slow = kind === '2차 한도 거절';
    const f = fixture(t);
    f.local.ci = 'fail';
    await f.run();
    f.local.ci = 'pass';
    const { repo, config, key, policySHA } = f.rt;
    const { call, list } = repo;
    let limited = false,
      armed = true,
      receipt,
      mutations = 0,
      clock = Date.now();
    const sent = [],
      after = [];
    repo.list = async (p, ...a) => {
      if (limited) after.push(p);
      if (limited) throw limit(false);
      if (p.includes('/runs?created=')) return [];
      if (p.startsWith('/issues?'))
        return p.includes('state=open&labels=ai%3Adevelop') ? [f.local.issue] : [];
      const rows = await list(p, ...a);
      return p === '/issues/7/comments' && receipt ? [...rows, receipt] : rows;
    };
    repo.call = async (p, m, b, ...a) => {
      if (p.endsWith('/dispatches')) {
        if (armed) limited = true;
        if (armed && lost) throw Error('lost');
        if (armed && slow) throw limit(true, 'secondary');
        if (!armed) return void sent.push(b.inputs);
      }
      if (limited) after.push(p);
      if (limited) throw limit(!!m && m !== 'GET');
      if (b?.body?.startsWith('<!-- ai-v3-dispatch:'))
        return (receipt = {
          id: 54,
          node_id: 'IC_54',
          updated_at: new Date(clock).toISOString(),
          user: { login: 'github-actions[bot]' },
          body: b.body,
        });
      return call(p, m, b, ...a);
    };
    repo.send = async (_path, _method, { query, variables }) => {
      assert.equal(variables.id, 'IC_54');
      if (query.startsWith('mutation')) {
        mutations++;
        receipt.body = variables.body;
        return { data: { updateIssueComment: { issueComment: { id: 'IC_54', ...variables } } } };
      }
      return { data: { node: graphNode(f, receipt, 7) } };
    };
    const notes = [];
    const scan = (now) =>
      reconcileV3(repo, config, key, policySHA, (x) => notes.push(x), now, { automatic: true });
    const start = clock;
    await assert.rejects(scan(start), slow ? { kind: 'secondary' } : undefined);
    limited = armed = false;
    assert.equal(mutations, lost || slow ? 0 : 1);
    if (slow) assert.deepEqual(after, []);
    if (slow) assert.match(receipt.body, /^<!-- ai-v3-dispatch:7:[0-9a-f]{64} -->/);
    if (lost || slow) {
      await assert.rejects(scan(start + later + 1000), { code: 'dispatch_incomplete' });
      assert.match(notes.join(), /dispatch_stalled/);
      assert.equal(sent.length, 0);
      return;
    }
    assert.match(receipt.body, /:retry-\d+ -->/);
    await scan(start + 1000);
    assert.equal(sent.length, 0);
    clock = start + later + 1000;
    await scan(clock);
    await scan(clock + 1000);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(notes.join(), /dispatch_stalled/);
  });
