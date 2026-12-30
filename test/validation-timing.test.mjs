import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validationTimings } from '../src/validation-timing.ts';
import { fixture } from './v3-fixture.mjs';

test('포맷·후보·실패 기준 재검사의 시간과 결과를 분리해 합산한다', async (t) => {
  const f = fixture(t);
  let now = 0;
  let candidates = 0;
  const times = { format: 3, candidate: 7, baseline: 5 };
  const timing = validationTimings(
    (_dir, _image, _stage, _paths, _format, scope) => {
      assert.ok(Object.hasOwn(times, scope));
      now += times[scope];
      return { ok: scope !== 'candidate' || candidates++ > 0, diagnosis: '검사 실패' };
    },
    () => now,
  );
  f.hooks.runner = timing.run;
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.prCount, 1);
  assert.deepEqual(timing.measurements(), [
    { scope: 'format', name: f.rt.config.format.name, runs: 2, failures: 0, ms: 6 },
    { scope: 'candidate', name: f.rt.config.checks[0].name, runs: 2, failures: 1, ms: 14 },
    { scope: 'baseline', name: f.rt.config.checks[0].name, runs: 1, failures: 0, ms: 5 },
  ]);
});

test('중단된 회귀 검사를 포함하고 집계에 설정 명령과 원문을 넣지 않는다', () => {
  let now = 0;
  const runner = () => {
    now += 4;
    throw new Error('tool output secret');
  };
  const timing = validationTimings(runner, () => now);
  const stage = { name: 'regression_check', command: 'sensitive command', timeoutSeconds: 10 };
  for (const scope of ['regression', 'regression', 'regression_baseline'])
    assert.throws(() => timing.run('/sensitive', 'private/image', stage, [], false, scope));
  const result = timing.measurements();
  assert.deepEqual(result, [
    { scope: 'regression', name: 'regression_check', runs: 2, failures: 2, ms: 8 },
    { scope: 'regression_baseline', name: 'regression_check', runs: 1, failures: 1, ms: 4 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|secret|private/);
});
