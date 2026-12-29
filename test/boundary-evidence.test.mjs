import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './v3-fixture.mjs';
import { assertion, candidates, imported } from '../src/boundary-evidence.ts';
import { verifyBoundaries, witnessed } from '../src/boundary.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
const docker = { skip: process.env.TEST_DOCKER !== '1' };
const strict = "import assert from 'node:assert/strict';\n";
const found = (source, expected = -1, args = [1, 2], head = strict) =>
  !!assertion(head + source, head.split('\n').length, 'sub', args, expected);

test('여러 줄·비동기 단언과 비교 의미를 구분해 인식한다', () => {
  for (const source of [
    'assert.equal(sub(1, 2), -1);',
    'assert.strictEqual(sub(1, 2), -1)',
    'assert.deepEqual(sub(1, 2), -1);',
    'assert.deepStrictEqual(sub(1, 2), -1);',
    'assert.equal(\n  sub(\n    1,\n    2,\n  ),\n  -1,\n);',
    'assert.equal(await sub(1, 2), -1);',
    'assert.equal(sub(1, /* first */ 2), -1 /* expected */);',
    'expect(sub(1, 2)).toBe(-1);',
    'expect(sub(1, 2)).toEqual(-1);',
    'expect(sub(1, 2)).toStrictEqual(-1);',
    'expect(await sub(1, 2)).toBe(-1);',
    'await expect(sub(1, 2)).resolves.toBe(-1);',
    "test('뺄셈', () => assert.equal(sub(1, 2), -1));",
    "it('뺄셈', async () => { assert.equal(await sub(1, 2), -1); });",
  ])
    assert(found(source), source);
  for (const source of [
    // Another function, input or expectation.
    'assert.equal(add(1, 2), -1);',
    'assert.equal(other.sub(1, 2), -1);',
    'assert.equal(sub(2, 1), -1);',
    'assert.equal(sub(1, 2, 3), -1);',
    'assert.equal(sub(1, 2), 1);',
    'assert.equal(sub(1, 2), minus);',
    'assert.equal(sub(one, 2), -1);',
    // Not an equality with the expected value.
    'assert.notEqual(sub(1, 2), -1);',
    'assert.ok(sub(1, 2) === -1);',
    'assert(sub(1, 2), -1);',
    'expect(sub(1, 2)).not.toBe(-1);',
    'expect(sub(1, 2)).toBeCloseTo(-1);',
    'expect(sub(1, 2)).resolves.toBe(-1);',
    // Text that is not code.
    '// assert.equal(sub(1, 2), -1);',
    '/* assert.equal(sub(1, 2), -1); */',
    "const example = 'assert.equal(sub(1, 2), -1)';",
    'const example = `assert.equal(sub(1, 2), -1)`;',
    'const pattern = /assert.equal(sub(1, 2), -1)/;',
  ])
    assert(!found(source), source);
  // An object is equal by structure only: identity comparisons cannot hold for a new literal.
  const object = { a: [1, 'x'], b: null };
  assert(found("assert.deepEqual(sub(1, 2), { a: [1, 'x'], 'b': null });", object));
  assert(found('expect(sub(1, 2)).toEqual({ a: [1, "x"], b: null });', object));
  assert(!found("assert.strictEqual(sub(1, 2), { a: [1, 'x'], b: null });", object));
  assert(!found("expect(sub(1, 2)).toBe({ a: [1, 'x'], b: null });", object));
  // Without the strict module, equal compares loosely and "1" would equal 1.
  const loose = "import assert from 'node:assert';\n";
  assert(!found('assert.equal(sub(1, 2), -1);', -1, [1, 2], loose));
  assert(found('assert.strictEqual(sub(1, 2), -1);', -1, [1, 2], loose));
  assert(found('assert.equal(sub("a", 2), "1");', '1', ['a', 2]));
  assert(!found('assert.equal(sub("a", 2), "1");', 1, ['a', 2]));
  // The range of the expected value is exact, so only that value is replaced in the copy.
  const text = strict + 'assert.equal(\n  sub(1, 2),\n  -1,\n);\n';
  const hit = assertion(text, 2, 'sub', [1, 2], -1);
  assert.deepEqual([hit.start, hit.end], [2, 5]);
  assert.equal(text.slice(...hit.expected).trim(), '-1');
  assert.equal(assertion('x'.repeat(600000), 1, 'sub', [1, 2], -1), undefined);
});
test('가져온 이름의 출처를 하나로 특정하고 같은 이름의 다른 정의를 거부한다', () => {
  const head = "import test from 'node:test';\n";
  assert.deepEqual(imported(head + "import { sub } from '../src/calc.ts';\nsub(1, 2);", 'sub'), {
    specifier: '../src/calc.ts',
    name: 'sub',
  });
  assert.deepEqual(
    imported(head + "import def, { add, subtract as sub } from './calc';\nsub(1, 2);", 'sub'),
    { specifier: './calc', name: 'subtract' },
  );
  assert.deepEqual(imported("const { subtract: sub } = require('../calc.cjs');\nsub(1);", 'sub'), {
    specifier: '../calc.cjs',
    name: 'subtract',
  });
  for (const source of [
    'sub(1, 2);',
    "import { sub } from 'some-package';\nsub(1, 2);",
    "import { type sub } from './calc.ts';",
    "import sub from './calc.ts';\nsub(1, 2);",
    "import * as sub from './calc.ts';",
    "// import { sub } from './calc.ts';\nsub(1, 2);",
    "import { sub } from './calc.ts';\nimport { other as sub } from './other.ts';",
    // The same name is bound again, so a call may reach something else.
    "import { sub } from './calc.ts';\nconst sub = () => -1;",
    "import { sub } from './calc.ts';\nfunction sub() { return -1; }",
    "import { sub } from './calc.ts';\n[() => -1].map((sub) => sub(1, 2));",
    "import { sub } from './calc.ts';\nsub = () => -1;",
    "import { sub } from './calc.ts';\ntry { x(); } catch (sub) {}",
  ])
    assert.equal(imported(source, 'sub'), undefined, source);
  assert.deepEqual(candidates('test/calc.test.ts', '../src/calc.js', false).slice(0, 2), [
    'src/calc.js',
    'src/calc.ts',
  ]);
  assert(candidates('test/a.test.ts', '../src/calc', false).includes('src/calc.ts'));
  assert(candidates('test/a.test.ts', '../src/calc', false).includes('src/calc/index.ts'));
  assert(!candidates('test/a.test.ts', '../src/view', false).includes('src/view.tsx'));
  assert(candidates('test/a.test.ts', '../src/view', true).includes('src/view.tsx'));
  assert.deepEqual(candidates('test/a.test.ts', '../../outside.ts', false), []);
});

