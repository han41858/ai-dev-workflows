import { readFileSync, existsSync } from 'node:fs';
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
function repeat(t, verdict = 'minor', limit = 2) {
  const f = setup(t);
  let dev = 0,
    rev = 0;
  const path = 'src/sum.mjs';
  f.local.respond = (isDev, r) => {
    if (!isDev) {
      if (++rev > limit) return r;
      return {
        ...r,
        status: 'changes_requested',
        verdict,
        ...(verdict === 'major'
          ? { summary: '[design] 부분 수정으로 두 요구를 함께 보장할 수 없음' }
          : {}),
        findings: [
          {
            level: 'blocker',
            path,
            line: 2,
            defect: '숫자 변환 누락',
            impact: '오류',
            fix: '변환 추가',
            evidence: '타입',
          },
        ],
      };
    }
    if (++dev === 1) return r;
    return {
      ...r,
      edits: [
        {
          path,
          before: dev === 2 ? 'a - b;' : verdict === 'major' ? 'a + b;' : 'Number(a) - b;',
          after:
            dev === 2
              ? 'Number(a) - b;'
              : (verdict === 'major' ? 'a + b;\nexport const subtract = (a,b) => ' : '') +
                'Number(a) - Number(b);',
        },
      ],
    };
  };
  return f;
}
test('같은 차단 근거 반복 시 1회 인계하고 Astra가 다시 검사', async (t) => {
  const f = repeat(t);
  await f.run();
  const c = await f.read();
  assert.deepEqual(f.models(), [sol, terra, luna, terra, terra, astra]);
  assert.equal(c.execution.escalation.reason, 'repeated_review');
  assert.equal(c.execution.escalation.requests, 4);
  assert.equal(c.usage.repairs, 2);
  assert.ok(c.evidence.reviewed);
});
for (const [detail, profile, requests, again, recovers, repairs] of [
  ['insufficient_evidence', 'adaptive', 20, false, true],
  ['insufficient_evidence', 'adaptive', 4, false, false],
  ['insufficient_evidence', 'adaptive', 20, false, false, 1],
  ['insufficient_evidence', 'adaptive', 20, true, false],
  ['human_decision', 'adaptive', 20, false, false],
  ['edit_scope', 'adaptive', 20, false, false],
  ['insufficient_evidence', 'fast', 20, false, false],
]) {
  test(`리뷰 반영 보류 후 인계 ${detail}/${profile}/${requests}/${again}/${repairs ?? 'default'}`, async (t) => {
    const f = repeat(t, 'minor', 1);
    f.rt.config.modelProfile = profile;
    f.rt.config.limits.requests = requests;
    if (repairs !== undefined) f.rt.config.limits.repairs = repairs;
    const respond = f.local.respond;
    let dev = 0;
    f.local.respond = (isDev, result) => {
      if (!isDev || ++dev === 1) return respond(isDev, result);
      if (dev === 2 || again) {
        return {
          ...result,
          status: 'needs_human',
          reasonDetailCode: detail,
          summary: '확인 필요',
          edits: [],
        };
      }
      return {
        ...result,
        edits: [{ path: 'src/sum.mjs', before: 'a - b;', after: 'Number(a) - b;' }],
      };
    };
    await f.run();
    const c = await f.read();
    const switched = recovers || again;
    assert.deepEqual(f.models(), [
      sol,
      terra,
      luna,
      ...(switched ? [terra] : []),
      ...(recovers ? [astra] : []),
    ]);
    assert.equal(c.execution.escalation?.reason, switched ? 'revision_evidence_hold' : undefined);
    assert.equal(c.usage.repairs, switched ? 2 : 1);
    if (recovers) {
      assert.ok(c.evidence.reviewed);
      assert.equal(f.local.git('rev-parse', c.evidence.head + '^'), c.execution.escalation.head);
    } else {
      assert.equal(c.execution.reasonCode, 'developer_blocked');
      assert.equal(c.execution.reasonDetailCode, detail);
      assert.ok(!c.evidence.reviewed);
    }
  });
}
test('최소 독립 리뷰 여력 미달이면 전환 전 중단', async (t) => {
  const f = repeat(t);
  f.rt.config.limits.requests = 5;
  await f.run();
  const c = await f.read();
  assert.equal(f.sent.length, 4);
  assert.equal(c.execution.escalation, undefined);
  assert.equal(c.usage.repairs, 1);
  assert.ok(!c.evidence.reviewed);
});
test('상향 뒤 반복하면 추가 전환 없이 보류', async (t) => {
  const f = repeat(t, 'minor', 3);
  await f.run();
  const c = await f.read();
  assert.equal(f.sent.length, 6);
  assert.equal(c.execution.escalation.requests, 4);
  assert.ok(!c.evidence.reviewed);
});
test('동일 편집과 진단이 함께 반복될 때만 검사 보완을 상향', async (t) => {
  const f = setup(t);
  let failures = 0;
  f.hooks.runner = (dir, img, stage) =>
    stage.name === 'test' &&
    readFileSync(dir + '/src/sum.mjs', 'utf8').includes('subtract') &&
    failures++ < 2
      ? { ok: false, diagnosis: 'TS2322', hasDiagnosticCode: true }
      : { ok: true };
  await f.run();
  assert.deepEqual(f.models(), [sol, sol, terra, astra]);
  assert.equal((await f.read()).execution.escalation.reason, 'repeated_validation');
});
test('중대 차단 반복 시 원본으로 독립 재개발하고 기존 HEAD를 부모로 유지', async (t) => {
  const f = repeat(t, 'major');
  await f.run();
  const c = await f.read();
  assert.deepEqual(f.models(), [sol, terra, luna, terra, terra, astra]);
  assert.equal(c.execution.escalation.mode, 'rebuild');
  assert.equal(f.local.git('rev-parse', c.evidence.head + '^'), c.execution.escalation.head);
  assert.ok(c.evidence.reviewed);
  const body = JSON.stringify(f.sent[4]);
  assert.match(body, /repeated_design/);
  assert.match(body, /숫자 변환 누락/);
  assert.doesNotMatch(body, /Number\(a\) - b/);
});
test('이전 공개 테스트를 깨는 수정이 반복되면 실패 편집 없이 원본부터 다시 검사', async (t) => {
  const f = repeat(t, 'minor', 1);
  const respond = f.local.respond;
  let dev = 0;
  f.rt.config.limits.repairs = 5;
  f.rt.config.limits.stageRepairs = 3;
  f.local.respond = (isDev, r, ...rest) => {
    if (!isDev) return respond(isDev, r, ...rest);
    if (++dev === 1)
      return {
        ...r,
        edits: [...r.edits, { path: 'test/public.test.mjs', before: null, after: '// old' }],
      };
    if (dev === 4)
      return {
        ...r,
        edits: [
          {
            path: 'src/sum.mjs',
            before: 'a + b;',
            after: 'a + b;\nexport const subtract = (a,b) => Number(a)-b;',
          },
        ],
      };
    return {
      ...r,
      edits: [
        { path: 'src/sum.mjs', before: 'a - b;', after: 'a - b; // faulty' },
        { path: 'test/public.test.mjs', before: '// old', after: '// weakened' },
      ],
    };
  };
  let replayed = false;
  f.hooks.runner = (dir, img, stage) => {
    if (
      stage.name === 'test' &&
      existsSync(dir + '/test/public.test.mjs') &&
      readFileSync(dir + '/test/public.test.mjs', 'utf8') === '// old'
    ) {
      if (dev === 4) replayed = true;
      if (readFileSync(dir + '/src/sum.mjs', 'utf8').includes('faulty'))
        return { ok: false, diagnosis: 'hidden' };
    }
    return { ok: true };
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.escalation?.reason, 'repeated_regression');
  assert.ok(replayed && c.evidence.reviewed);
  assert.doesNotMatch(JSON.stringify(f.sent.at(-2)), /faulty|weakened/);
});
import { aggregateAdaptive, adaptiveSummary } from '../src/model/adaptive-metrics.ts';
test('전환 전후 사용량과 복구 성과는 승인당 최신 기록만 집계', async (t) => {
  const f = repeat(t);
  const call = f.hooks.request;
  f.hooks.request = async (...args) =>
    Response.json({
      ...(await (await call(...args)).json()),
      usage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 10, cache_write_tokens: 0 },
        output_tokens: 20,
      },
    });
  await f.run();
  const c = await f.read();
  assert.match(f.local.comment.body, /결함 잔존율 미측정/);
  assert.ok(
    f.local.comment.body.includes(adaptiveSummary(c.approval.models, c.execution, c.usage)),
  );
  const make = (issue, status, mode) => ({
    ...c,
    request: { ...c.request, issue },
    execution: {
      ...c.execution,
      status,
      escalation: mode ? { ...c.execution.escalation, mode } : undefined,
    },
  });
  const done = make(7, 'completed', 'handoff');
  done.execution.updatedAt = '2099-01-01T00:00:00.000Z';
  const a = aggregateAdaptive([
    done,
    c,
    done,
    make(8, 'failed', 'rebuild'),
    make(9, 'needs_human', 'handoff'),
  ]);
  assert.equal(a.jobs, 3);
  assert.equal(a.recovery, 1 / 3);
  assert.equal(a.handoff.success, 1);
  assert.equal(a.handoff.held, 1);
  assert.equal(a.rebuild.failed, 1);
  assert.equal(a.basic.requests, 12);
  assert.ok(a.basic.elapsedMs >= 0);
  assert.ok(a.handoff.elapsedMs > 0);
  assert.equal(a.handoff.input, 400);
  assert.equal(a.handoff.read, 40);
  assert.equal(a.handoff.output, 80);
  assert.equal(a.costPerSuccess, (3 * (7811 + 17145)) / 1e7);
  assert.equal(aggregateAdaptive([]).baseSuccess, undefined);
});
test('미확인 요청과 재개 중인 작업은 무료 또는 성공으로 집계하지 않는다', async (t) => {
  const f = setup(t);
  await f.run();
  const c = await f.read();
  assert.equal(aggregateAdaptive([c]).pending, 1);
  c.execution.status = 'completed';
  const a = aggregateAdaptive([c]);
  assert.equal(a.baseSuccess, 1);
  assert.equal(a.costPerSuccess, undefined);
  assert.equal(a.basic.priced, 0);
  assert.equal(a.recovery, undefined);
});
test('상향 후 CI 보완 재개는 같은 PR에서 Terra와 Astra를 유지하고 최종 CI 뒤 한 번만 완료', async (t) => {
  const f = repeat(t);
  f.rt.config.limits.repairs = 6;
  await f.run();
  const before = await f.read();
  f.local.ci = 'fail';
  await f.run('followup');
  assert.equal(f.local.mergeCount, 0);
  f.local.respond = (dev, r) => {
    if (!dev) {
      f.local.ci = 'pass';
      return r;
    }
    return {
      ...r,
      edits: [
        {
          path: 'src/sum.mjs',
          before: 'Number(a) - Number(b);',
          after: 'Number(a) - Number(b); // CI',
        },
      ],
    };
  };
  const d = await f.run('issue', {
    resume: true,
    actor: 'maintainer',
    ciAttempt: '91/1',
    runId: 124,
    note: '호환 조건 확인',
  });
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual(f.models().slice(6), [terra, astra]);
  const after = await f.read();
  assert.deepEqual(after.execution.escalation, before.execution.escalation);
  assert.notEqual(after.evidence.head, before.evidence.head);
  assert.equal(after.evidence.validated, after.evidence.reviewed);
  await f.run('merge', { runId: 125 });
  await f.run('followup', { runId: 126 });
  assert.equal(f.local.prCount, 1);
  assert.equal(f.local.mergeCount, 1);
  assert.equal(aggregateAdaptive([before, after, await f.read()]).recovery, 1);
});
test('major 단독으로 설계 실패를 추정하지 않고 부분 결함은 인계', async (t) => {
  const f = repeat(t);
  const respond = f.local.respond;
  f.local.respond = (dev, r, ...rest) => {
    const result = respond(dev, r, ...rest);
    return result.status === 'changes_requested' ? { ...result, verdict: 'major' } : result;
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.escalation.mode, 'handoff');
  assert.match(JSON.stringify(f.sent[4]), /Number\(a\) - b/);
  assert.ok(c.evidence.reviewed);
});
test('별개 결함으로 진전하면 기본 전략으로 계속 보완', async (t) => {
  const f = repeat(t);
  const respond = f.local.respond;
  let reviews = 0;
  f.local.respond = (dev, r, ...rest) => {
    const result = respond(dev, r, ...rest);
    if (!dev && ++reviews === 2)
      Object.assign(result.findings[0], {
        defect: '다른 입력 누락',
        evidence: '별개 조건',
        fix: '우항 변환',
      });
    return result;
  };
  await f.run();
  assert.deepEqual(f.models(), [sol, terra, luna, terra, luna, terra]);
  assert.equal((await f.read()).execution.escalation, undefined);
});
test('응답 시간 초과 예약은 미상 비용으로 보존하고 전환하지 않는다', async (t) => {
  const f = setup(t);
  f.hooks.request = async () => {
    throw new DOMException('timeout', 'TimeoutError');
  };
  await f.run();
  const c = await f.read();
  const a = aggregateAdaptive([c, c]);
  assert.ok(a.basic.requests > 0);
  assert.equal(a.basic.priced, 0);
  assert.equal(a.switched, 0);
  assert.equal(a.costPerSuccess, undefined);
  assert.match(f.local.comment.body, /추정 미상/);
});
