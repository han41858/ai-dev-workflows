import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { Halt, proof } from '../src/policy.ts';
import { readConfig } from './fixtures.mjs';
import { fixture } from './v3-fixture.mjs';
test('이슈에서 검증과 독립 리뷰를 마친 뒤 차례에서 조건부 머지만 하고 종료는 이슈에서 수행한다', async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).action, 'queue_merge');
  const c = await f.read();
  assert.equal(c.evidence.reviewed, c.evidence.validated);
  assert.equal(c.usage.requests, 2);
  assert.equal(f.local.modelCalls, 2);
  await f.run('merge');
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 0);
  await f.run('followup');
  assert.equal(f.local.closeCount, 1);
  assert.equal((await f.read()).execution.status, 'completed');
  await f.run();
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  assert.equal(f.local.modelCalls, 2);
});
for (const [scenario, reason, retries, detail] of [
  ['fresh', undefined, 0],
  ['stale_then_fresh', undefined, 1],
  ['stale', 'pr_changed', 2, 'head'],
  ['remote_changed', 'head_changed', 1],
  ['base_changed', 'base_moved', 1],
  ['approval_removed', 'stopped', 1],
  ['closed', 'pr_changed', 0, 'state'],
  ['third_head', 'pr_changed', 0, 'head'],
  ['other_branch', 'pr_changed', 0, 'head_branch'],
  ['other_base', 'pr_changed', 0, 'base_branch'],
  ['other_repo', 'pr_changed', 0, 'head_repository'],
  ['other_number', 'api_contract', 0, 'number'],
  ['missing_marker', 'pr_changed', 0, 'marker'],
  ['malformed', 'api_contract', 0, 'response'],
  ['api_error', 'github_503', 1],
  ['timeout', 'pr_changed', 1],
]) {
  test('확정된 푸시 뒤 PR 조회: ' + scenario, async (t) => {
    const f = fixture(t);
    await f.run();
    const old = await f.read();
    const previous = old.evidence.head;
    assert.equal(old.evidence.reviewed, old.evidence.validated);
    f.local.advance();
    const api = f.rt.repo;
    const base = await api.head(f.rt.config.base);
    const call = api.call;
    const head = api.head;
    const branch = 'ai/issue-7';
    const third = await head(f.rt.config.base);
    let postPushReads = 0;
    api.head = async (ref) => {
      if (postPushReads && scenario === 'remote_changed' && ref === branch) return third;
      if (postPushReads && scenario === 'base_changed' && ref === f.rt.config.base)
        return old.evidence.base;
      return head(ref);
    };
    api.call = async (path, ...args) => {
      const pr = await call(path, ...args);
      if (path !== '/pulls/8' || pr.head.sha === previous) return pr;
      postPushReads++;
      if (scenario === 'api_error' && postPushReads === 2) throw new Halt('github_503', 'mock');
      if (scenario === 'timeout' && postPushReads === 2) return new Promise(() => {});
      if (scenario === 'fresh' || (scenario === 'stale_then_fresh' && postPushReads > 1)) return pr;
      pr.head.sha = previous;
      if (scenario === 'approval_removed') f.local.issue.labels.length = 0;
      if (scenario === 'closed') pr.state = 'closed';
      if (scenario === 'third_head') pr.head.sha = third;
      if (scenario === 'other_branch') pr.head.ref = 'another-branch';
      if (scenario === 'other_base') pr.base.ref = 'another-base';
      if (scenario === 'other_repo') pr.head.repo.full_name = 'another/repository';
      if (scenario === 'other_number') pr.number++;
      if (scenario === 'missing_marker') pr.body = 'unrelated';
      if (scenario === 'malformed') pr.draft = 'invalid';
      return pr;
    };
    const request = f.hooks.request;
    f.hooks.request = async (...args) => {
      const during = await f.read();
      assert.notEqual(during.evidence.head, previous);
      assert.equal(during.evidence.validated, proof(base, during.evidence.head));
      assert.equal(during.evidence.reviewed, undefined);
      return request(...args);
    };
    const logs = t.mock.method(console, 'error', () => {});
    const decision = await f.run('followup');
    const next = await f.read();
    assert.notEqual(next.evidence.head, previous);
    assert.equal(next.evidence.head, await head(branch));
    assert.equal(next.evidence.base, base);
    assert.equal(next.evidence.pullNumber, old.evidence.pullNumber);
    assert.equal(next.evidence.validated, proof(base, next.evidence.head));
    assert.equal(next.usage.write_push, old.usage.write_push + 1);
    assert.equal(next.usage.write_ready, old.usage.write_ready);
    assert.equal(next.execution.pending, undefined);
    assert.equal(next.execution.reservation, undefined);
    assert.equal(f.local.prCount, 1);
    assert.equal(f.local.mergeCount, 0);
    assert.equal(f.local.modelCalls, reason ? 2 : 3);
    if (reason) {
      assert.equal(decision.reason, reason);
      assert.equal(next.execution.reasonCode, reason);
      assert.equal(next.execution.status, reason === 'stopped' ? 'stopped' : 'needs_human');
      assert.equal(next.evidence.reviewed, undefined);
    } else {
      assert.equal(decision.action, 'queue_merge');
      assert.equal(next.execution.status, 'waiting_merge');
      assert.equal(next.evidence.reviewed, next.evidence.validated);
    }
    const events = logs.mock.calls
      .map(({ arguments: args }) => args[0])
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line));
    const publication = events.filter(({ event }) => event === 'pr_publication');
    assert.equal(publication.filter(({ result }) => result === 'retry').length, retries);
    assert.equal(publication.at(-1)?.result, reason ? 'held' : retries ? 'recovered' : undefined);
    if (scenario === 'timeout') assert.equal(publication.at(-1).code, 'deadline');
    if (detail)
      assert.ok(events.some(({ event, code }) => event === 'pr_mismatch' && code === detail));
    assert.ok(!JSON.stringify(publication).includes(previous));
  });
}

