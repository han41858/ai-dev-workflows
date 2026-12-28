import test from 'node:test';
import assert from 'node:assert/strict';
import * as github from '../scripts/sync/github.ts';
import { publish, merge } from '../scripts/sync/publish.ts';
import { failure, githubFailure, GitHubFailure, SyncGuard } from '../scripts/sync/diagnostics.ts';
import { diagnosis } from '../scripts/sync/summary.ts';
import { proposal, render, rollout, uncertain } from '../scripts/sync/rollout.ts';

const { api } = github;
const waits = [];
if (github.clock) github.clock.sleep = async (ms) => void waits.push(ms);

const secret = 'secret-value';
const base = 'c'.repeat(40),
  sha = 'd'.repeat(40),
  tree = 'e'.repeat(40),
  other = 'f'.repeat(40),
  result = '1'.repeat(40),
  engineSha = 'a'.repeat(40),
  nativeSha = 'b'.repeat(40);
const title = '🔄 자동 개발: 공통 엔진·지침 동기화';
const ref = 'sync/common-' + base;
const actor = 'sync[bot]';
const change = {
  repo: 'sample',
  branch: 'dev',
  base,
  actor,
  changes: new Map([['AGENTS.md', '본문']]),
  ci: { workflow: 'ci.yml', jobs: ['검증'] },
};
const pending = { ...change, ref, sha, tree, number: 7 };
const src = { engine: { sha: engineSha }, native: { sha: nativeSha } };
const network = (code) =>
  Object.assign(new TypeError('fetch failed ' + secret), {
    cause: Object.assign(new Error(secret), { code }),
  });
const timeout = () => new DOMException(secret, 'TimeoutError');

// A small GitHub with real state, so a lost response can be told apart from a lost request.
// faults maps "METHOD route" to { before, after }: before replaces the request, after only its
// response.
function server(t, { state = {}, faults = {} } = {}) {
  const s = { tip: undefined, pulls: [], merged: false, tree, parent: base, message: title };
  Object.assign(s, state);
  const user = { login: actor };
  const calls = [];
  const pull = (over = {}) => ({
    number: 7,
    title,
    body: '',
    state: s.merged ? 'closed' : 'open',
    draft: false,
    merged: s.merged,
    merge_commit_sha: s.merged ? result : null,
    mergeable: true,
    mergeable_state: 'clean',
    created_at: '2026-01-01T00:00:00Z',
    user,
    head: { ref, sha: s.tip, repo: { full_name: 'han41858/sample' } },
    base: { ref: 'dev', sha: base },
    ...over,
  });
  s.pull = pull;
  const run = (path) => ({
    id: path.includes('ai-compatibility') ? 2 : 1,
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    head_branch: ref,
    event: 'pull_request',
    created_at: '2026-01-02T00:00:00Z',
    run_attempt: 1,
    head_repository: { full_name: 'han41858/sample' },
    path: '.github/workflows/' + path.split('/')[2],
  });
  function reply(method, repo, path, body) {
    const [route, query = ''] = path.split('?');
    if (route === 'commits/main') return { sha: repo === 'ai-native' ? nativeSha : engineSha };
    if (route === 'commits/dev') return { sha: s.merged ? result : base };
    if (method === 'GET' && route === 'pulls')
      return query.includes('state=all')
        ? [...s.pulls, ...(s.closed ?? [])]
        : s.merged
          ? []
          : s.pulls;
    if (route.startsWith('git/matching-refs/'))
      return s.tip ? [{ ref: 'refs/heads/' + ref, object: { type: 'commit', sha: s.tip } }] : [];
    if (route.startsWith('compare/'))
      return {
        status: 'ahead',
        total_commits: s.commits ?? 1,
        files: [],
        commits: Array.from({ length: s.commits ?? 1 }, () => ({
          sha: s.tip,
          author: s.author === undefined ? user : s.author,
          committer: user,
          parents: [{ sha: s.parent }],
          commit: { message: s.message, tree: { sha: s.tree } },
        })),
      };
    if (method === 'POST' && route === 'git/trees') return { sha: tree };
    if (method === 'POST' && route === 'git/commits') return { sha: s.next ?? sha };
    if (route.startsWith('git/commits/')) return { tree: { sha: tree } };
    if (route === 'git/refs' || route.startsWith('git/refs/')) {
      s.tip = body.sha;
      return { ref: 'refs/heads/' + ref, object: { type: 'commit', sha: s.tip } };
    }
    if (method === 'POST' && route === 'pulls') {
      s.pulls = [pull()];
      return pull();
    }
    if (route === 'pulls/7') return pull();
    if (route === 'pulls/7/reviews') return [];
    if (route === 'pulls/7/merge') {
      s.merged = true;
      return { merged: true, sha: result };
    }
    if (route.endsWith('/jobs'))
      return {
        total_count: 1,
        jobs: [
          {
            name: route.includes('/1/') ? '검증' : '자동 개발 호환성',
            head_sha: sha,
            run_id: Number(route.split('/').at(-2)),
            run_attempt: 1,
            status: 'completed',
            conclusion: 'success',
          },
        ],
      };
    if (route.endsWith('/runs'))
      return query.includes('event=')
        ? { total_count: 1, workflow_runs: [run(route)] }
        : { total_count: 0, workflow_runs: [] };
    throw Error('unhandled ' + method + ' ' + route);
  }
  const make = (fault) => {
    const value = typeof fault === 'function' ? fault(s) : fault;
    if (value instanceof Error || value instanceof DOMException) throw value;
    return value;
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const [, repo, path] = /han41858\/([^/]+)\/(.*)$/.exec(String(url));
    const key = init.method + ' ' + path.split('?')[0];
    calls.push(key);
    const fault = Object.entries(faults).find(([k]) => key.startsWith(k))?.[1];
    if (fault?.before) return make(fault.before);
    const data = reply(init.method, repo, path, init.body && JSON.parse(init.body));
    if (fault?.after) return make(fault.after);
    return Response.json(data);
  });
  const writes = (prefix) => calls.filter((c) => c.startsWith(prefix)).length;
  return { s, calls, writes, get: api('token-' + secret, true) };
}
const caught = async (promise) => {
  const error = await promise.then(
    () => assert.fail('오류 없이 끝났습니다.'),
    (e) => e,
  );
  const info = failure(error);
  for (const text of [JSON.stringify(info), diagnosis('merge', 1, info)])
    assert.doesNotMatch(text, new RegExp(secret + '|han41858|sample|sync/common|http'));
  return { error, info };
};
test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
  waits.length = 0;
});

