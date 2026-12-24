import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { hash, proof } from '../src/policy.ts';
import { state, key, config, completed, merged, issue, ready } from './reconciliation-fixtures.mjs';

const rt = { config, policySHA: hash('config') };
const model = { kind: 'develop', sha: state.head, sequence: 1 };
const merge = { ...model, kind: 'merge' };
const close = { ...merge, kind: 'close' };
async function setup(number = 17) {
  let row;
  const f = {
    pr: structuredClone(completed),
    issue: { ...issue, state: 'closed', state_reason: 'completed' },
    tip: merged,
  };
  const api = {
    repo: state.repo,
    head: async () => f.tip,
    list: async (p) => (p.startsWith('/pulls?') ? [f.pr] : row ? [structuredClone(row)] : []),
    call: async (p, m, payload) => {
      if (p === '/pulls/18') return f.pr;
      if (p === '/issues/17') return f.issue;
      if (!m) return structuredClone(row);
      if (f.fail) throw Error('lost');
      row = { id: 1, user: { login: 'github-actions[bot]' }, body: payload.body };
      if (f.lost) throw Error('lost');
      return structuredClone(row);
    },
  };
  f.open = () => new CheckpointJournal(api, number, key);
  const checked = proof(state.base, state.head);
  f.s = {
    ...state,
    validated: checked,
    reviewed: checked,
    issue: number,
    pullNumber: 18,
    policy: rt.policySHA,
  };
  f.j = f.open();
  await f.j.save(f.s);
  f.reload = async () => {
    f.j = f.open();
    return f.j.load();
  };
  return f;
}
test('한 이슈의 모든 쓰기를 직렬화하고 다른 이슈는 독립적으로 실행한다', async () => {
  const flow = parse(readFileSync('templates/ai-development.yml', 'utf8'));
  assert.deepEqual(flow.concurrency, {
    group: 'ai-issue-${{ github.event.issue.number || inputs.issue }}',
    queue: 'max',
  });
  const f = await setup(),
    other = await setup(19),
    second = f.open();
  await second.load();
  let calls = 0;
  const run = async () => ++calls;
  const result = await f.j.perform(rt, model, async () => {
    await assert.rejects(second.perform(rt, model, run), { code: 'writer_busy' });
    await assert.rejects(second.save(f.s), { code: 'writer_busy' });
    await other.j.perform(rt, model, run);
    return run();
  });
  assert.equal(result.value, 2);
  await assert.rejects(second.perform(rt, model, run), { code: 'stale_state' });
  await f.reload();
  await f.j.perform(rt, { ...model, sequence: 2 }, run);
  assert.equal((await f.j.perform(rt, model, run)).status, 'duplicate');
  assert.equal(calls, 3);
  assert.equal((await f.reload()).usage.requests, 3);
});
test('예약 저장 전 중단과 모델 응답·결과 저장 유실을 구분한다', async () => {
  for (const mode of ['before', 'response', 'save']) {
    const f = await setup();
    let calls = 0;
    f.fail = mode === 'before';
    await assert.rejects(
      f.j.perform(rt, model, async () => {
        calls++;
        if (mode === 'response') throw Error('private');
        f.fail = true;
        return 'private';
      }),
    );
    f.fail = false;
    const c = await f.reload();
    assert.equal(c.usage.requests, mode === 'before' ? 1 : 2);
    assert.equal(calls, mode === 'before' ? 0 : 1);
    assert.ok(!JSON.stringify(c).includes('private'));
    if (mode === 'before') continue;
    await assert.rejects(f.j.save({ ...f.s, counts: c.usage }), { code: 'checkpoint_conflict' });
    await assert.rejects(
      f.j.perform(rt, { ...model, sequence: 2 }, async () => calls++),
      { code: 'uncertain' },
    );
    assert.equal(calls, 1);
  }
});
test('머지 응답·종료 결과 저장 유실 뒤 GitHub 사실만 대조한다', async () => {
  const f = await setup();
  let writes = 0;
  f.lost = true;
  await f.j.perform(rt, merge, async () => {
    writes++;
    throw Error('lost');
  });
  assert.equal((await f.reload()).evidence.mergedSha, merged);
  await assert.rejects(
    f.j.perform(rt, close, async () => {
      writes++;
      f.fail = true;
    }),
  );
  f.fail = false;
  await f.reload();
  f.issue.state_reason = 'not_planned';
  await assert.rejects(f.j.recover(rt), { code: 'uncertain' });
  f.issue.state_reason = 'completed';
  await f.j.recover(rt);
  await f.reload();
  for (const action of [merge, close])
    assert.equal((await f.j.perform(rt, action, async () => writes++)).status, 'duplicate');
  assert.equal(writes, 2);
});
test('잘못된 정책·대상과 미확정 머지를 거부한다', async () => {
  const f = await setup();
  let calls = 0;
  const run = async () => calls++;
  await assert.rejects(f.j.perform({ ...rt, policySHA: hash('other') }, merge, run));
  await assert.rejects(f.j.perform(rt, { ...merge, sha: merged }, run));
  f.pr = ready;
  await assert.rejects(f.j.perform(rt, merge, run), { code: 'uncertain' });
  await f.reload();
  f.pr = { ...completed, number: 20 };
  await assert.rejects(f.j.recover(rt), { code: 'uncertain' });
  f.pr = completed;
  f.tip = null;
  await assert.rejects(f.j.recover(rt), { code: 'uncertain' });
  assert.equal(calls, 1);
});

