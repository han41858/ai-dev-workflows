import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { fixture } from './v3-fixture.mjs';
import { Halt } from '../src/policy.ts';
import { boundaryHolds } from '../src/boundary.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
const modules = '/opt/deps/node_modules';
const probe = {
  kind: 'probe',
  path: 'src/sum.mjs',
  line: 2,
  requirement: '뺄셈 추가',
  entry: 'subtract',
  args: '[1,2]',
  expected: '-1',
  check: '',
};
// The adaptive profile makes an unwanted strategy change visible.
function prepare(t, boundaries, runtime) {
  const f = fixture(t);
  f.rt.config.modelProfile = 'adaptive';
  f.rt.config.boundaryChecks = true;
  if (runtime) f.rt.config.boundaryRuntime = runtime;
  f.dev = 0;
  f.reviews = 0;
  f.local.respond = (isDev, r) => (isDev ? (f.dev++, r) : (f.reviews++, { ...r, boundaries }));
  f.stages = [];
  return f;
}
const input = (dir) => JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8'));
// Every hold must leave the model untouched: no repair, no further request, no strategy change.
function untouched(f, c) {
  assert.equal(f.dev, 1);
  assert.equal(f.reviews, 1);
  assert.equal(c.usage.requests, 2);
  assert.equal(c.usage.repairs, undefined);
  assert.equal(c.usage.boundary_failures, undefined);
  assert.equal(c.execution.escalation, undefined);
  assert(!c.evidence.reviewed);
  assert.equal(c.execution.status, 'needs_human');
}

test('판정 1·2: 독립 검사 성공은 승인 절차를 계속하고 결함으로 세지 않는다', async (t) => {
  const f = prepare(t, [probe]);
  f.hooks.runner = (dir, image, stage) =>
    stage.name === 'boundary' ? { ok: true, observed: -1 } : { ok: true };
  const d = await f.run();
  const c = await f.read();
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.equal(c.usage.boundary_checks, 1);
  for (const key of ['failures', 'unsupported', 'environment', 'unclear', 'project', 'evidence'])
    assert.equal(c.usage['boundary_' + key], undefined, key);
  assert.equal(c.execution.escalation, undefined);
});
test('판정 3: 실제 결함은 보완 후 새 후보에서 다시 확인하고 리뷰와 누적 검사를 거친다', async (t) => {
  const f = prepare(t, [probe]);
  let calls = 0;
  f.local.respond = (isDev, r) => {
    if (!isDev) return (f.reviews++, { ...r, boundaries: f.reviews === 1 ? [probe] : [] });
    return ++f.dev === 1
      ? { ...r, edits: [{ ...r.edits[0], after: r.edits[0].after.replace('a - b', 'a + b') }] }
      : {
          ...r,
          edits: [
            {
              path: probe.path,
              before: 'export const subtract = (a, b) => a + b;',
              after: 'export const subtract = (a, b) => a - b;',
            },
          ],
        };
  };
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name !== 'boundary') return { ok: true };
    calls++;
    return {
      ok: true,
      observed: fs.readFileSync(join(dir, probe.path), 'utf8').includes('a - b') ? -1 : 3,
    };
  };
  const d = await f.run();
  const c = await f.read();
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual([f.dev, f.reviews], [2, 2]);
  // Found in the review, then replayed on the repaired candidate before the second review.
  assert.equal(calls, 2);
  assert.equal(c.usage.boundary_failures, 1);
  assert.equal(c.usage.repairs, 1);
  assert.equal(c.usage.boundary_unsupported, undefined);
  assert.equal(c.evidence.reviewed, c.evidence.validated);
});
test('판정 4: 기본 환경이 지원하지 않으면 승인된 대체 환경으로 확인한다', async (t) => {
  const f = prepare(t, [probe], { modules, import: 'tsx' });
  f.hooks.runner = (dir, image, stage) => {
    f.stages.push(stage.name);
    if (stage.name === 'boundary') return { ok: true, refused: 'unsupported_syntax' };
    return stage.name === 'boundary-project' ? { ok: true, observed: -1 } : { ok: true };
  };
  const d = await f.run();
  const c = await f.read();
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual(
    f.stages.filter((x) => x.startsWith('boundary')),
    ['boundary', 'boundary-project'],
  );
  assert.equal(c.usage.boundary_checks, 1);
  assert.equal(c.usage.boundary_project, 1);
  assert.equal(typeof c.usage.boundary_project_ms, 'number');
  // The default environment's refusal is not an outcome of its own once the other one answered.
  assert.equal(c.usage.boundary_unsupported, undefined);
  assert.equal(c.usage.boundary_failures, undefined);
});
test('판정 4: 대체 환경에서 재현한 결함은 그 환경의 결함으로 집계한다', async (t) => {
  const f = prepare(t, [probe], { modules, import: 'tsx' });
  f.rt.config.limits.repairs = 1;
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name === 'boundary') return { ok: true, refused: 'module_not_found' };
    return stage.name === 'boundary-project' ? { ok: true, observed: 3 } : { ok: true };
  };
  await f.run();
  const c = await f.read();
  assert(c.usage.boundary_failures >= 1);
  assert.equal(c.usage.boundary_project_failures, c.usage.boundary_failures);
  assert.equal(c.usage.boundary_unsupported, undefined);
  assert(f.dev >= 2);
});
for (const [name, fault, code] of [
  ['실행기 오류', () => ({ ok: false }), 'validation_unavailable'],
  ['손상된 출력', () => ({ ok: true }), 'validation_unavailable'],
  [
    '시간 초과',
    () => {
      throw new Halt('validation_timeout', 'private-raw');
    },
    'validation_timeout',
  ],
  [
    '실행 중 예외',
    () => {
      throw new Halt('validation_unavailable', 'private-raw');
    },
    'validation_unavailable',
  ],
])
  test('판정 5: 실행 환경 장애는 미지원·결함과 구분하고 보완 없이 멈춘다 · ' + name, async (t) => {
    const f = prepare(t, [probe]);
    let calls = 0;
    f.hooks.runner = (dir, image, stage) =>
      stage.name === 'boundary' ? (calls++, fault()) : { ok: true };
    await f.run();
    const c = await f.read();
    assert.equal(c.execution.reasonCode, code);
    assert.equal(calls, 1);
    assert.equal(c.usage.boundary_environment, 1);
    assert.equal(c.usage.boundary_unsupported, undefined);
    untouched(f, c);
    assert.doesNotMatch(JSON.stringify(c), /private-raw/);
  });