const lost = {
  ECONNRESET: () => network('ECONNRESET'),
  timeout,
  503: () => Response.json({ message: secret }, { status: 503 }),
  500: () => new Response('<html>' + secret, { status: 500 }),
  302: () => new Response(null, { status: 302, headers: { location: 'https://x/' + secret } }),
  'empty body': () => new Response('', { status: 200 }),
  'broken JSON': () => new Response('{"' + secret, { status: 200 }),
  '{}': () => Response.json({}),
  null: () => Response.json(null),
  array: () => Response.json([]),
};

test('연결 오류와 깨진 성공 응답은 고정 코드와 실패한 작업을 남긴다', async (t) => {
  const cases = [
    [() => network('ECONNRESET'), 'network', 'ECONNRESET', 3],
    [() => network('ENETUNREACH'), 'network', 'ENETUNREACH', 3],
    [() => network(secret), 'network', 'unknown', 1],
    [timeout, 'timeout', undefined, 3],
    [lost['302'], 'github-302', 'redirect', 1],
    [lost['empty body'], 'invalid-response', 'body', 1],
    [lost['broken JSON'], 'invalid-response', 'body', 1],
    [() => Response.json(null), 'invalid-response', 'body', 1],
    [() => Response.json(secret), 'invalid-response', 'body', 1],
    [() => Response.json({}), 'invalid-response', 'fields', 1],
    [() => Response.json([]), 'invalid-response', 'fields', 1],
    [() => Response.json({ sha: null }), 'invalid-response', 'fields', 1],
    [() => Response.json({ sha: ' ' }), 'invalid-response', 'fields', 1],
  ];
  for (const [reply, code, reason, requests] of cases) {
    const f = server(t, { faults: { 'GET commits/dev': { before: reply } } });
    const { info } = await caught(github.head(f.get, 'sample', 'dev'));
    assert.deepEqual(
      [info.code, info.operation, info.reason, info.outcome],
      [code, 'read-head', reason, undefined],
    );
    assert.equal(f.calls.length, requests, code + ' ' + reason);
  }
});

test('조회 재시도는 횟수와 시간을 모두 제한하고 복구되면 이어서 처리한다', async (t) => {
  let n = 0;
  const flaky = () => (++n < 3 ? network('ECONNRESET') : Response.json({ sha: base }));
  const f = server(t, { faults: { 'GET commits/dev': { before: flaky } } });
  assert.equal(await github.head(f.get, 'sample', 'dev'), base);
  assert.deepEqual(waits, [2000, 4000]);
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const slow = server(t, {
    faults: { 'GET commits/dev': { before: () => ((now += 25000), timeout()) } },
  });
  assert.equal((await caught(github.head(slow.get, 'sample', 'dev'))).info.code, 'timeout');
  assert.equal(slow.calls.length, 2);
});

