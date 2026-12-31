import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validationIdentity, validationTimings } from '../src/validation-timing.ts';
import { fixture } from './v3-fixture.mjs';

test('포맷·후보·실패 기준 재검사의 시간과 결과를 분리해 합산한다', async (t) => {
  const f = fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  let now = 0;
  let candidates = 0;
  const times = { format: 3, candidate: 7, baseline: 5 };
  const timing = validationTimings(() => now);
  let candidateDir;
  f.hooks.runner = (...args) => {
    const [dir, , , , format] = args;
    assert.equal(args.length, format ? 5 : 4);
    if (format) candidateDir = dir;
    return { ok: format || dir !== candidateDir || candidates++ > 0, diagnosis: '검사 실패' };
  };
  f.hooks.measureValidation = (scope, stage, check) =>
    timing.measure(scope, stage, () => {
      assert.ok(Object.hasOwn(times, scope));
      now += times[scope];
      return check();
    });
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.local.prCount, 1);
  assert(log.mock.calls.some(({ arguments: [line] }) => line.includes('candidate_failed')));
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
  const timing = validationTimings(() => now);
  const stage = { name: 'regression_check', command: 'sensitive command', timeoutSeconds: 10 };
  for (const scope of ['regression', 'regression', 'regression_baseline'])
    assert.throws(() => timing.measure(scope, stage, runner));
  const result = timing.measurements();
  assert.deepEqual(result, [
    { scope: 'regression', name: 'regression_check', runs: 2, failures: 2, ms: 8 },
    { scope: 'regression_baseline', name: 'regression_check', runs: 1, failures: 1, ms: 4 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|secret|private/);
});

test('같은 접두사의 긴 검사 이름은 분리하고 같은 이름의 반복은 합산한다', () => {
  let now = 0;
  const timing = validationTimings(() => now);
  const prefix = 'a'.repeat(64);
  const firstName = `${prefix}_first`;
  const secondName = `${prefix}_second`;
  const run = (name, ok, ms) =>
    timing.measure('candidate', { name, command: 'sensitive command', timeoutSeconds: 10 }, () => {
      now += ms;
      return { ok, diagnosis: 'raw output' };
    });

  run(firstName, true, 2);
  run(secondName, false, 3);
  run(firstName, false, 5);
  run(prefix, true, 7);
  run('/private/path', false, 11);

  const result = timing.measurements();
  assert.deepEqual(
    result.map(({ scope, runs, failures, ms }) => ({ scope, runs, failures, ms })),
    [
      { scope: 'candidate', runs: 2, failures: 1, ms: 7 },
      { scope: 'candidate', runs: 1, failures: 1, ms: 3 },
      { scope: 'candidate', runs: 1, failures: 0, ms: 7 },
      { scope: 'candidate', runs: 1, failures: 1, ms: 11 },
    ],
  );
  const names = result.map(({ name }) => name);
  assert.equal(new Set(names).size, 4);
  assert.ok(names.every((name) => name.length <= 64));
  assert.deepEqual(names.slice(2), [prefix, 'unknown']);
  assert.doesNotMatch(JSON.stringify(result), /sensitive|raw output|private/);
});

test('회귀 검사 입력 반복을 전체 파일·명령·인수·이미지와 분리해 집계한다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'measurement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'implementation'), 'one');
  mkdirSync(join(dir, 'empty'));
  const image = 'ghcr.io/example/ci@sha256:' + 'a'.repeat(64);
  const config = { image };
  const stage = { name: 'check', command: 'sensitive-command', timeoutSeconds: 15 };
  let now = 0;
  const timing = validationTimings(() => now);
  const identify = (policy = config, check = stage, args = ['test-a'], known = true) =>
    validationIdentity(dir, policy, check, args, known);
  const measure = (ok, ms, input) =>
    timing.measure(
      'regression_baseline',
      stage,
      () => {
        now += ms;
        return { ok };
      },
      input,
    );
  const first = identify()();
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.notEqual(identify(config, stage, ['test-b'])(), first);
  assert.notEqual(identify(config, { ...stage, command: 'other-command' })(), first);
  assert.notEqual(identify({ ...config, additionalPolicy: true })(), first);
  assert.notEqual(identify({ image: image.replace(/a{64}$/, 'b'.repeat(64)) })(), first);
  measure(true, 11, identify());
  measure(false, 13, identify());
  writeFileSync(join(dir, 'implementation'), 'two');
  assert.notEqual(identify()(), first);
  measure(true, 17, identify());
  measure(true, 19, identify());
  measure(true, 23, identify(undefined, undefined, undefined, false));
  symlinkSync('implementation', join(dir, 'unconfirmed'));
  assert.equal(identify()(), undefined);
  measure(false, 29, identify());
  assert.deepEqual(timing.repetitions(), [
    {
      scope: 'regression_baseline',
      unknown: 2,
      observed: 4,
      repeated: 2,
      repeatedMs: 32,
      mixed: 1,
      successful: 1,
    },
  ]);
  assert.doesNotMatch(JSON.stringify(timing.repetitions()), /sensitive|implementation|sha256/);
});