test('게시·PR 생성·준비 결과는 실제 브랜치와 같은 저장소의 PR에서 확인한다', async () => {
  const f = await setup();
  const commit = 'd'.repeat(40);
  await f.j.save({ ...f.s, pullNumber: undefined });
  const push = { kind: 'push', sha: commit, previous: state.head, base: state.base, sequence: 1 };
  await assert.rejects(
    f.j.perform(rt, push, async () => {}),
    { code: 'uncertain' },
  );
  f.tip = commit;
  await f.j.recover(rt);
  const saved = await f.reload();
  assert.equal(saved.evidence.head, commit);
  assert.equal(saved.evidence.reviewed, undefined);
  f.pr = { ...ready, head: { ...ready.head, sha: commit }, draft: true };
  await f.j.perform(rt, { kind: 'pr', sha: commit, sequence: 1 }, async () => {});
  const created = await f.reload();
  assert.equal(created.evidence.pullNumber, 18);
  const action = { kind: 'ready', sha: commit, sequence: 1 };
  await assert.rejects(
    f.j.perform(rt, action, async () => {}),
    { code: 'checkpoint_invalid' },
  );
  await f.j.save({
    ...f.s,
    head: commit,
    validated: proof(state.base, commit),
    reviewed: proof(state.base, commit),
    counts: created.usage,
  });
  await assert.rejects(
    f.j.perform(rt, action, async () => {}),
    { code: 'uncertain' },
  );
  f.pr.draft = false;
  await f.j.recover(rt);
  assert.equal((await f.reload()).execution.receipts.length, 3);
});
test('예약 직후 요청 전 중단은 사용 여부 미확정이며 자동 재청구하지 않는다', async () => {
  const f = await setup();
  let calls = 0;
  await assert.rejects(
    f.j.perform(rt, model, async () => {
      throw Error('before transport');
    }),
    { code: 'uncertain' },
  );
  const saved = await f.reload();
  assert.equal(saved.execution.reservation.kind, 'develop');
  assert.equal(saved.usage.requests, 2);
  await assert.rejects(f.j.recover(rt), { code: 'uncertain' });
  await assert.rejects(
    f.j.perform(rt, model, async () => calls++),
    { code: 'uncertain' },
  );
  assert.equal(calls, 0);
});
test('모델 미확정은 사람 확인을 표시하고 승인된 해당 예약만 포기한다', async () => {
  const f = await setup();
  await assert.rejects(
    f.j.perform(rt, model, async () => {
      throw Error('private');
    }),
  );
  const held = await f.reload();
  assert.equal(held.execution.status, 'needs_human');
  assert.equal(held.execution.reasonCode, 'operation_uncertain');
  assert.ok(!f.j.last.includes('private'));
  const id = held.execution.reservation.id;
  f.j.api.writer = async (login) => login === 'writer';
  await assert.rejects(f.j.abandon(rt, id, 'reader'));
  await assert.rejects(f.j.abandon(rt, hash('wrong'), 'writer'));
  await f.j.abandon(rt, id, 'writer');
  const c = await f.reload();
  assert.equal(c.execution.reservation, undefined);
  assert.equal(c.execution.status, 'needs_human');
  assert.equal(c.usage.requests, 2);
  assert.equal((await f.j.perform(rt, model, async () => assert.fail())).status, 'duplicate');
});
test('쓰기 결과 불명 시 적용된 머지를 포기하지 않고 실제 결과로 복구한다', async () => {
  const f = await setup();
  f.pr = ready;
  await assert.rejects(f.j.perform(rt, merge, async () => {}));
  const c = await f.reload();
  assert.equal(c.execution.status, 'needs_human');
  f.j.api.writer = async () => true;
  f.pr = completed;
  await assert.rejects(f.j.abandon(rt, c.execution.reservation.id, 'writer'));
  await f.j.recover(rt);
  assert.equal((await f.reload()).evidence.mergedSha, merged);
});