const steps = [
  ['create-ref', 'POST git/refs', {}],
  ['create-pull', 'POST pulls', {}],
  ['merge-pull', 'PUT pulls/7/merge', { tip: sha }],
];
const go = (operation, f) =>
  operation === 'merge-pull' ? merge(f.get, pending, src) : publish(f.get, change, src);

test('응답을 잃은 쓰기는 다시 보내지 않고 실제 반영을 확인하면 이어서 처리한다', async (t) => {
  for (const [operation, route, state] of steps)
    for (const [name, after] of Object.entries(lost)) {
      const f = server(t, { state, faults: { [route]: { after } } });
      const value = await go(operation, f).catch((e) =>
        assert.fail(operation + ' ' + name + ': ' + JSON.stringify(failure(e))),
      );
      if (operation === 'merge-pull') assert.equal(value, true);
      else assert.deepEqual([value.number, value.sha], [7, sha]);
      assert.equal(f.writes(route), 1, operation + ' ' + name);
    }
});

test('반영되지 않은 쓰기는 다시 보내지 않고 미반영으로 구분한다', async (t) => {
  for (const [operation, route, state] of steps)
    for (const [name, before] of Object.entries(lost)) {
      const f = server(t, { state, faults: { [route]: { before } } });
      const { info } = await caught(go(operation, f));
      assert.deepEqual([info.operation, info.outcome], [operation, 'not-applied'], name);
      assert.equal(f.writes(route), 1, operation + ' ' + name);
      assert.match(diagnosis('publish', 1, info), /미반영/);
    }
});

test('반영 여부를 조회할 수 없으면 결과 미확정으로 구분한다', async (t) => {
  const reads = {
    'create-ref': 'GET git/matching-refs/',
    'create-pull': 'GET pulls',
    'merge-pull': 'GET pulls/7',
  };
  for (const [operation, route, state] of steps)
    for (const reply of [
      () => network('ECONNRESET'),
      () => Response.json({ message: secret }, { status: 404 }),
      () => Response.json({}),
      () => Response.json([{}]),
      () => Response.json([null]),
    ]) {
      const f = server(t, { state });
      const inner = globalThis.fetch;
      let sent = false;
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        const key = init.method + ' ' + String(url).split('/sample/')[1]?.split('?')[0];
        if (sent && key.startsWith(reads[operation])) {
          const value = reply();
          if (value instanceof Error) throw value;
          return value;
        }
        const response = await inner(url, init);
        if (key !== route) return response;
        sent = true;
        throw network('ECONNRESET');
      });
      const { info } = await caught(go(operation, f));
      assert.deepEqual(
        [info.code, info.operation, info.reason, info.outcome],
        ['network', operation, 'ECONNRESET', 'unconfirmed'],
      );
      assert.equal(f.writes(route), 1);
      assert.match(diagnosis('merge', 1, info), /결과 미확정.*실제 반영/);
    }
});

test('명시적으로 거부된 쓰기는 반영 여부를 다시 조회하지 않는다', async (t) => {
  for (const [operation, route, state] of steps)
    for (const status of [403, 409, 422]) {
      const f = server(t, {
        state,
        faults: { [route]: { before: () => Response.json({ message: '' }, { status }) } },
      });
      const { info } = await caught(go(operation, f));
      assert.deepEqual(
        [info.code, info.operation, info.outcome],
        ['github-' + status, operation, undefined],
      );
      assert.equal(f.calls.at(-1), route);
    }
});

test('머지 상태가 누락되거나 다른 HEAD로 머지됐으면 완료로 처리하지 않는다', async (t) => {
  for (const over of [
    { merged: undefined },
    { merged: null },
    { merged: 'true' },
    { merged: true, merge_commit_sha: null, state: 'closed' },
    { merged: true, merge_commit_sha: result, head: { ref, sha: other, repo: null } },
  ]) {
    const f = server(t, { state: { tip: sha } });
    const inner = f.get;
    let sent = false;
    const get = async (path, method, body) => {
      if (method === 'PUT') {
        sent = true;
        return {};
      }
      const data = await inner(path, method, body);
      return sent && path.endsWith('/pulls/7') ? { ...data, ...over } : data;
    };
    const { info } = await caught(merge(get, pending, src));
    assert.deepEqual([info.operation, info.outcome], ['merge-pull', 'unconfirmed']);
  }
});

