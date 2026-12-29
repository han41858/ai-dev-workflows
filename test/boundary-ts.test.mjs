import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './v3-fixture.mjs';
import { observe, parseObservation } from '../src/workspace.ts';
import { verifyBoundaries } from '../src/boundary.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
const docker = { skip: process.env.TEST_DOCKER !== '1' };
const sources = {
  'src/helper.ts':
    'export const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));\n',
  'src/range.ts': `import { clamp } from './helper.ts';
type Range = { min: number; max: number };
export function sum(values: number[]): number { return values.reduce((a, b) => a + b, 0); }
export const within = (n: number, r: Range): number => clamp(n, r.min, r.max);
export async function later(values: number[]): Promise<number> { await null; return sum(values); }
export const wrong = (a: number, b: number): number => a + b;
export const day = (iso: string): string => new Date(iso).toISOString().slice(0, 10);
export const boom = (): never => { throw new Error('x'); };
`,
  'src/module.mts':
    'export const twice = (n: number): number => n * 2;\nexport default (n: number): number => n;\n',
  'src/common.cts': 'function half(n: number): number { return n / 2; }\nexports.half = half;\n',
  'src/plain.cjs': 'exports.half = (n) => n / 2;\n',
  'src/plain.mjs': 'export const twice = (n) => n * 2;\n',
  'src/plain.js': 'export const twice = (n) => n * 2;\n',
  'src/enum.ts': 'enum Color { Red, Green }\nexport const first = (): number => Color.Red;\n',
  'src/missing.ts': "import { nope } from './nope.ts';\nexport const use = (): number => nope();\n",
  'src/bare.ts':
    "import { z } from 'not-installed-package';\nexport const use = (): unknown => z;\n",
  'src/extensionless.ts':
    "import { clamp } from './helper';\nexport const use = (): number => clamp(5, 0, 1);\n",
  'src/broken.ts': 'export const use = (: number => 1;\n',
  'src/value.ts': 'export const constant = 1;\n',
  'package.json': '{"type":"module"}\n',
};
function project(t) {
  const d = fs.mkdtempSync(join(tmpdir(), 'probe-ts-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(join(d, 'src'));
  for (const [path, text] of Object.entries(sources)) fs.writeFileSync(join(d, path), text);
  return d;
}
function config(t) {
  return fixture(t).rt.config;
}
test('Docker에서 TypeScript 모듈의 정상값과 경계값, 틀린 구현을 확인한다', docker, (t) => {
  const d = project(t),
    c = config(t);
  const run = (path, entry, ...args) => observe(d, c, path, entry, args);
  assert.equal(run('src/range.ts', 'sum', [1, 2, 3]), 6);
  assert.equal(run('src/range.ts', 'sum', []), 0);
  assert.equal(run('src/range.ts', 'within', 11, { min: 0, max: 10 }), 10);
  assert.equal(run('src/range.ts', 'within', -1, { min: 0, max: 10 }), 0);
  assert.equal(run('src/range.ts', 'later', [4, 5]), 9);
  assert.equal(run('src/range.ts', 'day', '2024-12-31T23:59:59.999Z'), '2024-12-31');
  // A wrong implementation is observed, not hidden: the caller compares it with the expectation.
  assert.equal(run('src/range.ts', 'wrong', 5, 2), 7);
  assert.equal(run('src/module.mts', 'twice', 4), 8);
  assert.equal(run('src/module.mts', 'default', 4), 4);
  assert.equal(run('src/common.cts', 'half', 4), 2);
  assert.equal(run('src/plain.cjs', 'half', 4), 2);
  assert.equal(run('src/plain.mjs', 'twice', 4), 8);
  assert.equal(run('src/plain.js', 'twice', 4), 8);
});
test('Docker에서 실행할 수 없는 TypeScript는 결함이 아닌 미지원으로 구분한다', docker, (t) => {
  const d = project(t),
    c = config(t);
  const refused = (path, entry, detail) =>
    assert.throws(() => observe(d, c, path, entry, []), { code: 'validation_unavailable', detail });
  refused('src/enum.ts', 'first', 'unsupported_syntax');
  refused('src/missing.ts', 'use', 'module_not_found');
  refused('src/bare.ts', 'use', 'module_not_found');
  refused('src/extensionless.ts', 'use', 'module_not_found');
  refused('src/broken.ts', 'use', 'invalid_syntax');
  refused('src/value.ts', 'constant', 'entry_missing');
  refused('src/range.ts', 'absent', 'entry_missing');
  refused('src/range.ts', 'boom', 'entry_threw');
});
test('타입 제거 기능이 없는 Node에서는 이미지 미지원으로 구분한다', (t) => {
  const d = project(t),
    c = config(t);
  const old = (dir) => {
    const out = execFileSync(process.execPath, ['--no-experimental-strip-types', '.probe.mjs'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, ms: 1, diagnosis: '', bytes: out.length, ...parseObservation(out) };
  };
  assert.throws(() => observe(d, c, 'src/range.ts', 'sum', [[1]], old), {
    code: 'validation_unavailable',
    detail: 'runtime_unsupported',
  });
  assert.equal(observe(d, c, 'src/plain.mjs', 'twice', [4], old), 8);
});
test('TypeScript 세 확장자는 격리 검사 대상이고 선언 파일과 TSX는 제외한다', (t) => {
  const c = config(t);
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  const d = project(t);
  const item = (path) => ({
    kind: 'probe',
    path,
    line: 1,
    requirement: '합계',
    entry: 'sum',
    args: '[[1,2]]',
    expected: '3',
    check: '',
  });
  const run = (path) => {
    let calls = 0;
    const r = { status: 'pass', verdict: 'approve', findings: [], boundaries: [item(path)] };
    verifyBoundaries(
      r,
      { base, head, counts: {} },
      c,
      { dir: d, reviewText: (ref) => (ref === base ? 'old' : 'new') },
      '합계',
      () => (calls++, { ok: true, observed: 3 }),
    );
    return calls;
  };
  for (const path of ['src/a.ts', 'src/a.mts', 'src/a.cts', 'src/a.js', 'src/a.mjs', 'src/a.cjs'])
    assert.equal(run(path), 1, path);
  // Only TypeScript has declaration files. A JavaScript module may carry the same infix.
  for (const path of ['src/a.d.js', 'src/a.d.mjs', 'src/a.d.cjs']) assert.equal(run(path), 1, path);
  for (const path of ['src/a.d.ts', 'src/a.d.mts', 'src/a.d.cts', 'src/a.tsx', 'src/a.jsx'])
    assert.throws(() => run(path), { code: 'boundary_unverified' }, path);
});

const calc = {
  kind: 'probe',
  path: 'src/calc.ts',
  line: 1,
  requirement: '뺄셈 추가',
  entry: 'subtract',
  args: '[1,2]',
  expected: '-1',
  check: '',
};
function flow(t) {
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  f.rt.config.boundaryChecks = true;
  return f;
}
const esm = (op) => 'export const subtract = (a, b) => a ' + op + ' b;\n';
const cjs = (op) => 'exports.subtract = (a, b) => a ' + op + ' b;\n';
const typed = (op) => 'export const subtract = (a: number, b: number): number => a ' + op + ' b;\n';
const typedCjs = (op) =>
  'function subtract(a: number, b: number): number { return a ' +
  op +
  ' b; }\nexports.subtract = subtract;\n';
for (const [path, text] of [
  ['src/calc.ts', typed],
  ['src/calc.mts', typed],
  ['src/calc.cts', typedCjs],
  ['src/calc.js', esm],
  ['src/calc.mjs', esm],
  ['src/calc.cjs', cjs],
  ['src/calc.d.js', esm],
])
  test(
    'Docker에서 틀린 구현을 고치면 같은 입력을 새 후보에서 다시 확인한다 · ' + path,
    docker,
    async (t) => {
      const f = flow(t);
      f.hooks.runner = undefined;
      let dev = 0,
        rev = 0;
      const item = { ...calc, path };
      f.local.respond = (isDev, r) => {
        if (!isDev) return { ...r, boundaries: rev++ ? [] : [item] };
        return ++dev === 1
          ? { ...r, edits: [...r.edits, { path, before: null, after: text('+') }] }
          : { ...r, edits: [{ path, before: text('+'), after: text('-') }] };
      };
      const d = await f.run();
      const c = await f.read();
      assert.equal(d.action, 'queue_merge', d.reason);
      assert.deepEqual([dev, rev], [2, 2]);
      // The review found the mismatch, and the repaired candidate passed the same input before publication.
      assert.equal(c.usage.boundary_checks, 2);
      assert.equal(c.usage.boundary_failures, 1);
      assert.equal(c.usage.boundary_unsupported, undefined);
      assert.equal(c.evidence.reviewed, c.evidence.validated);
    },
  );
test('실행할 수 없는 TypeScript만 남으면 결함으로 세지 않고 보완 없이 보류한다', async (t) => {
  const f = flow(t);
  let dev = 0;
  f.local.respond = (isDev, r) =>
    isDev
      ? (dev++,
        { ...r, edits: [...r.edits, { path: calc.path, before: null, after: 'enum A { B }\n' }] })
      : { ...r, boundaries: [calc] };
  f.hooks.runner = (_d, _i, stage) =>
    stage.name === 'boundary' ? { ok: true, refused: 'unsupported_syntax' } : { ok: true };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'validation_unavailable');
  assert.equal(dev, 1);
  assert.equal(c.usage.repairs, undefined);
  assert.equal(c.usage.boundary_failures, undefined);
  assert.equal(c.usage.boundary_unsupported, 1);
  assert(!c.evidence.reviewed);
  assert(!JSON.stringify(c).includes('enum A'));
});