test('판정 5: 승인된 대체 환경이 시작되지 않으면 장애로 집계하고 다시 시도하지 않는다', async (t) => {
  const f = prepare(t, [probe], { modules, import: 'tsx' });
  f.hooks.runner = (dir, image, stage) => {
    f.stages.push(stage.name);
    if (stage.name === 'boundary') return { ok: true, refused: 'unsupported_syntax' };
    return stage.name === 'boundary-project' ? { ok: false } : { ok: true };
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'validation_unavailable');
  assert.equal(c.execution.boundaryHold, 'environment_failed');
  assert(f.local.comment.body.includes(boundaryHolds.environment_failed));
  assert.deepEqual(
    f.stages.filter((x) => x.startsWith('boundary')),
    ['boundary', 'boundary-project'],
  );
  assert.equal(c.usage.boundary_environment, 1);
  assert.equal(c.usage.boundary_unsupported, undefined);
  untouched(f, c);
});
for (const [name, change, detail] of [
  ['리뷰어가 불명확으로 선언', { kind: 'unclear' }, 'requirement_unclear'],
  ['본문에 없는 요구사항', { requirement: '없는 계약' }, 'requirement_unclear'],
  ['확인할 수 없는 대상', { path: '.github/x.mjs' }, 'declaration_invalid'],
])
  test('판정 6: 요구사항이 불명확하면 실행 없이 사용자 판단을 요청한다 · ' + name, async (t) => {
    const f = prepare(t, [{ ...probe, ...change }]);
    let calls = 0;
    f.hooks.runner = (dir, image, stage) =>
      stage.name === 'boundary' ? (calls++, { ok: true, observed: -1 }) : { ok: true };
    await f.run();
    const c = await f.read();
    assert.equal(c.execution.reasonCode, 'boundary_unverified');
    // The public reason is the fixed text with the next step, not the reviewer's words.
    assert.equal(c.execution.boundaryHold, detail);
    assert(f.local.comment.body.includes(boundaryHolds[detail]));
    assert.equal(calls, 0);
    assert.equal(c.usage.boundary_unclear, 1);
    assert.equal(c.usage.boundary_checks, undefined);
    untouched(f, c);
  });