test('기준 변경은 차례를 반환하고 갱신·재검증은 다른 이슈의 머지를 막지 않는다', async (t) => {
  const a = fixture(t),
    b = fixture(t, 'automatic', 17);
  await a.run();
  await b.run();
  const old = await a.read();
  a.local.advance();
  assert.equal((await a.run('merge')).action, 'release');
  assert.equal(a.local.modelCalls, 2);
  const request = a.hooks.request;
  a.hooks.request = async (...args) => {
    const c = await a.read();
    assert.equal(c.evidence.reviewed, undefined);
    assert.notEqual(c.evidence.validated, old.evidence.validated);
    await b.run('merge');
    assert.equal(b.local.mergeCount, 1);
    return request(...args);
  };
  await a.run('followup');
  const next = await a.read();
  assert.equal(next.usage.base_refresh, 1);
  assert.equal(next.evidence.reviewed, next.evidence.validated);
  assert.equal(a.local.mergeCount, 0);
  assert.equal(b.local.mergeCount, 1);
  a.hooks.request = request;
  a.local.git('commit', '-qm', 'again', '--allow-empty');
  await a.run('followup');
  a.local.git('commit', '-qm', 'again', '--allow-empty');
  assert.equal((await a.run('followup')).reason, 'budget_exhausted');
});
test('기준 갱신 중 ui-test 실패는 최종 공개 코드에서만 정규화한다', async (t) => {
  const config = JSON.parse(readConfig('automatic'));
  config.checks[0].name = 'ui-test';
  const f = fixture(t, 'automatic', 7, JSON.stringify(config));
  let failNextCandidate = true;
  f.hooks.runner = (dir, _image, stage) => {
    if (
      failNextCandidate &&
      stage.name === 'ui-test' &&
      readFileSync(join(dir, 'src/sum.mjs'), 'utf8').includes('export const subtract')
    ) {
      failNextCandidate = false;
      return { ok: false, ms: 1, diagnosis: 'ui-test exit 1' };
    }
    return { ok: true, ms: 1 };
  };
  assert.equal((await f.run()).action, 'queue_merge');
  const before = await f.read();
  assert.equal(before.usage['check_ui-test'], 1);
  assert.equal(before.usage.repairs, 1);

  f.local.advance();
  failNextCandidate = true;
  const decision = await f.run('followup');
  assert.equal(decision.action, 'human');
  assert.equal(decision.reason, 'check_ui-test');
  const raw = f.local.comment.body.match(/-ai-state:([^ ]+) -->/)[1];
  const { common } = JSON.parse(Buffer.from(raw, 'base64').toString());
  assert.equal(common.reasonCode, 'check_ui_test');

  const stopped = await f.read();
  assert.equal(stopped.execution.status, 'needs_human');
  assert.equal(stopped.execution.reasonCode, 'check_ui-test');
  assert.equal(stopped.usage['check_ui-test'], before.usage['check_ui-test']);
  assert.equal(stopped.usage.repairs, before.usage.repairs);
  assert.equal(stopped.evidence.head, before.evidence.head);
  await f.run('followup');
  assert.equal((await f.read()).usage.base_refresh, stopped.usage.base_refresh);
  assert.equal(f.local.mergeCount, 0);
});

