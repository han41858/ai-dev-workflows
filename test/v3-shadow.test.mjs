import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../src/pipeline.ts';
import { decode } from '../src/github/journal.ts';
import { hash } from '../src/policy.ts';
import { relationHash } from '../src/v3/decide.ts';
import { shadow } from '../src/v3/shadow.ts';
import { project } from './fixtures.mjs';
import { config, issue, grant, base } from './reconciliation-fixtures.mjs';

function input(c = config, root = issue, events = [grant], sha = base) {
  return {
    observation: {
      kind: 'observed',
      issue: { ...root, repository_url: 'https://api.github.com/repos/' + c.repository },
      events,
      base: { name: c.base, commit: { sha }, protected: true },
      parent: null,
      parentEvents: [],
      relations: { parent: null, order: [], issues: [], pulls: [] },
      candidate: null,
    },
    config: c,
    policy: hash(JSON.stringify(c)),
    checkpoint: null,
    writers: [events[0].actor.login],
    trigger: events[0].id,
    lastEditedAt: null,
    issues: [],
    pulls: [],
    protectedChecks: true,
    owned: true,
    turn: false,
  };
}
function observed(snapshot) {
  const o = snapshot.observation;
  return {
    snapshot,
    action: 'develop',
    reason: 'approved',
    target: {
      repo: snapshot.config.repository,
      issue: o.issue.number,
      base: o.base.commit.sha,
      approval: o.events[0].id,
      developer: 'codex',
      plan: relationHash(o.relations),
    },
  };
}
for (const requests of [1, 2])
  test('v2 첫 개발 실측 · 남은 요청 ' + requests + '회와 비교 경로의 추가 동작 0회', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    rt.config.limits.requests = requests;
    local.issue.repository_url = 'https://api.github.com/repos/' + rt.config.repository;
    const facts = input(
      rt.config,
      local.issue,
      await rt.repo.list('/issues/7/events'),
      await rt.repo.head(rt.config.base),
    );
    facts.policy = rt.policySHA;
    const { snapshot, compare } = shadow(facts);
    const counts = { models: 0, writes: 0, dispatch: 0, reads: 0 };
    const { call, list } = rt.repo,
      { request } = hooks;
    rt.repo.call = async (path, method = 'GET', ...rest) => {
      if (path.endsWith('/dispatches')) counts.dispatch++;
      else if (method === 'GET') counts.reads++;
      else counts.writes++;
      return call(path, method, ...rest);
    };
    rt.repo.list = async (...args) => {
      counts.reads++;
      return list(...args);
    };
    // #71: with two requests, the intermediate submission consumes the review slot.
    if (requests === 2)
      local.respond = (dev, result) =>
        dev && local.modelCalls === 1 ? { ...result, status: 'in_progress', edits: [] } : result;
    hooks.runner = () => ({ ok: true });
    let actual;
    hooks.request = async (...args) => {
      if (++counts.models === 1) {
        const s = decode(local.comment.body, rt.config.repository, rt.issue, rt.key);
        assert.equal(s.phase, 'development');
        assert.equal(s.status, 'developing');
        assert.equal(s.plan, hash(JSON.stringify([null, [], []])));
        assert.equal(s.policy, snapshot.policy);
        actual = {
          snapshot,
          action: 'develop',
          reason: 'approved',
          target: {
            repo: s.repo,
            issue: s.issue,
            base: s.base,
            developer: s.developer,
            approval: s.approval,
            plan: relationHash(snapshot.observation.relations),
          },
        };
      }
      return request(...args);
    };
    const final = await run(rt, 'develop', hooks);
    assert.equal(final.reasonCode, 'budget_exhausted');
    assert.equal(local.prCount, 1);
    assert.equal(final.reviewed, undefined);
    assert.equal(counts.models, requests);
    assert.ok(counts.writes > 0);
    const before = { ...counts };
    const report = compare(actual);
    assert.equal(report.kind, requests === 1 ? 'review_budget' : 'match', JSON.stringify(report));
    assert.equal(report.blocked, false);
    assert.deepEqual(compare(actual), report);
    const injected = compare({ ...actual, target: { ...actual.target, approval: 99 } });
    assert.equal(injected.blocked, true);
    assert.deepEqual(injected.target, ['approval']);
    assert.deepEqual(counts, before);
  });
test('승인 확대와 대상 차이는 알려진 개선으로 처리하지 않는다', () => {
  const { snapshot, compare } = shadow(input());
  const actual = observed(snapshot);
  for (const change of [
    { action: 'hold', reason: 'unapproved' },
    { action: 'review' },
    { reason: 'manual_development' },
    ...[
      'issue',
      'approval',
      'developer',
      'head',
      'plan',
      'run',
      'attempt',
      'preview',
      'reservation',
      'base',
      'repo',
    ].map((k) => ({ target: { ...actual.target, [k]: 'private' } })),
  ]) {
    const result = compare({ ...actual, ...change });
    assert.equal(result.kind, 'expansion');
    assert.equal(result.blocked, true);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});
test('허용된 예산 차이도 대상·사유·누락 선행이 달라지면 미설명 차이다', () => {
  const x = structuredClone(input());
  x.config.limits.requests = 1;
  const { snapshot, compare } = shadow(x);
  const actual = observed(snapshot);
  for (const change of [
    { target: { ...actual.target, approval: 99 } },
    { reason: 'manual_development' },
    { missing: { issues: [9], pulls: [] } },
  ]) {
    const report = compare({ ...actual, ...change });
    assert.equal(report.kind, 'unexpected');
    assert.equal(report.blocked, true);
  }
});
test('관측값 혼용·수정·실패와 잘못된 판정은 차단하고 원문을 출력하지 않는다', () => {
  const x = input();
  x.observation.issue.body = 'private-body';
  const { snapshot, compare } = shadow(x);
  const actual = observed(snapshot);
  for (const item of [
    undefined,
    { ...actual, snapshot: shadow(x).snapshot },
    { ...actual, action: 'private-action' },
    { ...actual, reason: 'private_reason' },
    { ...actual, target: { ...actual.target, 'private-key': 'private-value' } },
  ]) {
    const report = compare(item);
    assert.equal(report.blocked, true);
    assert.doesNotMatch(JSON.stringify(report), /private|github|writer/);
  }
  snapshot.writers.pop();
  assert.equal(compare(actual).kind, 'incomparable');
  const failed = shadow({ ...x, observation: { kind: 'unavailable', code: 'private-api' } });
  const report = failed.compare({ ...actual, snapshot: failed.snapshot });
  assert.equal(report.blocked, true);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test('선행 대기는 행동과 사유가 같아도 미완료 이슈와 PR을 서로 바꾸면 차단한다', () => {
  const x = input();
  x.observation.relations.issues = [8];
  x.observation.relations.pulls = [9];
  const { snapshot, compare } = shadow(x);
  const actual = {
    ...observed(snapshot),
    action: 'wait',
    reason: 'waiting_dependency',
    missing: { issues: [8], pulls: [9] },
  };
  assert.equal(compare(actual).kind, 'match');
  const result = compare({ ...actual, missing: { issues: [9], pulls: [8] } });
  assert.equal(result.kind, 'unexpected');
  assert.equal(result.missing, true);
  assert.equal(result.blocked, true);
});
