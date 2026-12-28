import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './v3-fixture.mjs';
import { readSigned } from '../src/github/journal.ts';

// After the kill every GitHub call fails, so no handler in the dead process can save.
function killable(t) {
  const f = fixture(t);
  const { repo, key } = f.rt;
  const seen = [];
  let dead = false,
    stop;
  const step = async (name, run) => {
    if (dead) throw Error('dead');
    seen.push(name);
    const at = seen.length;
    if (stop?.at === at && !stop.applied) {
      dead = true;
      throw Error('dead');
    }
    const value = await run();
    if (stop?.at === at) {
      dead = true;
      throw Error('dead');
    }
    return value;
  };
  const { call, list, head, ready } = repo;
  const alive = (fn) =>
    async function (...args) {
      if (dead) throw Error('dead');
      return fn.apply(this, args);
    };
  repo.list = alive(list);
  repo.head = alive(head);
  repo.ready = (...args) => step('ready', () => ready.apply(repo, args));
  repo.call = async (path, method = 'GET', body, ...rest) => {
    if (dead) throw Error('dead');
    const run = () => call(path, method, body, ...rest);
    if (method === 'GET') return run();
    const saved = ['/issues/comments/1', '/issues/7/comments'].includes(path);
    return step(saved ? 'save' : method + ' ' + path, run);
  };
  return {
    ...f,
    seen,
    kill: (at, applied) => (stop = { at, applied }),
    revive: () => {
      dead = false;
      stop = undefined;
    },
    saved: () => f.local.comment && readSigned(f.local.comment.body, repo.repo, 7, key),
  };
}

test('기록과 전송의 어느 시점에 종료돼도 다음 실행은 저장된 근거만으로 판정한다', async (t) => {
  const whole = killable(t);
  assert.equal((await whole.run()).action, 'queue_merge');
  await whole.run('merge');
  await whole.run('followup');
  assert.equal((await whole.read()).execution.status, 'completed');
  const total = whole.seen.length;
  const results = [];
  for (let at = 1; at <= total; at++)
    for (const applied of [false, true]) {
      const f = killable(t);
      f.kill(at, applied);
      const stages = ['issue', 'merge', 'followup'];
      let died;
      for (const stage of stages) {
        try {
          await f.run(stage);
        } catch {
          died = stage;
        }
        if (died || f.seen.length >= at) break;
      }
      const label = at + ' ' + f.seen[at - 1] + (applied ? ' 반영' : ' 미반영');
      const calls = f.local.modelCalls;
      f.revive();
      const c = f.saved();
      const e = c?.execution;
      // Every request that left the process has already been counted.
      assert.ok((c?.usage.requests ?? 0) >= calls, label);
      const next = await f.run().then(
        (d) => d.reason,
        (error) => error.code,
      );
      const after = f.saved();
      results.push(label + ' → ' + next);
      for (const [k, v] of Object.entries(c?.usage ?? {})) assert.ok(after.usage[k] >= v, label);
      const model = ['develop', 'review'].includes(e?.reservation?.kind);
      if (model) {
        assert.equal(next, 'uncertain', label);
        assert.equal(after.execution.reasonCode, 'operation_uncertain', label);
      } else if (e && !e.pending && !c.evidence.head) assert.equal(next, 'resume_required', label);
      // An unresolved response or a lost candidate never starts another request.
      if (model || (e && !c.evidence.head)) assert.equal(f.local.modelCalls, calls, label);
      if (next === 'merge_ready') assert.equal(after.evidence.reviewed, after.evidence.validated);
      assert.ok(f.local.prCount <= 1 && f.local.mergeCount <= 1, label);
      assert.ok(f.local.closeCount <= 1, label);
    }
  t.diagnostic(results.join('\n'));
});

test('검사 보완은 예약을 기다리지 않고 차감 직후 저장한다', async (t) => {
  const f = fixture(t);
  const { repo, key } = f.rt;
  const { call } = repo;
  const rows = [];
  repo.call = async (path, method, data, ...rest) => {
    if (data?.body && ['/issues/comments/1', '/issues/7/comments'].includes(path))
      rows.push(readSigned(data.body, repo.repo, 7, key));
    return call(path, method, data, ...rest);
  };
  let checks = 0;
  f.hooks.runner = () => (checks++ ? { ok: true, ms: 1 } : { ok: false, ms: 1, status: 1 });
  await f.run();
  const charged = rows.findIndex((c) => c.execution.lastRepair?.result === 'pending');
  assert.ok(charged > 0);
  assert.equal(rows[charged].execution.reservation, undefined);
  assert.equal(rows[charged + 1].execution.reservation.kind, 'develop');
});