test('기준 충돌은 한정된 경로만 보고하고 검증된 후보를 덮어쓰지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  const original = await f.read();
  writeFileSync(join(f.local.dir, 'src/sum.mjs'), 'export const upstream = true;\n');
  f.local.git('add', 'src/sum.mjs');
  f.local.git('commit', '-qm', 'upstream');
  const nextBase = f.local.git('rev-parse', 'HEAD');
  const logs = t.mock.method(console, 'error', () => {});
  assert.equal((await f.run('followup')).reason, 'base_conflict');
  const event = logs.mock.calls
    .map(({ arguments: args }) => JSON.parse(args[0]))
    .find((row) => row.event === 'base_conflict');
  assert.deepEqual(event.files, ['src/sum.mjs']);
  assert.equal(event.previousBase, original.evidence.base);
  assert.equal(event.nextBase, nextBase);
  const result = await f.read();
  assert.equal(result.evidence.head, original.evidence.head);
  assert.equal(result.execution.status, 'needs_human');
  assert.equal(f.local.modelCalls, 2);
  assert.equal(f.local.mergeCount, 0);
});

test('차례 직전 보류·필수 검사 실패·보호 설정 변경을 재확인한다', async (t) => {
  const f = fixture(t);
  await f.run();
  for (const label of ['ai:stop', 'ai:manual-merge', 'preview']) {
    f.local.issue.labels.push({ name: label });
    await f.run('merge');
    f.local.issue.labels.pop();
  }
  f.local.ci = 'fail';
  await f.run('merge');
  f.local.ci = 'pass';
  const list = f.rt.repo.list;
  f.rt.repo.list = async (p) => (p.startsWith('/rules/') ? [] : list(p));
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  assert.equal(f.local.modelCalls, 2);
});
test('모델 응답 유실은 미확정으로 남고 다음 요청에서 자동 재호출하지 않는다', async (t) => {
  const f = fixture(t);
  let calls = 0;
  f.hooks.request = async () => {
    calls++;
    throw Error('secret');
  };
  await f.run();
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'operation_uncertain');
  assert.equal(c.usage.requests, 1);
  assert.equal(calls, 1);
});
test('기본 호출부는 변수 없이 v3만 실행하며 머지 차례에는 공급자 키를 전달하지 않는다', () => {
  const normal = readFileSync('templates/ai-development.yml', 'utf8');
  const template = parse(normal);
  assert.doesNotMatch(normal, /AI_V3_|legacy:|outputs.engine|confirm_sequence/);
  assert.equal(template.jobs.complete.if, "needs.develop.outputs.ready == 'true'");
  assert.equal(
    template.concurrency.group,
    'ai-issue-${{ github.event.issue.number || inputs.issue }}',
  );
  assert.equal(
    template.jobs.complete.concurrency.group,
    'ai-merge-${{ github.event.repository.default_branch }}',
  );
  assert.equal(template.jobs.followup.needs, 'complete');
  assert.equal(
    template.jobs.followup.if,
    "!cancelled() && (needs.complete.result == 'success' || needs.complete.result == 'failure')",
  );
  assert.equal(template.jobs.followup.concurrency, undefined);
  assert.deepEqual(
    Object.values(template.jobs).map((j) => j.steps[0].with.stage),
    ['v3-issue', 'v3-merge', 'v3-followup'],
  );
  const handoff = template.jobs.develop.steps.at(-1);
  assert.equal(handoff.name, '자동 대조 인계 수신');
  assert.ok(handoff.if.includes("github.actor == 'github-actions[bot]'"));
  assert.ok(handoff.if.includes("github.triggering_actor == 'github-actions[bot]'"));
  assert.ok(handoff.if.includes("inputs.checkpoint != ''"));
  assert.ok(handoff.if.includes("steps.develop.outputs.ready == 'true'"));
  assert.doesNotMatch(JSON.stringify(template.jobs.complete), /OPENAI_API_KEY|ANTHROPIC_API_KEY/);
});
test('승인 후 편집과 보호 경로 변경은 게시되지 않는다', async (t) => {
  const f = fixture(t);
  f.rt.repo.lastEdit = async () => '2026-02-01T00:00:00Z';
  assert.equal((await f.run()).reason, 'scope_changed');
  assert.equal(f.local.modelCalls, 0);
  f.rt.repo.lastEdit = async () => null;
  f.local.respond = (dev, result) =>
    dev
      ? { ...result, edits: [{ path: '.github/workflows/ci.yml', before: null, after: 'x' }] }
      : result;
  await f.run();
  assert.equal(f.local.prCount, 0);
  assert.equal((await f.read()).execution.status, 'needs_human');
});
test('사람 확인 요청 시 승인되지 않은 후보는 머지하지 않는다', async (t) => {
  const f = fixture(t);
  f.local.respond = (dev, result) =>
    dev
      ? result
      : { ...result, status: 'needs_human', verdict: 'hold', reasonDetailCode: 'human_decision' };
  await f.run();
  assert.equal((await f.read()).execution.reasonCode, 'review_blocked');
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  f.local.respond = undefined;
  await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 });
  assert.equal(f.local.modelCalls, 3);
  assert.equal((await f.read()).execution.status, 'waiting_merge');
});
test('머지 예약 직후 보류가 생기면 요청을 보내지 않고 미확정 예약도 남기지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  const api = f.rt.repo,
    call = api.call;
  api.call = async (path, ...args) => {
    const result = await call(path, ...args);
    if (path === '/issues/comments/1' && args[0] === 'PATCH') {
      const body = args[1].body;
      const marker = JSON.parse(
        Buffer.from(body.split('-ai-state:')[1].split(' -->')[0], 'base64').toString(),
      );
      if (marker.engine.execution.reservation?.kind === 'merge')
        f.local.issue.labels.push({ name: 'ai:manual-merge' });
    }
    return result;
  };
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  assert.equal((await f.read()).execution.reservation, undefined);
  assert.equal((await f.run('followup')).reason, 'manual_merge');
});
test('프리뷰 게시와 승인 이후 산출물이 바뀌면 같은 HEAD도 새 확인을 요구한다', async (t) => {
  const f = fixture(t);
  f.local.issue.labels.push({ name: 'preview' });
  f.events.push({ ...f.events[0], id: 2, label: { name: 'preview' } });
  f.local.artifact = 101;
  assert.equal((await f.run()).action, 'publish_preview');
  assert.match(f.local.comment.body, /artifacts\/101/);
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled', created_at: '2090-02-02T00:00:00Z' });
  assert.equal((await f.run()).action, 'queue_merge');
  f.local.artifact = 102;
  assert.equal((await f.run('merge')).action, 'release');
  await f.run('followup');
  assert.match(f.local.comment.body, /artifacts\/102/);
  assert.equal(f.local.mergeCount, 0);
});
test('머지와 이슈 종료 응답이 유실돼도 실제 기록을 확인해 한 번만 실행한다', async (t) => {
  const f = fixture(t);
  await f.run();
  const callsBeforeLoss = f.local.modelCalls;
  f.local.failAfter = 'merge';
  await f.run('merge');
  f.local.failAfter = 'close';
  await f.run('followup');
  await f.run();
  assert.equal(f.local.mergeCount, 1);
  assert.equal(f.local.closeCount, 1);
  assert.equal(f.local.modelCalls, callsBeforeLoss);
  assert.equal((await f.read()).execution.status, 'completed');
});