test('머지된 뒤의 확인 조회 실패는 이미 반영된 결과로 구분한다', async (t) => {
  const f = server(t, { state: { tip: sha } });
  const inner = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (f.s.merged && String(url).includes('git/commits/')) throw network('ECONNRESET');
    return inner(url, init);
  });
  const { info } = await caught(merge(f.get, pending, src));
  assert.deepEqual(
    [info.code, info.operation, info.outcome],
    ['network', 'read-commit', 'applied'],
  );
  assert.match(diagnosis('merge', 1, info), /이미 반영/);
});

test('이 실행과 같은 결과인 브랜치만 이어받아 PR을 만든다', async (t) => {
  const f = server(t, { state: { tip: sha } });
  const value = await publish(f.get, change, src);
  assert.deepEqual([value.number, value.sha, value.tree], [7, sha, tree]);
  assert.deepEqual(
    f.calls.filter((c) => !c.startsWith('GET')),
    ['POST git/trees', 'POST pulls'],
  );
  for (const state of [
    { tree: other },
    { parent: other },
    { message: '수동 편집' },
    { author: null },
    { author: { login: 'person' } },
    { commits: 2 },
    { closed: [{ state: 'closed' }] },
  ]) {
    const g = server(t, { state: { tip: sha, ...state } });
    if (state.closed) g.s.closed = [g.s.pull({ state: 'closed' })];
    await assert.rejects(publish(g.get, change, src), { message: 'branch-exists' });
    assert.equal(g.writes('POST pulls') + g.writes('POST git/refs') + g.writes('PATCH'), 0);
  }
  const only = server(t, { state: { tip: sha } });
  assert.equal(await publish(only.get, change, src, true), undefined);
  assert(only.calls.every((c) => c.startsWith('GET')));
});

test('PR 생성에 실패한 다음 실행은 남은 브랜치에서 PR만 만든다', async (t) => {
  const faults = { 'POST pulls': { before: () => network('ECONNRESET') } };
  const f = server(t, { faults });
  await caught(publish(f.get, change, src));
  assert.equal(f.s.tip, sha);
  delete faults['POST pulls'];
  assert.equal((await publish(f.get, change, src)).number, 7);
  assert.equal(f.writes('POST git/refs'), 1);
});

test('갱신 중 응답을 잃은 브랜치는 새 끝 커밋과 이전 끝 커밋을 구분한다', async (t) => {
  for (const [fault, tip, outcome] of [
    ['after', result, undefined],
    ['before', sha, 'not-applied'],
    ['moved', other, 'unconfirmed'],
  ]) {
    const f = server(t, {
      state: { tip: sha, tree: other, next: result },
      faults: {
        'PATCH git/refs/': {
          [fault === 'after' ? 'after' : 'before']: (s) => {
            s.tip = tip;
            return network('ECONNRESET');
          },
        },
      },
    });
    f.s.pulls = [f.s.pull()];
    if (outcome) {
      const { info } = await caught(publish(f.get, change, src));
      assert.deepEqual([info.operation, info.outcome], ['update-ref', outcome]);
    } else assert.equal((await publish(f.get, change, src)).sha, result);
    assert.equal(f.writes('PATCH'), 1);
  }
});

test('불확실한 머지는 누적 두 건에서, 확인 중 드러난 공통 장애는 즉시 멈춘다', async (t) => {
  const guard = new SyncGuard();
  for (const stopped of [false, true]) {
    const f = server(t, {
      state: { tip: sha },
      faults: { 'PUT ': { before: () => network('ECONNRESET') } },
    });
    guard.note((await caught(merge(f.get, pending, src))).error, true);
    assert.equal(guard.stopped, stopped);
  }
  const f = server(t, { state: { tip: sha } });
  const denied = await githubFailure('GET', 'x', Response.json({}, { status: 401 }));
  let sent = false;
  const get = async (path, method, body) => {
    if (sent) throw denied;
    if (method !== 'PUT') return f.get(path, method, body);
    sent = true;
    return {};
  };
  const { error, info } = await caught(merge(get, pending, src));
  assert.equal(info.outcome, 'unconfirmed');
  const shared = new SyncGuard();
  shared.note(error, true);
  assert.equal(shared.stopped, true);
});

test('필수 값이 누락된 조회는 정상값으로 추정하지 않는다', async (t) => {
  for (const [route, data, operation] of [
    ['pulls/7', { draft: undefined }, 'read-pull'],
    ['pulls/7', { mergeable: undefined }, 'read-pull'],
    ['pulls/7', { mergeable_state: null }, 'read-pull'],
    ['pulls/7', { head: null }, 'read-pull'],
    ['pulls/7/reviews', [null], 'list-reviews'],
    ['pulls/7/reviews', [{}], 'list-reviews'],
    ['pulls/7/reviews', {}, 'list-reviews'],
  ]) {
    const f = server(t, {
      state: { tip: sha },
      faults: {
        ['GET ' + route]: {
          before: (s) => Response.json(route === 'pulls/7' ? { ...s.pull(), ...data } : data),
        },
      },
    });
    // The longer route shares its prefix, so only fault the exact one.
    const inner = globalThis.fetch;
    const clean = server(t, { state: { tip: sha } });
    const plain = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (url, init) =>
      (String(url)
        .split('?')[0]
        .endsWith('/' + route)
        ? inner
        : plain)(url, init),
    );
    const { info } = await caught(merge(f.get, pending, src));
    assert.deepEqual([info.code, info.operation], ['invalid-response', operation]);
    assert.equal(clean.writes('PUT'), 0);
  }
});

