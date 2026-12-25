import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';
import { run } from '../src/pipeline.ts';
import { selectEngine } from '../src/v3/route.ts';
import { decode } from '../src/github/journal.ts';

const select = (f, enabled = 'true', list = '7', grant = true) =>
  selectEngine(f.rt.repo, f.rt.issue, f.rt.key, enabled, list, grant);
test('신규 승인과 정확한 선택이 모두 필요하며 진입 중단은 v2 대체 실행을 막는다', async (t) => {
  const f = fixture(t);
  assert.equal(await select(f, 'true', '17,70'), 'v2');
  assert.equal(await select(f, 'true', '7', false), undefined);
  assert.equal(await select(f, 'true', '17, 7'), 'v3');
  await assert.rejects(select(f, 'false'), { code: 'admission_closed' });
  await assert.rejects(select(f, 'true', '*'), { code: 'selection' });
  assert.equal(f.local.modelCalls, 0);
});
test('선택 설치 전 개발을 시작한 v2는 기존 기록으로 한 번만 완료한다', async (t) => {
  const f = fixture(t);
  const s = await run(f.rt, 'develop', f.hooks);
  const before = f.local.comment.body;
  assert.equal(await select(f), 'v2');
  assert.equal(before, f.local.comment.body);
  await assert.rejects(f.run(), { code: 'checkpoint_legacy' });
  assert.equal(before, f.local.comment.body);
  const done = await run(f.rt, 'complete', f.hooks);
  assert.equal(done.status, 'completed');
  assert.equal(done.counts.requests, s.counts.requests);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
});
test('신규 진입 중단 뒤 v3의 미확정 머지만 대조하고 v2로 재실행하지 않는다', async (t) => {
  const f = fixture(t);
  assert.equal(await select(f), 'v3');
  await f.run();
  const { repo, key } = f.rt,
    call = repo.call;
  let lost = false;
  repo.call = async (p, ...a) => {
    if (lost && p === '/pulls/8') throw Error('lost');
    const value = await call(p, ...a);
    if (p === '/pulls/8/merge') {
      lost = true;
      throw Error('lost');
    }
    return value;
  };
  await assert.rejects(f.run('merge'));
  lost = false;
  const pending = await f.read();
  assert.equal(pending.execution.pending.kind, 'merge');
  assert.equal(await select(f, 'false', '', false), 'v3');
  await f.run('followup');
  const c = await f.read();
  assert.equal(c.execution.status, 'completed');
  assert.equal(c.execution.reservation, undefined);
  assert.equal(c.usage.requests, pending.usage.requests);
  assert.equal(c.evidence.reviewed, pending.evidence.reviewed);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  const before = f.local.comment.body;
  assert.throws(() => decode(before, repo.repo, 7, key), { code: 'state_incompatible' });
  await assert.rejects(selectEngine(repo, 7, '?'.repeat(32), 'true', '7', true), {
    code: 'state_incompatible',
  });
  assert.equal(f.local.comment.body, before);
});
for (const moved of [false, true])
  for (const engine of ['v2', 'v3'])
    test(
      '격리 비교 · ' + engine + (moved ? ' 기준 변경' : ' 정상') + ' API 요청과 머지 차례 측정',
      async (t) => {
        const f = fixture(t);
        const { repo } = f.rt,
          call = repo.call;
        const paths = {};
        let calls = 0,
          writes = 0;
        repo.call = async (p, m = 'GET', ...a) => {
          calls++;
          paths[p.split('?')[0]] = (paths[p.split('?')[0]] ?? 0) + 1;
          if (m !== 'GET') writes++;
          return call(p, m, ...a);
        };
        if (engine === 'v2') await run(f.rt, 'develop', f.hooks);
        else {
          await select(f);
          await f.run();
        }
        if (moved) f.local.advance();
        const start = performance.now(),
          before = calls;
        if (engine === 'v2') await run(f.rt, 'complete', f.hooks);
        else await f.run('merge');
        const elapsed = performance.now() - start,
          turn = calls - before;
        if (engine === 'v3') await f.run('followup');
        if (moved) {
          assert.equal(f.local.modelCalls, 3);
          assert.equal(f.local.mergeCount, 0);
        } else {
          assert.equal(f.local.modelCalls, 2);
          assert.equal(f.local.mergeCount, 1);
          assert.equal(f.local.closeCount, 1);
        }
        if (engine === 'v3') {
          assert.ok(calls <= (moved ? 238 : 219), 'v3 calls=' + calls);
          assert.equal(paths['/issues/7'], 21);
          assert.equal(paths['/contents/.github/ai-development.json'], moved ? 21 : 19);
          assert.equal(paths['/actions/runs/91/artifacts'], undefined);
          assert.equal(paths['/issues/7/events'], moved ? 21 : 19);
        }
        t.diagnostic(
          JSON.stringify({
            engine,
            moved,
            calls,
            paths,
            writes,
            turn,
            elapsed,
            merges: f.local.mergeCount,
          }),
        );
      },
    );