const base = 'a'.repeat(40),
  head = 'b'.repeat(40);
const calc = 'export const sub = (a: number, b: number): number => a - b;\n';
const suite = (body) =>
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sub } from '../src/calc.ts';\n" +
  body;
const live = suite("test('뺄셈', () => {\n  assert.equal(sub(1, 2), -1);\n});\n");
const declared = (change = {}) => ({
  kind: 'covered',
  check: 'test',
  path: 'test/calc.test.ts',
  line: 5,
  requirement: '뺄셈 추가',
  entry: 'sub',
  args: '[1,2]',
  expected: '-1',
  ...change,
});
// Answers as the isolated runs would: the copy fails only when the assertion is live.
const subject = { path: 'test/calc.test.ts', specifier: '../src/calc.ts', module: 'src/calc.ts' };
function scripted(t, files, { effective = true, observed = -1, callable = false } = {}) {
  const c = fixture(t).rt.config;
  const d = fs.mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    fs.mkdirSync(join(d, path, '..'), { recursive: true });
    fs.writeFileSync(join(d, path), text);
  }
  const calls = [];
  const runner = (dir, _image, stage) => {
    const input = JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8'));
    calls.push(stage.name + ':' + input.path + (input.entry ? '#' + input.entry : ''));
    if (stage.name === 'boundary')
      return callable ? { ok: true, observed } : { ok: true, refused: 'entry_threw' };
    const copy = input.sentinel !== undefined;
    calls[calls.length - 1] += copy ? '*' : '';
    if (copy) {
      assert.equal(input.actual, -1);
      const text = fs.readFileSync(join(dir, input.path), 'utf8');
      // Only the expected value differs from the original.
      assert.match(text, /assert\.equal\(sub\(1, 2\),\s+"boundary-[0-9a-f-]{36}"\)/);
      assert(!text.includes('-1)'));
    }
    const loaded = input.specifier === '../src/calc.ts' && input.module === 'src/calc.ts';
    return {
      ok: true,
      observed:
        copy && effective
          ? { pass: 0, fail: 1, hit: 1, loaded }
          : { pass: 1, fail: 0, hit: 0, loaded },
    };
  };
  const old = { ...files, 'src/calc.ts': 'export const sub = undefined;\n' };
  const work = { dir: d, reviewText: (ref, path) => (ref === base ? old : files)[path] };
  const run = (boundaries, s = { base, head, counts: {} }) => {
    const r = { status: 'pass', verdict: 'approve', findings: [], boundaries };
    const failed = verifyBoundaries(r, s, c, work, '뺄셈 추가', runner);
    return { r, s, failed };
  };
  return { run, calls, c, d };
}
test('직접 호출이 되면 그 결과로 판정하고 호출할 수 없을 때만 기존 테스트를 실행한다', (t) => {
  const files = { 'src/calc.ts': calc, 'test/calc.test.ts': live };
  // One direct call decides. The test is not run at all.
  let x = scripted(t, files, { callable: true });
  let { s, r } = x.run([declared(), declared()]);
  assert.deepEqual(x.calls, ['boundary:src/calc.ts#sub']);
  assert.deepEqual(
    [s.counts.boundary_checks, s.counts.boundary_evidence, s.counts.boundary_covered],
    [1, undefined, undefined],
  );
  assert.equal(r.status, 'pass');
  // A wrong result is a reproduced violation, whatever the test file says.
  x = scripted(t, files, { callable: true, observed: 3 });
  const wrong = x.run([declared()]);
  assert.equal(wrong.r.status, 'changes_requested');
  assert.deepEqual(
    { path: wrong.failed[0].path, entry: wrong.failed[0].entry },
    { path: 'src/calc.ts', entry: 'sub' },
  );
  assert.deepEqual(x.calls, ['boundary:src/calc.ts#sub']);

  // The function cannot be called in isolation: the test's own run is the evidence.
  x = scripted(t, files);
  ({ s, r } = x.run([declared(), declared()]));
  assert.deepEqual(x.calls, [
    'boundary:src/calc.ts#sub',
    'evidence:test/calc.test.ts',
    'evidence:test/calc.test.ts*',
  ]);
  assert.deepEqual(
    [
      s.counts.boundary_checks,
      s.counts.boundary_unsupported,
      s.counts.boundary_evidence,
      s.counts.boundary_covered,
      s.counts.boundary_failures,
    ],
    [1, 1, 2, 1, undefined],
  );
  assert.equal(s.boundaryProof.covered, 1);
  assert.equal(s.boundaryProof.checks, 0);
  assert.equal(r.status, 'pass');
  assert.equal(typeof s.counts.boundary_evidence_ms, 'number');

  // Neither works: skipped, not reached, swallowed or not awaited. Approval is blocked.
  x = scripted(t, files, { effective: false });
  assert.throws(() => x.run([declared()]), {
    code: 'validation_unavailable',
    detail: 'entry_threw',
  });
  assert.equal(x.calls.length, 3);
});
test('다른 입력·기대값·함수와 텍스트뿐인 단언은 테스트를 실행하지 않는다', (t) => {
  for (const [body, change] of [
    // The file asserts another input or another expectation than the one declared.
    ["test('x', () => {\n  assert.equal(sub(2, 1), 1);\n});\n", {}],
    ["test('x', () => {\n  assert.equal(sub(1, 2), 1);\n});\n", {}],
    ["test('x', () => {\n  // assert.equal(sub(1, 2), -1);\n});\n", {}],
    ["test('x', () => {\n  const s = 'assert.equal(sub(1, 2), -1)';\n});\n", {}],
    ["test('x', () => {\n  assert.notEqual(sub(1, 2), -1);\n});\n", {}],
  ]) {
    const files = { 'src/calc.ts': calc, 'test/calc.test.ts': suite(body) };
    let x = scripted(t, files, { callable: true });
    const { s } = x.run([declared(change)]);
    assert.deepEqual(x.calls, ['boundary:src/calc.ts#sub'], body);
    assert.equal(s.counts.boundary_evidence, undefined);
    assert.equal(s.boundaryProof.covered, 0);
    // Without a matching assertion there is nothing to fall back on.
    x = scripted(t, files);
    assert.throws(() => x.run([declared(change)]), { code: 'validation_unavailable' }, body);
    assert.deepEqual(x.calls, ['boundary:src/calc.ts#sub'], body);
  }
  // An alias is called by its exported name.
  const aliased = live.replace('{ sub }', '{ subtract as sub }');
  const x = scripted(
    t,
    { 'src/calc.ts': calc.replace('sub =', 'subtract ='), 'test/calc.test.ts': aliased },
    { callable: true },
  );
  x.run([declared()]);
  assert.equal(x.calls.at(-1), 'boundary:src/calc.ts#subtract');
});
test('출처를 확인할 수 없는 단언은 근거도 직접 호출도 없이 보류한다', (t) => {
  const refuse = (files, change = {}) => {
    const x = scripted(t, files);
    assert.throws(() => x.run([declared(change)]), { code: 'boundary_unverified' });
    assert.deepEqual(x.calls, []);
  };
  // A namesake defined in the test, imported from a package or from a module that did not change.
  refuse({
    'src/calc.ts': calc,
    'test/calc.test.ts': live.replace(
      "import { sub } from '../src/calc.ts';",
      'const sub = () => -1;',
    ),
  });
  refuse({
    'src/calc.ts': calc,
    'test/calc.test.ts': live.replace('../src/calc.ts', 'calc-package'),
  });
  refuse({
    'src/calc.ts': calc,
    'src/other.ts': calc,
    'test/calc.test.ts': live.replace('../src/calc.ts', '../src/other.ts'),
  });
  refuse({
    'src/calc.ts': calc,
    'test/calc.test.ts': live.replace('../src/calc.ts', '../src/gone.ts'),
  });
  refuse({ 'src/calc.ts': calc, 'test/calc.test.ts': live + '\n[0].map((sub) => sub(1, 2));\n' });
  // The declared check must exist and the file must be a test.
  refuse({ 'src/calc.ts': calc, 'test/calc.test.ts': live }, { check: 'absent' });
  refuse({ 'src/calc.ts': calc, 'src/calc.usage.ts': live }, { path: 'src/calc.usage.ts' });
});
test('후보가 바뀌면 이전 HEAD의 근거를 쓰지 않고 다시 실행한다', (t) => {
  const x = scripted(t, { 'src/calc.ts': calc, 'test/calc.test.ts': live });
  const s = { base, head, counts: {} };
  x.run([declared()], s);
  assert.equal(s.boundaryProof.covered, 1);
  // The same candidate reviewed again is still run: only what this review observed counts.
  x.run([declared()], s);
  assert.equal(x.calls.length, 6);
  assert.equal(s.boundaryProof.covered, 2);
  s.head = 'c'.repeat(40);
  const work = { ...x };
  assert.throws(
    () =>
      verifyBoundaries(
        { status: 'pass', verdict: 'approve', findings: [], boundaries: [declared()] },
        s,
        x.c,
        // The new candidate removed the assertion and the module change.
        { dir: x.d, reviewText: () => undefined },
        '뺄셈 추가',
        () => assert.fail('no run'),
      ),
    { code: 'boundary_unverified' },
  );
  assert.equal(s.boundaryProof.head, s.head);
  assert.equal(s.boundaryProof.covered, 0);
  assert(work);
});