test('전파 현황은 확인되지 않은 쓰기를 미반영이나 PR 없음으로 단정하지 않는다', () => {
  const failed = (operation, outcome) =>
    Object.assign(new GitHubFailure('network', operation, 'ECONNRESET'), { outcome });
  for (const [error, expected] of [
    [failed('merge-pull', 'unconfirmed'), /머지 결과 확인 필요/],
    [failed('read-commit', 'applied'), /머지 결과 확인 필요/],
    [new assert.AssertionError({ message: 'merge-result' }), /머지 결과 확인 필요/],
    [failed('merge-pull', 'not-applied'), /미반영/],
    [failed('create-pull', 'unconfirmed'), /미반영.*확인 필요/],
  ]) {
    const row = rollout(1, undefined, undefined, true);
    proposal(row);
    uncertain(row, error);
    assert.match(render([row]).split('\n').at(-2), expected);
  }
});

test('손상된 리뷰 상태는 변경 요청 없음으로 읽지 않고 머지 전에 중단한다', async (t) => {
  const review = (over) => ({ id: 1, user: { id: 17, login: 'reviewer' }, ...over });
  const run = (over) =>
    server(t, {
      state: { tip: sha },
      faults: { 'GET pulls/7/reviews': { before: () => Response.json([review(over)]) } },
    });
  for (const state of [
    'CHANGES_REQUESTED ',
    ' CHANGES_REQUESTED',
    'changes_requested',
    'UNKNOWN',
    '',
    null,
    undefined,
    ['CHANGES_REQUESTED'],
    'constructor',
  ]) {
    const f = run({ state });
    const { info } = await caught(merge(f.get, pending, src));
    assert.deepEqual(
      [info.code, info.operation, info.reason],
      ['invalid-response', 'list-reviews', 'fields'],
      JSON.stringify(state),
    );
    assert.equal(f.writes('PUT'), 0);
  }
  const requested = run({ state: 'CHANGES_REQUESTED' });
  await assert.rejects(merge(requested.get, pending, src), { message: 'review-requested' });
  assert.equal(requested.writes('PUT'), 0);
  // A deleted account has no user, and a pending review decides nothing.
  for (const over of [
    { state: 'APPROVED' },
    { state: 'COMMENTED', user: null },
    { state: 'DISMISSED' },
    { state: 'PENDING' },
  ])
    assert.equal(await merge(run(over).get, pending, src), true);
});

test('원본 머지 증거는 실제 머지 시각과 커밋이 있을 때만 인정한다', async (t) => {
  const verify = (over) => {
    const reply = (repo, merged) =>
      Response.json([
        {
          merged_at: '2026-01-01T00:00:00Z',
          merge_commit_sha: merged,
          base: { ref: 'main', repo: { full_name: 'han41858/' + repo } },
          ...over,
        },
      ]);
    t.mock.method(globalThis, 'fetch', async (url) =>
      String(url).includes('/ai-native/')
        ? reply('ai-native', nativeSha)
        : reply('ai-dev-workflows', engineSha),
    );
    return github.verifyMergedSources(api('token'), src);
  };
  await verify({});
  for (const merged_at of [
    'false',
    '',
    ' ',
    true,
    1,
    {},
    [],
    undefined,
    '2026-01-01',
    '2026-02-30T00:00:00Z',
    '2026-01-01T00:00:00Z ',
  ]) {
    const { info } = await caught(verify({ merged_at }));
    assert.deepEqual([info.code, info.operation], ['invalid-response', 'source-pulls']);
  }
  for (const merge_commit_sha of [null, undefined, '', 'main', engineSha + ' '])
    assert.equal((await caught(verify({ merge_commit_sha }))).info.operation, 'source-pulls');
  await assert.rejects(verify({ merged_at: null }), { message: 'source-not-merged' });
  await assert.rejects(verify({ merged_at: null, merge_commit_sha: null }), {
    message: 'source-not-merged',
  });
});

