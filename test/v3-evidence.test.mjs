import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';
import { state } from './reconciliation-fixtures.mjs';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { scope } from '../src/dependencies.ts';
import { observationReader } from '../src/v3/live.ts';
import { proof } from '../src/policy.ts';

const engine = [11, 12, 13];
const github = [14, 15, 16];
const all = [...engine, ...github];
const sha = (n) => n.toString(16).padStart(40, '0');

// Three engine completions with signed records and three issues closed by linked PRs.
async function six(t) {
  const f = fixture(t);
  const { repo, config, key, policySHA } = f.rt;
  config.dependencies = { body: true, githubCompletion: true };
  f.local.issue.body = all.map((n) => '선행 이슈: #' + n).join('\n');
  const origin = { full_name: repo.repo };
  const issues = {},
    pulls = {},
    records = {},
    runs = {},
    failing = new Set();
  for (const n of all) {
    issues[n] = {
      ...f.local.issue,
      number: n,
      node_id: 'issue' + n,
      body: '',
      labels: [],
      state: 'closed',
      state_reason: 'completed',
    };
    const signed = engine.includes(n);
    pulls[100 + n] = {
      number: 100 + n,
      state: 'closed',
      merged: true,
      merge_commit_sha: sha(200 + n),
      body: '<!-- ai-dev-workflows ' + repo.repo + ' issue ' + n + ' -->',
      base: { sha: sha(1), ref: config.base, repo: origin },
      head: { sha: sha(100 + n), ref: signed ? 'ai/issue-' + n : 'direct-' + n, repo: origin },
    };
    records[n] = [];
    if (!signed) continue;
    const checked = proof(sha(1), sha(100 + n));
    const store = {
      repo: repo.repo,
      list: async () => [],
      call: async (_, method, b) => {
        records[n] = [{ id: n, user: { login: 'github-actions[bot]' }, body: b.body }];
        return records[n][0];
      },
    };
    await new CheckpointJournal(store, n, key).save({
      ...state,
      issue: n,
      status: 'completed',
      phase: 'completion',
      pullNumber: 100 + n,
      base: sha(1),
      head: sha(100 + n),
      mergedSha: sha(200 + n),
      policy: policySHA,
      scope: scope(issues[n]),
      validated: checked,
      reviewed: checked,
    });
    runs[n] = {
      id: 1000 + n,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      event: 'pull_request',
      path: '.github/workflows/' + config.ci.workflow,
      head_sha: sha(100 + n),
      head_repository: origin,
      pull_requests: [{ number: 100 + n, head: { sha: sha(100 + n) } }],
    };
  }
  // Use the actual run and attempt selection instead of the shared stub.
  const own = repo.ci;
  repo.ci = function (c, head, pr) {
    return pulls[pr] ? Object.getPrototypeOf(repo).ci.call(this, c, head, pr) : own(c, head, pr);
  };
  const counts = {
    issue: 0,
    record: 0,
    relation: 0,
    pull: 0,
    link: 0,
    runs: 0,
    jobs: 0,
    compare: 0,
    permission: 0,
    events: 0,
  };
  const { call, list, writer } = repo;
  repo.call = async (path, ...args) => {
    const [p] = path.split('?');
    let m;
    if ((m = /^\/issues\/(1[1-6])$/.exec(p))) {
      counts.issue++;
      return structuredClone(issues[m[1]]);
    }
    if (/^\/issues\/1[1-6]\/dependencies\/blocked_by$/.test(p)) {
      counts.relation++;
      return [];
    }
    if ((m = /^\/pulls\/(1\d\d)$/.exec(p))) {
      counts.pull++;
      return structuredClone(pulls[m[1]]);
    }
    if ((m = /^\/compare\/([0-9a-f]{40})\.\.\.[0-9a-f]{40}$/.exec(p))) {
      counts.compare++;
      return failing.has(m[1])
        ? { status: 'diverged', merge_base_commit: { sha: sha(9) } }
        : { status: 'ahead', merge_base_commit: { sha: m[1] }, files: [{}] };
    }
    if ((m = /^\/actions\/runs\/(10\d\d)\/attempts\/(\d+)\/jobs$/.exec(p))) {
      counts.jobs++;
      const run = Object.values(runs).find((r) => r.id === Number(m[1]));
      const ok = !failing.has(run.id + '/' + m[2]);
      const jobs = config.ci.jobs.map((name, i) => ({
        id: i + 1,
        name,
        head_sha: run.head_sha,
        run_attempt: Number(m[2]),
        conclusion: ok ? 'success' : 'failure',
      }));
      return { total_count: jobs.length, jobs };
    }
    const head = /head_sha=([0-9a-f]{40})/.exec(path)?.[1];
    const run = head && Object.values(runs).find((r) => r.head_sha === head);
    if (run) {
      counts.runs++;
      return { total_count: 1, workflow_runs: [structuredClone(run)] };
    }
    if (p === '/issues/7/events') counts.events++;
    return call(path, ...args);
  };
  repo.list = async (path, ...args) => {
    const n = /^\/issues\/(1[1-6])\/comments$/.exec(path)?.[1];
    if (!n) return list(path, ...args);
    counts.record++;
    return structuredClone(records[n]);
  };
  repo.closingPulls = async (id) => {
    counts.link++;
    return [100 + Number(id.slice(5))];
  };
  repo.writer = async (login) => {
    counts.permission++;
    return writer(login);
  };
  return { ...f, issues, pulls, runs, counts, failing };
}
// The first answer carries the fixture's change. Later partial answers extend it.
const extended = (result, turn) =>
  turn
    ? {
        ...result,
        edits: [
          {
            path: 'src/sum.mjs',
            before: 'a - b;',
            after: 'a - b;\nexport const extra' + turn + ' = ' + turn + ';',
          },
        ],
      }
    : result;

