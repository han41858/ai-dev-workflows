import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, resign } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { parsePolicy } from '../src/policy.ts';
import { profileFor, assignment, dependence, activeSteps } from '../src/model/profile.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
const sol = 'gpt-6.2-sol',
  terra = 'gpt-6.1-terra',
  luna = 'gpt-6-luna',
  astra = 'gpt-6.3-astra';
function setup(t) {
  const f = fixture(t);
  f.rt.config.modelProfile = 'adaptive';
  const sent = [];
  const call = f.hooks.request;
  f.hooks.request = async (url, o) => {
    sent.push(JSON.parse(o.body));
    return call(url, o);
  };
  return { ...f, sent, models: () => sent.map((x) => x.model) };
}
test('adaptive 승인과 실행 전략 분리, 전환 후에도 작성자 검사', () => {
  const c = parsePolicy(
    JSON.stringify({ ...JSON.parse(readConfig('automatic')), modelProfile: 'adaptive' }),
  );
  const models = profileFor(c, 'codex');
  assert.notEqual(models.id, profileFor({ modelProfile: 'fast' }, 'codex').id);
  assert.equal(profileFor(c, 'claude'), undefined);
  const s = { models, developer: 'codex', authors: ['codex:' + sol] };
  const route = () => activeSteps(models).map((step) => assignment(s, step).model);
  assert.deepEqual(route(), [sol, sol, terra, luna, sol]);
  s.escalation = { reason: 'repeated_review', mode: 'handoff' };
  assert.deepEqual(route(), [terra, terra, astra, terra, terra]);
  assert.equal(dependence(s, [sol]), 'self_review');
  assert.equal(dependence(s, [undefined]), 'model_unconfirmed');
  s.authors.push('codex:' + astra);
  assert.equal(dependence(s), 'self_review');
});
test('adaptive 기본 후보는 그대로 승인하고 승인 구성 불일치 시 재개하지 않는다', async (t) => {
  const f = setup(t);
  await f.run();
  const c = await f.read();
  assert.deepEqual(f.models(), [sol, terra]);
  assert.equal(c.approval.models.profile, 'adaptive');
  assert.equal(c.execution.escalation, undefined);
  assert.ok(c.evidence.reviewed);
  f.local.ci = 'fail';
  await f.run('followup');
  resign(f, 'a'.repeat(64));
  await f.run('issue', {
    actor: 'maintainer',
    resume: true,
    ciAttempt: '91/1',
    runId: 124,
    note: '확인',
  });
  assert.equal(f.sent.length, 2);
});