test('판정 6: 같은 입력의 기대값이 서로 다르면 실행 없이 기대값 확정을 요청한다', async (t) => {
  const f = prepare(t, [probe, { ...probe, expected: '1' }]);
  let calls = 0;
  f.hooks.runner = (dir, image, stage) =>
    stage.name === 'boundary' ? (calls++, { ok: true, observed: -1 }) : { ok: true };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'boundary_unverified');
  assert.equal(c.execution.boundaryHold, 'expectation_conflict');
  assert(f.local.comment.body.includes(boundaryHolds.expectation_conflict));
  assert.equal(calls, 0);
  untouched(f, c);
});
for (const [name, runtime, refused, stages] of [
  ['대체 환경 없음', undefined, 'unsupported_syntax', ['boundary']],
  [
    '대체 환경도 미지원',
    { modules, import: 'tsx' },
    'module_not_found',
    ['boundary', 'boundary-project'],
  ],
  ['다시 실행하지 않는 실패', { modules, import: 'tsx' }, 'entry_threw', ['boundary']],
])
  test(
    '판정 7: 필수 검증을 할 수 없으면 승인을 막고 미지원으로만 집계한다 · ' + name,
    async (t) => {
      const f = prepare(t, [probe], runtime);
      f.hooks.runner = (dir, image, stage) => {
        f.stages.push(stage.name);
        return stage.name.startsWith('boundary') ? { ok: true, refused } : { ok: true };
      };
      await f.run();
      const c = await f.read();
      assert.equal(c.execution.reasonCode, 'validation_unavailable');
      assert.equal(c.execution.boundaryHold, refused);
      assert(f.local.comment.body.includes('(' + refused + ')'));
      assert.match(f.local.comment.body, /수동으로 검증/);
      assert.deepEqual(
        f.stages.filter((x) => x.startsWith('boundary')),
        stages,
      );
      assert.equal(c.usage.boundary_unsupported, 1);
      assert.equal(c.usage.boundary_environment, undefined);
      untouched(f, c);
      // The same event delivered again changes neither the verdict nor any count.
      const before = JSON.stringify([c.usage, c.execution.reasonCode, c.execution.escalation]);
      f.stages.length = 0;
      await f.run();
      const again = await f.read();
      assert.equal(
        JSON.stringify([again.usage, again.execution.reasonCode, again.execution.escalation]),
        before,
      );
      assert.deepEqual(
        f.stages.filter((x) => x.startsWith('boundary')),
        [],
      );
      assert.equal(f.dev, 1);
    },
  );