test('수동 머지 보류는 상태로 표시하고 권한자가 해제한 뒤에만 차례를 요청한다', async (t) => {
  const f = fixture(t, 'manual');
  assert.equal((await f.run()).reason, 'manual_merge');
  assert.equal((await f.read()).execution.reasonCode, 'manual_merge');
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled', actor: { login: 'reader' } });
  assert.equal((await f.run()).reason, 'manual_merge');
  f.events.push({ ...f.events[1], id: 4, event: 'unlabeled' });
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.modelCalls, 2);
});

test('늦은 재개가 이미 게시된 중단 기록을 덮어쓰지 않는다', async (t) => {
  const f = fixture(t);
  await f.run();
  f.local.ci = 'fail';
  await f.run();
  const before = f.local.comment.body;
  f.local.issue.labels.push({ name: 'ai:stop' });
  await f.run('issue', { runId: 124, resume: true, actor: 'maintainer' });
  assert.equal(before, f.local.comment.body);
});
test('머지 대기 중 중단은 승인자의 명시적 재개 뒤에만 기존 후보로 돌아간다', async (t) => {
  const f = fixture(t);
  await f.run();
  f.local.issue.labels.push({ name: 'ai:stop' });
  f.events.push({ ...f.events[0], id: 2, label: { name: 'ai:stop' } });
  await f.run('issue');
  assert.equal((await f.read()).execution.status, 'stopped');
  f.local.issue.labels.pop();
  f.events.push({ ...f.events[1], id: 3, event: 'unlabeled' });
  assert.equal((await f.run()).reason, 'stop_confirmation');
  assert.equal(
    (await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 })).action,
    'queue_merge',
  );
  assert.equal((await f.read()).approval.confirmedStop, 2);
  await f.run('merge', { runId: 124 });
  assert.equal(f.local.mergeCount, 1);
});

