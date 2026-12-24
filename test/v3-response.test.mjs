import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { fixture } from './v3-fixture.mjs';

for (const kind of ['develop', 'review'])
  test(kind + ' 응답 수신 뒤 판정 저장 전에 중단해도 새 실행은 재호출하지 않는다', async (t) => {
    const f = fixture(t);
    f.local.respond = (dev, result) =>
      dev
        ? result
        : { ...result, status: 'needs_human', verdict: 'hold', reasonDetailCode: 'human_decision' };
    const api = f.rt.repo,
      { call, list } = api,
      old = CheckpointJournal.prototype.endModel;
    const count = kind === 'develop' ? 1 : 2;
    t.mock.method(CheckpointJournal.prototype, 'endModel', async function (...args) {
      await old.apply(this, args);
      if (f.local.modelCalls === count) {
        api.call = api.list = async () => {
          throw Error('offline');
        };
        throw Error('offline');
      }
    });
    await assert.rejects(f.run(), /offline/);
    api.call = call;
    api.list = list;
    f.local.respond = undefined;
    const c = await f.read();
    assert.equal(c.execution.reservation?.kind, kind);
    assert.equal(c.usage.requests, count);
    assert.equal(c.evidence.reviewed, undefined);
    await assert.rejects(f.run('issue', { runId: 124 }), { code: 'uncertain' });
    const held = await f.read();
    assert.equal(held.execution.reasonCode, 'operation_uncertain');
    assert.equal(held.execution.reservation.id, c.execution.reservation.id);
    assert.match(f.local.comment.body.split('<!--')[0], new RegExp(held.execution.reservation.id));
    for (const stage of ['issue', 'merge', 'followup'])
      assert.equal((await f.run(stage, { runId: 125 })).reason, 'operation_uncertain');
    assert.equal(f.local.mergeCount, 0);
    assert.equal(f.local.modelCalls, count);
  });
test('미확정 머지 예약은 댓글에 전체 ID가 보이고 포기하면 안내가 사라진다', async (t) => {
  const f = fixture(t),
    pub = f.rt.pub,
    orig = pub.call;
  await f.run();
  pub.call = async function (p, ...args) {
    if (p.endsWith('/merge')) throw Error('rejected');
    return orig.call(this, p, ...args);
  };
  await assert.rejects(f.run('merge'), { code: 'uncertain' });
  pub.call = orig;
  const c = await f.read(),
    id = c.execution.reservation.id;
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.ok(f.local.comment.body.split('<!--')[0].includes(id));
  await f.run('issue', { resume: true, actor: 'maintainer', abandon: id, runId: 124 });
  assert.ok(!f.local.comment.body.split('<!--')[0].includes(id));
  assert.equal(f.local.mergeCount, 0);
});

for (const exhausted of [false, true])
  test(
    '리뷰 예약 포기 뒤 같은 후보를 명시적으로 재검토 · ' +
      (exhausted ? '기본 시도 소진' : '잔여 시도'),
    async (t) => {
      const f = fixture(t);
      if (exhausted) f.rt.config.limits.attempts = 1;
      const request = f.hooks.request;
      f.hooks.request = async (...args) => {
        if (f.local.modelCalls === 1) throw Error('offline');
        return request(...args);
      };
      await f.run();
      f.hooks.request = request;
      const held = await f.read();
      assert.equal(held.execution.reservation.kind, 'review');
      const manual = { resume: true, actor: 'maintainer', runId: 125 };
      await f.run('issue', { ...manual, runId: 124, abandon: held.execution.reservation.id });
      assert.equal((await f.read()).usage.requests, 2);
      assert.equal((await f.run('issue', { runId: 125 })).reason, 'resume_required');
      assert.equal(
        (await f.run('issue', { ...manual, actor: 'reader' })).reason,
        'manual_authority',
      );
      assert.equal(
        (await f.run('issue', { ...manual, reviewHead: 'f'.repeat(40) })).reason,
        'review_candidate',
      );
      if (exhausted) {
        assert.equal((await f.run('issue', manual)).reason, 'resume_required');
        assert.ok(f.local.comment.body.includes('review_head'));
        manual.reviewHead = held.evidence.head;
      }
      assert.equal((await f.run('issue', manual)).action, 'queue_merge');
      const saved = await f.read();
      assert.equal(saved.evidence.head, held.evidence.head);
      assert.equal(saved.evidence.reviewed, held.evidence.validated);
      assert.equal(saved.usage.requests, 3);
      assert.equal(saved.usage.manual_review ?? 0, Number(exhausted));
      assert.equal((await f.run('issue', { runId: 126 })).action, 'queue_merge');
      assert.equal((await f.read()).usage.requests, 3);
    },
  );