// The first input is answered wrongly and repaired. The second one varies by case, and the review
// after the repair declares what `again` gives.
async function mixed(t, second, again, replay) {
  const other = { ...probe, args: '[5,2]', expected: '3' };
  const f = prepare(t, []);
  f.feedback = [];
  f.order = [];
  f.local.respond = (isDev, r, body) => {
    if (!isDev)
      return { ...r, boundaries: f.reviews++ ? again : [{ ...other, ...second.declared }, probe] };
    if (++f.dev === 1)
      return {
        ...r,
        edits: [{ ...r.edits[0], after: r.edits[0].after.replace('a - b', 'a + b') }],
      };
    f.feedback.push(body.includes('boundaryFailures'));
    return {
      ...r,
      edits: [
        {
          path: probe.path,
          before: 'export const subtract = (a, b) => a + b;',
          after: 'export const subtract = (a, b) => a - b;',
        },
      ],
    };
  };
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name !== 'boundary') return { ok: true };
    const [first] = input(dir).args;
    const fixed = fs.readFileSync(join(dir, probe.path), 'utf8').includes('a - b');
    f.order.push(first + (fixed ? '+' : ''));
    if (first === 5) return (fixed ? replay : undefined)?.() ?? second.run();
    const [x, y] = input(dir).args;
    return { ok: true, observed: fixed ? x - y : x + y };
  };
  const d = await f.run();
  return { f, d, c: await f.read() };
}
const kinds = {
  unsupported: { run: () => ({ ok: true, refused: 'entry_threw' }) },
  environment: { run: () => ({ ok: false }) },
  unclear: { run: () => ({ ok: true, observed: 3 }), declared: { kind: 'unclear' } },
  observed: { run: () => ({ ok: true, observed: 3 }) },
};
for (const [name, code, hold, count] of [
  ['unsupported', 'validation_unavailable', 'entry_threw', 'boundary_unsupported'],
  ['environment', 'validation_unavailable', undefined, 'boundary_environment'],
  ['unclear', 'boundary_unverified', 'condition_unresolved', 'boundary_unclear'],
])
  test('복합: 결함을 보완한 뒤에도 확인하지 못한 조건은 승인을 막는다 · ' + name, async (t) => {
    // The review after the repair says nothing about the second condition.
    const { f, d, c } = await mixed(t, kinds[name], []);
    assert.deepEqual(f.feedback, [true]);
    assert.equal(c.usage.boundary_failures, 1);
    assert(c.usage[count] >= 1);
    assert.equal(c.usage.repairs, 1);
    assert.notEqual(d.action, 'queue_merge');
    assert.equal(c.execution.status, 'needs_human');
    assert.equal(c.execution.reasonCode, code);
    assert.equal(c.execution.boundaryHold, hold);
    assert(!c.evidence.reviewed);
    // A condition that could run is tried again on the repaired candidate, after the repaired one.
    if (name !== 'unclear') assert.deepEqual(f.order, ['5', '1', '1+', '5+']);
    else assert.deepEqual(f.order, ['1', '1+']);
    // Resuming from the checkpoint neither approves nor asks a model again.
    const before = JSON.stringify([c.usage, c.execution.reasonCode]);
    const next = await f.run();
    const resumed = await f.read();
    assert.notEqual(next.action, 'queue_merge');
    assert.equal(JSON.stringify([resumed.usage, resumed.execution.reasonCode]), before);
    assert.equal(f.dev, 2);
  });