test('쓰기 대상에서 제외할 표시가 손상되면 대상으로 삼지 않는다', async (t) => {
  const item = {
    name: 'sample',
    owner: { login: 'han41858' },
    size: 1,
    archived: false,
    disabled: false,
    fork: false,
  };
  const list = (over) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json([{ ...item, ...over }]));
    return github.targets(api('token'), true);
  };
  assert.deepEqual(await list({}), ['sample']);
  assert.deepEqual(await list({ archived: true }), []);
  for (const over of [
    { archived: undefined },
    { archived: null },
    { disabled: 'true' },
    { fork: undefined },
    { size: null },
    { size: '0' },
    { name: 'ai-native ' },
  ])
    assert.equal((await caught(list(over))).info.operation, 'list-repos', JSON.stringify(over));
});

test('리뷰어를 구분할 수 없으면 다른 사용자의 승인으로 변경 요청을 지우지 않는다', async (t) => {
  const run = (alice, bob) =>
    server(t, {
      state: { tip: sha },
      faults: {
        'GET pulls/7/reviews': {
          before: () =>
            Response.json([
              { id: 1, user: alice, state: 'CHANGES_REQUESTED' },
              { id: 2, user: bob, state: 'APPROVED' },
            ]),
        },
      },
    });
  const both = (id) => [
    { id, login: 'alice' },
    { id, login: 'bob' },
  ];
  for (const users of [
    ...[-1, 0, 1.5, 2 ** 53, 'bad', '17', '', null, undefined, true, {}, [17]].map(both),
    ...[null, undefined, '', ' alice', 17].map((login) => [
      { id: 17, login },
      { id: 18, login },
    ]),
    ['alice', 'alice'],
    [undefined, undefined],
    [[], []],
  ]) {
    const f = run(...users);
    const { info } = await caught(merge(f.get, pending, src));
    assert.deepEqual(
      [info.code, info.operation, info.reason],
      ['invalid-response', 'list-reviews', 'fields'],
      JSON.stringify(users),
    );
    assert.equal(f.writes('PUT'), 0);
  }
  // Two accounts, one ID reported for both, or a deleted account: the request still stands.
  const [alice, bob] = both(17);
  for (const users of [
    [alice, { ...bob, id: 18 }],
    [alice, bob],
    [null, bob],
    [null, null],
  ]) {
    const f = run(...users);
    await assert.rejects(merge(f.get, pending, src), { message: 'review-requested' });
    assert.equal(f.writes('PUT'), 0);
  }
  const f = run(alice, alice);
  assert.equal(await merge(f.get, pending, src), true);
});

const invalid = (info, operation, label) =>
  assert.deepEqual(
    [info.code, info.operation, info.reason],
    ['invalid-response', operation, 'fields'],
    label,
  );
const badIds = [undefined, null, 0, -1, 1.5, 2 ** 53, '123', '', {}, [123]];

test('대상 저장소 목록은 토큰 종류에 맞는 형식만 받는다', async (t) => {
  const item = {
    name: 'sample',
    owner: { login: 'han41858' },
    size: 1,
    archived: false,
    disabled: false,
    fork: false,
  };
  const list = (value, pat) => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(value));
    return github.targets(api('token'), pat);
  };
  assert.deepEqual(await list([item], true), ['sample']);
  assert.deepEqual(await list({ total_count: 1, repositories: [item] }, false), ['sample']);
  for (const [value, pat] of [
    [[], false],
    [[item], false],
    [{}, false],
    [{ repositories: null }, false],
    [{ repositories: {} }, false],
    [{ repositories: [] }, true],
    [{ repositories: [item] }, true],
    [{}, true],
  ])
    invalid((await caught(list(value, pat))).info, 'list-repos', JSON.stringify([value, pat]));
});