test('입력 한도와 검증된 중간 제출 범위를 상태에 남긴다', async (t) => {
  const f = fixture(t);
  f.rt.config.limits.inputBytes = 10000;
  f.local.respond = (dev) =>
    dev
      ? {
          status: 'in_progress',
          title: '',
          summary: '작성 중',
          edits: [
            { path: 'src/sum.mjs', before: 'a + b;', after: 'a + b; // ' + 'x'.repeat(20000) },
          ],
        }
      : undefined;
  assert.equal((await f.run()).reason, 'input_limit');
  const c = await f.read();
  assert.equal(c.limit.limit, 10000);
  assert.ok(c.limit.size > 10000);
  assert.deepEqual(c.limit.progress, { submissions: 1, edits: 1, paths: ['src/sum.mjs'] });
  assert.match(f.local.comment.body, /바이트 초과/);
});

test('실행기 상태 저장과 요약에 동일한 엔진 버전이 표시된다', async (t) => {
  const { EngineTrace, engineLines } = await import('../src/github/engine-trace.ts');
  const f = fixture(t);
  const trace = new EngineTrace(
    f.rt.runId,
    f.rt.attempt,
    'han41858/ai-dev-workflows',
    'a'.repeat(64),
  );
  await f.run('issue', { trace });
  const { versions } = await f.read();
  assert.equal(versions.current.sha, 'a'.repeat(64));
  assert.ok(f.local.comment.body.includes(engineLines(versions)));
  assert.ok(trace.summary().includes(engineLines(versions)));
  assert.equal(f.local.modelCalls, 2);
});