test('복합: 확인하지 못한 조건을 다시 선언해도 여전히 실행할 수 없으면 승인하지 않는다', async (t) => {
  const other = { ...probe, args: '[5,2]', expected: '3' };
  const { d, c } = await mixed(t, kinds.unsupported, [other]);
  assert.notEqual(d.action, 'queue_merge');
  assert.equal(c.execution.status, 'needs_human');
});
test('복합: 보완한 후보에서 실행되면 두 조건을 모두 확인한 뒤 승인한다', async (t) => {
  // The environment recovers: the condition that could not run is replayed and holds.
  const ok = () => ({ ok: true, observed: 3 });
  for (const kind of ['unsupported', 'environment']) {
    const { f, d, c } = await mixed(t, kinds[kind], [], ok);
    assert.equal(d.action, 'queue_merge', kind + ' ' + d.reason);
    assert.deepEqual(f.order, ['5', '1', '1+', '5+'], kind);
    assert.equal(c.usage.boundary_failures, 1);
  }
  // Both observed from the start: replayed on the repaired candidate as before.
  const { f, d } = await mixed(t, kinds.observed, []);
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual(f.order, ['5', '1', '5+', '1+']);
});
test('복합: 다른 입력이 통과해도 불명확했던 조건은 풀리지 않는다', async (t) => {
  // The repair still adds when the first argument is 5. Only the original input can show it.
  const still = () => ({ ok: true, observed: 7 });
  const unrelated = { ...probe, args: '[3,2]', expected: '1' };
  const original = { ...probe, args: '[5,2]', expected: '3' };
  for (const again of [[unrelated], [unrelated, { ...probe, args: '[4,2]', expected: '2' }]]) {
    const { f, d, c } = await mixed(t, kinds.unclear, again, still);
    assert.notEqual(d.action, 'queue_merge');
    assert.equal(c.execution.reasonCode, 'boundary_unverified');
    assert.equal(c.execution.boundaryHold, 'condition_unresolved');
    assert(!c.evidence.reviewed);
    assert(!f.order.includes('5+'));
    assert(f.order.includes('3+'));
  }
  // Declared again with the original input, the same candidate is caught.
  const { f, d, c } = await mixed(t, kinds.unclear, [original], still);
  assert.notEqual(d.action, 'queue_merge');
  assert(f.order.includes('5+'));
  assert.equal(c.usage.boundary_failures, 2);
  assert(!c.evidence.reviewed);
});
test('복합: 함수나 입력을 읽을 수 없던 선언은 다른 조건이 통과해도 사람이 판단한다', async (t) => {
  const original = { ...probe, args: '[5,2]', expected: '3' };
  const { d, c } = await mixed(
    t,
    { run: kinds.observed.run, declared: { kind: 'unclear', args: 'not json' } },
    [original],
  );
  assert.notEqual(d.action, 'queue_merge');
  assert.equal(c.execution.boundaryHold, 'condition_unresolved');
});
test('복합: 불명확했던 조건은 이후 리뷰가 검증할 수 있게 다시 선언하면 풀린다', async (t) => {
  const other = { ...probe, args: '[5,2]', expected: '3' };
  const { f, d, c } = await mixed(t, kinds.unclear, [other]);
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual(f.order, ['1', '1+', '5+']);
  assert.equal(c.usage.boundary_unclear, 1);
  assert.equal(c.execution.boundaryHold, undefined);
});
test('복합: 누적 검사에서도 실행할 수 없는 조건이 재현된 회귀를 가리지 않는다', async (t) => {
  const second = { ...probe, args: '[5,2]', expected: '3' };
  const f = prepare(t, []);
  f.rt.config.limits.repairs = 2;
  const bodies = [];
  // 1: correct. Review 1 stores both conditions and requests a change through a blocker.
  // 2: the repair breaks subtract. Validation replays both conditions on that candidate.
  const blocker = {
    level: 'blocker',
    path: probe.path,
    line: 1,
    defect: '설명 누락',
    evidence: '주석 없음',
    impact: '유지보수',
    fix: '주석 추가',
  };
  f.local.respond = (isDev, r, body) => {
    if (!isDev)
      return f.reviews++
        ? { ...r, boundaries: [] }
        : {
            ...r,
            status: 'changes_requested',
            verdict: 'minor',
            findings: [blocker],
            boundaries: [second, probe],
          };
    bodies.push(body);
    if (++f.dev === 1) return r;
    return f.dev === 2
      ? {
          ...r,
          edits: [
            {
              path: probe.path,
              before: 'export const subtract = (a, b) => a - b;',
              after: 'export const subtract = (a, b) => a + b; // note',
            },
          ],
        }
      : {
          ...r,
          edits: [
            {
              path: probe.path,
              before: 'export const subtract = (a, b) => a - b;',
              after: 'export const subtract = (a, b) => a - b; // note',
            },
          ],
        };
  };
  let replays = 0;
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name !== 'boundary') return { ok: true };
    const [first] = input(dir).args;
    const broken = fs.readFileSync(join(dir, probe.path), 'utf8').includes('a + b; // note');
    // On the broken candidate the first stored condition cannot run at all.
    if (first === 5)
      return broken ? (replays++, { ok: true, refused: 'entry_threw' }) : { ok: true, observed: 3 };
    return { ok: true, observed: broken ? 3 : -1 };
  };
  const d = await f.run();
  const c = await f.read();
  assert.equal(replays, 1);
  // The regression was repaired instead of ending in a hold for the condition that could not run.
  assert.equal(f.dev, 3);
  assert.equal(d.action, 'queue_merge', d.reason);
  assert(c.usage.boundary_failures >= 1);
  assert.equal(c.usage.boundary_unsupported, 1);
});