test('원본과 제품 CI는 완료 상태·커밋·실행 번호를 모두 확인한 성공만 인정한다', async (t) => {
  // The common engine's own CI, read before any product.
  const run = {
    id: 123,
    status: 'completed',
    conclusion: 'success',
    head_sha: engineSha,
    head_branch: 'main',
    event: 'push',
    created_at: '2026-01-02T00:00:00Z',
    run_attempt: 1,
    head_repository: { full_name: 'han41858/ai-dev-workflows' },
    path: '.github/workflows/ci.yml',
  };
  const name = '엔진 및 회귀 테스트';
  const source = async (over, job = {}, extra = [], total = 1 + extra.length) => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
      calls.push(String(url));
      if (calls.at(-1).endsWith('commits/main')) return Response.json({ sha: engineSha });
      if (calls.at(-1).includes('/runs?'))
        return Response.json({ total_count: 1, workflow_runs: [{ ...run, ...over }] });
      if (calls.at(-1).includes('actions/runs/123/jobs'))
        return Response.json({
          total_count: total,
          jobs: [
            {
              name,
              status: 'completed',
              conclusion: 'success',
              head_sha: engineSha,
              run_id: 123,
              run_attempt: 1,
              ...job,
            },
            ...extra,
          ],
        });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    });
    const read = github.source(api('token'), 'ai-dev-workflows', 'ci.yml', name, /^src/);
    const result = await read.catch((error) => ({ info: failure(error) }));
    return { ...result, jobs: calls.filter((url) => url.includes('/jobs')).length };
  };
  assert.deepEqual([(await source({})).sha, (await source({})).jobs], [engineSha, 1]);
  for (const key of ['id', 'run_attempt'])
    for (const value of badIds) {
      const { info, jobs } = await source({ [key]: value });
      invalid(info, 'list-workflow-runs', key + ' ' + JSON.stringify(value));
      assert.equal(jobs, 0);
    }

  // Only a completed run or job may carry a conclusion, and it must carry one.
  const states = ['queued', 'in_progress', 'waiting', 'pending', 'requested', null];
  const contradictory = [
    ...states.map((status) => ({ status, conclusion: 'success' })),
    ...[undefined, '', 'completed ', 1].map((status) => ({ status })),
    ...[null, undefined, '', 'success ', true].map((conclusion) => ({ conclusion })),
  ];
  for (const over of contradictory) {
    const run = await source(over);
    invalid(run.info, 'list-workflow-runs', JSON.stringify(over));
    assert.equal(run.jobs, 0);
    invalid((await source({}, over)).info, 'list-jobs', JSON.stringify(over));
  }
  for (const head_sha of [undefined, null, '', 'main', engineSha + ' ']) {
    invalid((await source({ head_sha })).info, 'list-workflow-runs');
    invalid((await source({}, { head_sha })).info, 'list-jobs');
  }
  for (const key of ['run_id', 'run_attempt'])
    for (const value of badIds)
      invalid((await source({}, { [key]: value })).info, 'list-jobs', key + ' ' + value);

  // A well-formed answer that does not prove this commit passed.
  const job = {
    name,
    status: 'completed',
    conclusion: 'success',
    head_sha: engineSha,
    run_id: 123,
    run_attempt: 1,
  };
  for (const [over, changed, extra, total] of [
    // Another run of the same commit, also at its first attempt.
    [{}, { run_id: 456 }],
    // The rest of the list may hold a second job of that name.
    [{}, {}, [], 101],
    [{}, {}, [], null],
    [{ run_attempt: 2 }],
    [{}, { run_attempt: 2 }],
    [{}, { head_sha: nativeSha }],
    [{}, { name: '다른 작업' }],
    [{}, { conclusion: 'failure' }],
    [{}, { conclusion: 'skipped' }],
    ...states.map((status) => [{}, { status, conclusion: null }]),
    [{}, {}, [{ ...job, conclusion: 'failure' }]],
    [{ conclusion: 'failure' }],
    [{ status: null, conclusion: null }],
  ])
    assert.equal(
      (await source(over, changed, extra, total)).info?.code,
      'source-ci',
      JSON.stringify([over, changed, total]),
    );
  for (const status of states.filter(Boolean)) {
    const { info, jobs } = await source({ status, conclusion: null });
    assert.deepEqual([info.code, jobs], ['source-ci-pending', 0]);
  }
  assert.equal((await source({ run_attempt: 2 }, { run_attempt: 2 })).sha, engineSha);

  // The same fields in a product's own checks.
  for (const id of badIds) {
    const f = server(t, {
      state: { tip: sha },
      faults: {
        'GET actions/workflows/ci.yml/runs': {
          before: () =>
            Response.json({
              total_count: 1,
              workflow_runs: [{ ...run, head_sha: sha, head_branch: ref, id }],
            }),
        },
      },
    });
    invalid((await caught(merge(f.get, pending, src))).info, 'list-workflow-runs');
    assert.equal(f.calls.filter((c) => c.endsWith('/jobs')).length, 0);
    assert.equal(f.writes('PUT'), 0);
  }
});