for (const extra of [0, 3])
  test('선행 6건의 불변 근거는 실행당 한 번만 조회한다 · 추가 모델 요청 ' + extra, async (t) => {
    const f = await six(t);
    let turns = 0;
    f.local.respond = (dev, result) => {
      if (!dev) return result;
      const next = extended(result, turns);
      return turns++ < extra ? { ...next, status: 'in_progress', title: '' } : next;
    };
    assert.equal((await f.run()).action, 'queue_merge');
    assert.equal(f.local.prCount, 1);
    assert.equal(turns, extra + 1);
    const { counts } = f;
    t.diagnostic(JSON.stringify(counts));
    // Immutable: once per predecessor, regardless of the number of checks.
    assert.equal(counts.compare, 6);
    assert.equal(counts.jobs, 3);
    // Mutable: start, push, PR, review, ready and the final observation.
    const checks = counts.events;
    assert.ok(checks <= 6, 'checks=' + checks);
    assert.equal(counts.issue, 6 * checks);
    assert.equal(counts.relation, 6 * checks);
    assert.equal(counts.record, 6 * checks);
    assert.equal(counts.pull, 6 * checks);
    assert.equal(counts.link, 3 * checks);
    assert.equal(counts.runs, 3 * checks);
    assert.equal(counts.permission, checks);
  });

test('머지 작업은 이전 확인과 불변 근거를 재사용하지 않는다', async (t) => {
  const f = await six(t);
  await f.run();
  for (const k of Object.keys(f.counts)) f.counts[k] = 0;
  assert.equal((await f.run('merge')).action, 'merge');
  assert.equal(f.local.mergeCount, 1);
  t.diagnostic(JSON.stringify(f.counts));
  // One observation chooses the merge, another checks it after the reservation.
  assert.equal(f.counts.events, 2);
  assert.equal(f.counts.compare, 12);
  assert.equal(f.counts.jobs, 6);
});

for (const [name, change] of [
  ['엔진 완료 선행의 중단', (f) => f.issues[12].labels.push({ name: 'ai:stop' })],
  ['GitHub 완료 선행의 재열기', (f) => (f.issues[15].state = 'open')],
  ['선행 PR 본문의 연결 표식 제거', (f) => (f.pulls[111].body = '')],
  ['선행 CI 재실행', (f) => Object.assign(f.runs[13], { run_attempt: 2, status: 'in_progress' })],
  [
    '선행 CI 재실행 실패',
    (f) => {
      f.runs[13].run_attempt = 2;
      f.failing.add('1013/2');
    },
  ],
])
  test('불변 근거를 재사용해도 ' + name + ' 뒤에는 게시하지 않는다', async (t) => {
    const f = await six(t);
    f.local.respond = (dev, result) => {
      if (dev) change(f);
      return result;
    };
    assert.equal((await f.run()).reason, 'dependency_changed');
    assert.equal(await f.rt.repo.head('ai/issue-7'), null);
    assert.equal(f.local.prCount, 0);
  });

test('리뷰 통과 뒤 선행이 다시 열리면 Draft를 해제하지 않는다', async (t) => {
  const f = await six(t);
  f.local.respond = (dev, result) => {
    if (!dev) f.issues[14].state = 'open';
    return result;
  };
  assert.equal((await f.run()).reason, 'dependency_changed');
  assert.equal(f.local.pr.draft, true);
});

test('기준 커밋·실행 시도가 바뀌면 다시 읽고 실패한 근거는 기억하지 않는다', async (t) => {
  const f = await six(t);
  const { repo, config } = f.rt;
  const { counts } = f;
  const proofs = new Map();
  const read = (fn) => fn(observationReader(repo, proofs));
  const compare = (from, to) =>
    read((r) => r.call('/compare/' + from + '...' + to + '?per_page=1'));
  const ci = (n) => read((r) => r.ci(config, sha(100 + n), 100 + n));
  const [a, b, tip, next] = [1, 2, 3, 4].map(sha);
  for (const to of [tip, tip, next]) assert.equal((await compare(a, to)).merge_base_commit.sha, a);
  assert.equal(counts.compare, 2);
  f.failing.add(b);
  assert.equal((await compare(b, tip)).status, 'diverged');
  f.failing.delete(b);
  assert.equal((await compare(b, tip)).status, 'ahead');
  assert.equal(counts.compare, 4);

  assert.deepEqual([await ci(11), await ci(11)], ['pass', 'pass']);
  assert.equal(counts.jobs, 1);
  assert.equal(counts.runs, 2);
  f.runs[11].run_attempt = 2;
  f.failing.add('1011/2');
  assert.deepEqual([await ci(11), await ci(11)], ['failed', 'failed']);
  assert.equal(counts.jobs, 3);

  // Without a store each observation reads everything again.
  for (let i = 0; i < 2; i++)
    await observationReader(repo).call('/compare/' + a + '...' + tip + '?per_page=1');
  assert.equal(counts.compare, 6);
});