test('혼합 대조는 기존 v2 실행을 원래 체크포인트로 한 번만 인계한다', async (t) => {
  const { handoff } = await import('./reconciliation-fixtures.mjs');
  const { reconcileV3 } = await import('../src/reconcile.ts');
  const f = fixture(t);
  const { repo, key, config, policySHA } = f.rt;
  await run(f.rt, 'develop', f.hooks);
  f.local.ci = 'waiting';
  await run(f.rt, 'complete', f.hooks);
  f.local.ci = 'pass';
  const { posted } = handoff(f);
  const scan = () =>
    reconcileV3(repo, config, key, policySHA, () => {}, Date.now(), { automatic: true });
  await scan();
  await scan();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].inputs.issue, '7');
  assert.equal(await select(f), 'v2');
});

test('기존 v2 후속은 v3 인계 증빙만 읽고 실패한 최종 검사는 거부한다', async (t) => {
  const { handoverFixture, key, comment, now } = await import('./reconciliation-fixtures.mjs');
  const { CheckpointJournal } = await import('../src/github/checkpoint.ts');
  const { planFor } = await import('../src/session.ts');
  const { hash } = await import('../src/policy.ts');
  t.mock.timers.enable({ apis: ['Date'], now: now - 600000 });
  const f = handoverFixture();
  const policy = (f.prev.policy = hash('config'));
  const { list, call } = f.api;
  let row;
  f.api.list = async (p) => (p === '/issues/17/comments' ? (row ? [row] : []) : list(p));
  f.api.call = async (p, m, b) =>
    p === '/issues/17/comments' && m === 'POST'
      ? (row = { ...comment(f.prev), body: b.body })
      : call(p, m, b);
  await new CheckpointJournal(f.api, 17, key).save(f.prev);
  const before = row.body;
  const check = () => planFor(f.api, f.policy, key, { issue: 19, policy }, f.next);
  assert.equal((await check()).ready, true);
  f.jobs[0].conclusion = 'failure';
  assert.equal((await check()).ready, false);
  assert.equal(row.body, before);
});

test('v2 복귀 후 최근 종료된 v3만 건너뛰며 미결·손상 기록과 별개로 v2를 대조한다', async (t) => {
  const { reconcile } = await import('../src/reconcile.ts');
  const { comment, state } = await import('./reconciliation-fixtures.mjs');
  const f = fixture(t);
  const { repo, key, config, policySHA } = f.rt;
  await f.run();
  const incomplete = structuredClone(f.local.comment);
  await f.run('merge');
  await f.run('followup');
  assert.equal((await f.read()).execution.status, 'completed');
  const saved = structuredClone(f.local.comment);
  const legacy = {
    ...state,
    issue: 19,
    policy: policySHA,
    status: 'waiting_dependency',
    base: undefined,
    head: undefined,
  };
  const { call, list } = repo;
  const messages = [],
    sent = [];
  let row = saved;
  repo.list = async (path, k) => {
    if (path.includes('/runs?created='))
      return sent.map((id) => ({
        display_title: 'AI 자동 개발 · 이슈 #' + id,
        head_branch: config.base,
        status: 'queued',
      }));
    if (path.startsWith('/issues?')) {
      if (!path.endsWith('labels=ai%3Adevelop')) return [];
      return path.includes('closed&since=')
        ? [f.local.issue]
        : [{ ...f.local.issue, number: 19, state: 'open', title: undefined, body: undefined }];
    }
    if (path === '/issues/7/comments') return [row];
    if (path === '/issues/19/comments') return [comment(legacy, key)];
    if (path === '/issues/19/events') return f.events;
    if (path.startsWith('/issues/19/')) return [];
    return list(path, k);
  };
  repo.call = async (path, method, body, ...args) => {
    if (path === '/issues/19/parent') return null;
    if (path.endsWith('/dispatches')) return sent.push(body.inputs.issue);
    assert.equal(method ?? 'GET', 'GET');
    return call(path, method, body, ...args);
  };
  const scan = () =>
    reconcile(repo, config, key, Date.now(), policySHA, (line) => messages.push(line), true);
  assert.deepEqual(
    (await scan()).map((t) => t.id),
    [19],
  );
  assert.deepEqual(sent, ['19']);
  for (const invalid of [
    incomplete,
    { ...saved, body: saved.body.replace('-ai-state:', '-ai-state:x') },
  ]) {
    row = invalid;
    messages.length = 0;
    await assert.rejects(scan(), { code: 'dispatch_incomplete' });
    assert.match(messages.join(' '), /#7 .*대조 불가/);
  }
  row = saved;
  f.local.ci = 'failed';
  await assert.rejects(scan(), { code: 'dispatch_incomplete' });
  assert.deepEqual(sent, ['19']);
  assert.deepEqual(f.local.comment, saved);
  assert.equal(f.local.modelCalls, 2);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
});