test('지침 필수 검사는 PR 생성 시각이 손상되면 이전 실행을 인정하지 않는다', async (t) => {
  const name = '제품 검증';
  const go = async (created_at, run = {}, job = {}) => {
    const f = server(t, { state: { tip: sha } });
    const inner = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const path = String(url);
      if (path.includes('/rules/branches/'))
        return Response.json([
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: name, integration_id: 15368 }] },
          },
        ]);
      if (path.includes('/actions/runs?'))
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 123,
              status: 'completed',
              conclusion: 'success',
              head_sha: sha,
              head_branch: ref,
              event: 'pull_request',
              created_at: '2026-01-02T00:00:00Z',
              run_attempt: 1,
              head_repository: { full_name: 'han41858/sample' },
              path: '.github/workflows/ci.yml',
              pull_requests: [],
              ...run,
            },
          ],
        });
      if (path.includes('/actions/runs/123/jobs'))
        return Response.json({
          total_count: 1,
          jobs: [
            {
              name,
              status: 'completed',
              conclusion: 'success',
              head_sha: sha,
              run_id: 123,
              run_attempt: 1,
              ...job,
            },
          ],
        });
      if (path.endsWith('/pulls/7')) return Response.json(f.s.pull({ created_at }));
      return inner(url, init);
    });
    const p = { ...pending, ci: undefined, guidanceOnly: true };
    const result = await merge(f.get, p, src).catch((error) => failure(error));
    return { result, puts: f.writes('PUT') };
  };
  const opened = '2026-01-01T00:00:00Z';
  assert.deepEqual(await go(opened), { result: true, puts: 1 });
  for (const value of [-1, 0, null, undefined, '', '2026', opened + ' ']) {
    const { result, puts } = await go(value);
    invalid(result, 'read-pull', JSON.stringify(value));
    assert.equal(puts, 0);
  }
  for (const run of [{ created_at: 1 }, { pull_requests: [null] }, { id: undefined }]) {
    const { result, puts } = await go(opened, run);
    invalid(result, 'list-runs', JSON.stringify(run));
    assert.equal(puts, 0);
  }
  const other = await go(opened, {}, { run_id: 456 });
  assert.deepEqual([other.result.code, other.puts], ['ci-jobs', 0]);
});

test('원본 문서 목록에 파일 크기가 없으면 응답 오류로 구분한다', async (t) => {
  const f = (entry) => {
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ truncated: false, tree: [{ path: 'docs', mode: '040000', sha, ...entry }] }),
    );
    return api('token')('repos/han41858/ai-native/git/trees/' + sha + '?recursive=1');
  };
  await f({ type: 'tree' });
  await f({ type: 'blob', size: 0 });
  for (const size of [undefined, null, '3'])
    invalid((await caught(f({ type: 'blob', size }))).info, 'read-tree');
});

test('원본 CI를 확인하지 못하면 제품을 조회하거나 쓰지 않는다', async (t) => {
  const { run } = await import('../scripts/sync/run.ts');
  const exit = process.exitCode;
  const summary = process.env.GITHUB_STEP_SUMMARY;
  delete process.env.GITHUB_STEP_SUMMARY;
  t.after(() => {
    process.exitCode = exit;
    if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
  });
  t.mock.method(console, 'error', () => {});
  const good = {
    id: 123,
    status: 'completed',
    conclusion: 'success',
    head_sha: engineSha,
    head_branch: 'main',
    event: 'push',
    created_at: '2026-01-02T00:00:00Z',
    run_attempt: 2,
    head_repository: { full_name: 'han41858/ai-dev-workflows' },
    path: '.github/workflows/ci.yml',
  };
  const job = {
    name: '엔진 및 회귀 테스트',
    status: 'completed',
    conclusion: 'success',
    head_sha: engineSha,
    run_id: 123,
    run_attempt: 2,
  };
  const calls = async (over, changed) => {
    const urls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      urls.push(init.method + ' ' + String(url).slice('https://api.github.com/'.length));
      if (String(url).endsWith('commits/main')) return Response.json({ sha: engineSha });
      if (String(url).includes('/runs?'))
        return Response.json({ total_count: 1, workflow_runs: [{ ...good, ...over }] });
      if (String(url).includes('/runs/123/jobs'))
        return Response.json({ total_count: 1, jobs: [{ ...job, ...changed }] });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    });
    const env = { MODE: 'auto', SOURCE_TOKEN: 'a', AI_GITHUB_TOKEN: 'b', GITHUB_SHA: engineSha };
    await run(undefined, env).catch(() => {});
    return urls;
  };
  const engine = (url) => url.startsWith('GET repos/han41858/ai-dev-workflows/');
  for (const [over, changed] of [
    [{ status: 'in_progress' }],
    [{ status: null }],
    [{}, { status: 'queued' }],
    [{}, { status: null }],
    [{}, { run_id: 456 }],
    [{}, { run_id: undefined }],
    [{}, { run_attempt: 1 }],
    [{}, { head_sha: nativeSha }],
  ]) {
    const urls = await calls(over, changed);
    assert.ok(urls.length > 1 && urls.every(engine), urls.join('\n'));
  }
  // The same answer without the fault goes on to the next source.
  assert.ok((await calls({}, {})).some((url) => url.includes('/ai-native/')));
});