test('기본 Node가 테스트를 불러오지 못하면 승인된 프로젝트 환경에서 다시 실행한다', (t) => {
  const c = fixture(t).rt.config;
  const d = fs.mkdtempSync(join(tmpdir(), 'evidence-env-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(join(d, 'test'));
  fs.writeFileSync(join(d, 'test/calc.test.ts'), live);
  const stages = [];
  const runner = (dir, _image, stage) => {
    stages.push(stage.name);
    if (stage.name === 'evidence') return { ok: true, refused: 'module_not_found' };
    const copy =
      JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8')).sentinel !== undefined;
    return {
      ok: true,
      observed: copy
        ? { pass: 0, fail: 1, hit: 1, loaded: true }
        : { pass: 1, fail: 0, hit: 0, loaded: true },
    };
  };
  const hit = assertion(live, 5, 'sub', [1, 2], -1);
  // Without an approved environment the refusal is simply no evidence.
  let s = { counts: {} };
  assert.equal(witnessed(d, c, s, subject, live, hit.expected, -1, runner), false);
  assert.deepEqual(stages.splice(0), ['evidence']);
  c.boundaryRuntime = { modules: '/opt/deps/node_modules', import: 'tsx' };
  s = { counts: {} };
  assert.equal(witnessed(d, c, s, subject, live, hit.expected, -1, runner), true);
  assert.deepEqual(stages, ['evidence', 'evidence-project', 'evidence', 'evidence-project']);
  assert.deepEqual([s.counts.boundary_evidence, s.counts.boundary_project], [2, 2]);
  // Counts that are not numbers are not evidence.
  const odd = () => ({ ok: true, observed: { pass: '1', fail: 0 } });
  assert.equal(witnessed(d, c, { counts: {} }, subject, live, hit.expected, -1, odd), false);
});
const bodies = {
  live: "test('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\n",
  multiline: "test('a', async () => {\n  assert.equal(\n    await sub(1, 2),\n    -1,\n  );\n});\n",
  single: "\ntest('a', () => assert.equal(sub(1, 2), -1));\n",
  skipped: "test.skip('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\ntest('b', () => {});\n",
  option:
    "test('a', { skip: true }, () => {\n  assert.equal(sub(1, 2), -1);\n});\ntest('b', () => {});\n",
  todo: "test.todo('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\ntest('b', () => {});\n",
  branch: "test('a', () => {\n  if (process.env.NEVER) assert.equal(sub(1, 2), -1);\n});\n",
  early: "test('a', () => {\n  return;\n  assert.equal(sub(1, 2), -1);\n});\n",
  uncalled:
    "test('a', () => {\n  const check = () => {\n    assert.equal(sub(1, 2), -1);\n  };\n});\n",
  swallowed: "test('a', () => {\n  try {\n    assert.equal(sub(1, 2), -1);\n  } catch {}\n});\n",
  floating:
    "test('a', () => {\n  (async () => {\n    await null;\n    assert.equal(sub(1, 2), -1);\n  })();\n});\n",
  failing:
    "test('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\ntest('b', () => assert.fail());\n",
  none: '\nassert.equal(sub(1, 2), 99);\n',
  jest: "\nit('a', () => {\n  expect(sub(1, 2)).toBe(-1);\n});\n",
};
const lines = {
  multiline: 5,
  single: 5,
  floating: 7,
  uncalled: 6,
  swallowed: 6,
  early: 6,
  jest: 6,
};
function real(t, body, name = 'calc.test.ts') {
  const c = fixture(t).rt.config;
  const d = fs.mkdtempSync(join(tmpdir(), 'evidence-real-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(join(d, 'src'));
  fs.mkdirSync(join(d, 'test'));
  fs.writeFileSync(join(d, 'src/calc.ts'), calc);
  const text = name.includes('vitest')
    ? "import { test, expect } from 'vitest';\nimport { sub } from '../src/calc.ts';\n\n" + body
    : suite(body);
  fs.writeFileSync(join(d, 'test', name), text);
  return { c, d, text, path: 'test/' + name };
}
test('Docker에서 실행되어 판정에 반영되는 단언만 근거로 인정한다', docker, (t) => {
  const outcome = (key, line = lines[key] ?? 5, args = [1, 2]) => {
    const { c, d, text, path } = real(t, bodies[key]);
    const hit = assertion(text, line, 'sub', args, -1);
    assert(hit, key);
    const s = { counts: {} };
    return [
      witnessed(d, c, s, { ...subject, path }, text, hit.expected, -1),
      s.counts.boundary_evidence,
    ];
  };
  // Accepted: the test passes as written and fails once the expected value is replaced.
  assert.deepEqual(outcome('live'), [true, 2]);
  assert.deepEqual(outcome('multiline', 5), [true, 2]);
  assert.deepEqual(outcome('single'), [true, 2]);
  // Present in the file, yet replacing the expected value changes nothing.
  for (const key of ['skipped', 'option', 'todo', 'branch', 'early', 'uncalled', 'swallowed'])
    assert.deepEqual(outcome(key), [false, 2], key);
  // The file itself fails or runs no test, so the copy is not even tried.
  assert.deepEqual(outcome('failing'), [false, 1]);
});
test('Docker에서 기다리지 않은 단언과 다른 실행기의 테스트는 근거가 아니다', docker, (t) => {
  let { c, d, text, path } = real(t, bodies.floating);
  let hit = assertion(text, 7, 'sub', [1, 2], -1);
  assert(hit);
  assert.equal(
    witnessed(d, c, { counts: {} }, { ...subject, path }, text, hit.expected, -1),
    false,
  );
  // Globals of another runner do not exist, and its package is not installed.
  ({ c, d, text, path } = real(t, bodies.jest));
  hit = assertion(text, 6, 'sub', [1, 2], -1);
  assert(hit);
  let s = { counts: {} };
  assert.equal(witnessed(d, c, s, { ...subject, path }, text, hit.expected, -1), false);
  assert.equal(s.counts.boundary_evidence, 1);
  ({ c, d, text, path } = real(
    t,
    "test('a', () => {\n  expect(sub(1, 2)).toBe(-1);\n});\n",
    'vitest.test.ts',
  ));
  hit = assertion(text, 5, 'sub', [1, 2], -1);
  assert(hit);
  s = { counts: {} };
  assert.equal(witnessed(d, c, s, { ...subject, path }, text, hit.expected, -1), false);
  assert.equal(s.counts.boundary_evidence, 1);
});
function flow(t) {
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  f.rt.config.boundaryChecks = true;
  f.hooks.runner = undefined;
  return f;
}
const add = (name, text) => ({ path: 'test/' + name, before: null, after: text });
const example = {
  kind: 'covered',
  check: 'test',
  path: 'test/subtract.test.mjs',
  line: 5,
  requirement: '뺄셈 추가',
  entry: 'subtract',
  args: '[1,2]',
  expected: '-1',
};
const written = (body) =>
  "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { subtract } from '../src/sum.mjs';\n" +
  body;
test(
  'Docker 전체 흐름에서 직접 호출할 수 없는 함수는 테스트의 단언으로 확인해 승인한다',
  docker,
  async (t) => {
    const f = flow(t);
    // The function works only after a setup that the test performs.
    const guarded =
      'a + b;\nexport const subtract = (a, b) => {\n  if (!globalThis.calcReady) throw new Error("setup");\n  return a - b;\n};';
    f.local.respond = (isDev, r) =>
      isDev
        ? {
            ...r,
            edits: [
              { ...r.edits[0], after: guarded },
              add(
                'subtract.test.mjs',
                written(
                  "globalThis.calcReady = true;\ntest('뺄셈', () => assert.equal(subtract(1, 2), -1));\n",
                ),
              ),
            ],
          }
        : { ...r, boundaries: [example] };
    const d = await f.run();
    const c = await f.read();
    assert.equal(d.action, 'queue_merge', d.reason);
    assert.deepEqual(
      [
        c.usage.boundary_checks,
        c.usage.boundary_unsupported,
        c.usage.boundary_evidence,
        c.usage.boundary_covered,
        c.usage.boundary_failures,
      ],
      [1, 1, 2, 1, undefined],
    );
    assert.equal(c.execution.boundaryProof.covered, 1);
    assert.equal(c.evidence.reviewed, c.evidence.validated);
  },
);
test(
  'Docker 전체 흐름에서 건너뛴 테스트는 직접 호출로 확인하고 위반이면 보완한다',
  docker,
  async (t) => {
    const f = flow(t);
    let dev = 0;
    const skipped = written(
      "test.skip('뺄셈', () => {\n  assert.equal(subtract(1, 2), -1);\n});\ntest('유지', () => {});\n",
    );
    f.local.respond = (isDev, r) => {
      if (!isDev) return { ...r, boundaries: [example] };
      const [edit] = r.edits;
      return ++dev === 1
        ? {
            ...r,
            edits: [
              { ...edit, after: edit.after.replace('a - b', 'a + b') },
              add('subtract.test.mjs', skipped),
            ],
          }
        : {
            ...r,
            edits: [
              {
                path: edit.path,
                before: 'a + b;\nexport const subtract = (a, b) => a + b;',
                after: edit.after,
              },
            ],
          };
    };
    const d = await f.run();
    const c = await f.read();
    assert.equal(d.action, 'queue_merge', d.reason);
    assert.equal(dev, 2);
    // The skipped test passed the whole command both times. Only the direct call saw the defect.
    assert.equal(c.usage.boundary_failures, 1);
    assert.equal(c.usage.boundary_covered, undefined);
    assert(c.usage.boundary_checks >= 2);
  },
);

test('Docker에서 다른 테스트의 실패나 다른 모듈의 단언은 근거로 인정하지 않는다', docker, (t) => {
  const wrong = 'export const sub = (a: number, b: number): number => a + b;\n';
  const run = (body, files = {}, source = calc) => {
    const { c, d, path } = real(t, body);
    fs.writeFileSync(join(d, 'src/calc.ts'), source);
    for (const [p, text] of Object.entries(files)) fs.writeFileSync(join(d, p), text);
    const text = fs.readFileSync(join(d, path), 'utf8');
    const hit = assertion(text, 5, 'sub', [1, 2], -1);
    assert(hit);
    const s = { counts: {} };
    return [
      witnessed(d, c, s, { ...subject, path }, text, hit.expected, -1),
      s.counts.boundary_evidence,
    ];
  };
  // The file keeps its name, so a test that reads data beside it passes in both runs. The
  // skipped assertion is never reached and the wrong subtraction is not approved.
  const beside =
    "test.skip('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\n" +
    "import { readFileSync } from 'node:fs';\n" +
    "test('data', () => assert.equal(readFileSync(import.meta.filename + '.txt', 'utf8'), 'x'));\n";
  assert.deepEqual(run(beside, { 'test/calc.test.ts.txt': 'x' }, wrong), [false, 2]);
  // Another test that fails only in the changed file is not the declared assertion failing.
  const selfAware =
    "test.skip('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\n" +
    "import { readFileSync } from 'node:fs';\n" +
    "test('own text', () => assert.equal(readFileSync(import.meta.filename, 'utf8').includes('boundary' + '-'), false));\n";
  assert.deepEqual(run(selfAware, {}, wrong), [false, 2]);
  // An assertion on another call fails in the same test: it expected something else.
  const neighbour =
    "test('a', () => {\n  if (process.env.NEVER) assert.equal(sub(1, 2), -1);\n" +
    "  assert.equal(readFileSync(import.meta.filename, 'utf8').includes('boundary' + '-'), false);\n});\n" +
    "import { readFileSync } from 'node:fs';\n";
  assert.deepEqual(run(neighbour), [false, 2]);
  // The control: the same file with the assertion live is accepted.
  const liveBeside =
    "test('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\n" +
    "import { readFileSync } from 'node:fs';\n" +
    "test('data', () => assert.equal(readFileSync(import.meta.filename + '.txt', 'utf8'), 'x'));\n";
  assert.deepEqual(run(liveBeside, { 'test/calc.test.ts.txt': 'x' }), [true, 2]);

  // An extensionless require loads the build output beside the changed source.
  const c = fixture(t).rt.config;
  const d = fs.mkdtempSync(join(tmpdir(), 'evidence-twin-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(join(d, 'src'));
  fs.mkdirSync(join(d, 'test'));
  fs.writeFileSync(join(d, 'src/calc.js'), 'exports.sub = (a, b) => a - b;\n');
  fs.writeFileSync(join(d, 'src/package.json'), '{"type":"commonjs"}');
  fs.writeFileSync(join(d, 'src/calc.ts'), wrong);
  const twin =
    "const test = require('node:test');\nconst assert = require('node:assert/strict');\n" +
    "const { sub } = require('../src/calc');\n\ntest('a', () => {\n  assert.equal(sub(1, 2), -1);\n});\n";
  fs.writeFileSync(join(d, 'test/calc.test.cjs'), twin);
  const hit = assertion(twin, 6, 'sub', [1, 2], -1);
  assert(hit);
  const s = { counts: {} };
  const at = { path: 'test/calc.test.cjs', specifier: '../src/calc' };
  // The test passes, but against a file the candidate did not change.
  assert.equal(witnessed(d, c, s, { ...at, module: 'src/calc.ts' }, twin, hit.expected, -1), false);
  assert.equal(s.counts.boundary_evidence, 1);
  // Named as the module it really loads, the same assertion is evidence for that module.
  assert.equal(witnessed(d, c, s, { ...at, module: 'src/calc.js' }, twin, hit.expected, -1), true);
});

test('한 import에 답할 수 있는 파일이 여럿이면 임의로 고르지 않고 보류한다', (t) => {
  const twin = "const { sub } = require('../src/calc');\n" + live.split('\n').slice(3).join('\n');
  const files = {
    'src/calc.ts': calc,
    'src/calc.js': 'exports.sub = (a, b) => a - b;\n',
    'test/calc.test.ts':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" + twin,
  };
  const x = scripted(t, files);
  assert.throws(() => x.run([declared()]), { code: 'boundary_unverified' });
  // Neither the test nor a direct call ran against a guessed file.
  assert.deepEqual(x.calls, []);
  // With one answer the same declaration proceeds.
  const { 'src/calc.js': _, ...single } = files;
  const y = scripted(t, single, { callable: true });
  assert.doesNotThrow(() => y.run([declared()]));
});
