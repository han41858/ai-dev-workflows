import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { fixture } from './v3-fixture.mjs';
import { Halt } from '../src/policy.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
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
function prepare(t, cases) {
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  f.local.respond = (dev, r) => (dev ? r : { ...r, boundaries: cases });
  return f;
}
test('미검증 경계 위반을 고치고 새 후보에서 재실행한다', async (t) => {
  const f = prepare(t, [probe, probe]);
  let n = 0;
  f.local.respond = (dev, r) =>
    dev
      ? {
          ...r,
          edits: [
            {
              path: probe.path,
              before: n ? 'a + b; // bad' : 'a + b;',
              after: n ? 'a - b;' : 'a + b;\nexport const subtract = (a,b) => a + b; // bad',
            },
          ],
        }
      : { ...r, boundaries: [probe, probe] };
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name !== 'boundary') return { ok: true };
    n++;
    assert(!stage.command.includes('subtract'));
    return {
      ok: true,
      observed: fs.readFileSync(join(dir, probe.path), 'utf8').includes('// bad') ? 3 : -1,
    };
  };
  await f.run();
  const c = await f.read();
  assert.equal(n, 2);
  assert.equal(c.usage.boundary_checks, 2);
  assert.equal(c.usage.boundary_failures, 1);
  assert.equal(c.usage.requests, 4);
  assert.equal(c.evidence.reviewed, c.evidence.validated);
  assert.equal(c.execution.boundaryProof.head, c.evidence.head);
  assert(!JSON.stringify(c.execution.boundaryProof).includes(probe.requirement));
});
for (const cause of [
  'validation_timeout',
  'validation_unavailable',
  'isolation',
  'unclear',
  'path',
  'entry',
  'contract',
]) {
  test('경계 검증 불가 시 승인 차단 ' + cause, async (t) => {
    const f = prepare(t, [
      {
        ...probe,
        ...({
          isolation: {},
          unclear: { kind: 'unclear' },
          path: { path: '.github/x.mjs' },
          entry: { entry: '$(id)' },
          contract: { requirement: '없는 계약' },
        }[cause] ?? {}),
      },
    ]);
    f.hooks.runner = (dir, img, stage) => {
      if (stage.name !== 'boundary') return { ok: true };
      if (cause === 'isolation') fs.writeFileSync(join(dir, probe.path), 'x');
      else throw new Halt(cause, 'private-raw');
      return { ok: true, observed: -1 };
    };
    await f.run();
    const c = await f.read();
    assert(!c.evidence.reviewed);
    assert.equal(c.usage.requests, 2);
    assert.doesNotMatch(JSON.stringify(c), /private-raw/);
  });
}
test('기존 검사 근거가 충분하면 추가 실행과 모델 요청을 생략한다', async (t) => {
  const f = prepare(t, [
    {
      ...probe,
      kind: 'covered',
      check: 'test',
      path: 'test/sum.test.mjs',
      line: 4,
      entry: 'sum',
      requirement: '기존 덧셈 유지',
      args: '[3,2]',
      expected: '5',
    },
  ]);
  await f.run();
  const c = await f.read();
  assert.ok(c.evidence.reviewed);
  assert.equal(c.usage.requests, 2);
  assert.equal(c.usage.boundary_checks ?? 0, 0);
});
import { observe } from '../src/workspace.ts';
import { tmpdir } from 'node:os';
test(
  'Docker에서 비동기 반환값을 검사하고 쓰기·자식 명령·가짜 출력은 거부한다',
  { skip: process.env.TEST_DOCKER !== '1' },
  (t) => {
    const f = fixture(t);
    const d = fs.mkdtempSync(join(tmpdir(), 'probe-'));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    fs.mkdirSync(join(d, 'src'));
    fs.writeFileSync(
      join(d, probe.path),
      `import fs from 'node:fs';import cp from 'node:child_process';
 export const diff=async(a,b)=>a-b;
 export const write=()=>fs.writeFileSync('src/sum.mjs','bad');
 export const spawn=()=>cp.execSync('echo ok');
 export const fake=()=>{console.log('-1');process.exit(0)}`,
    );
    const run = (entry) => observe(d, f.rt.config, probe.path, entry, [1, 2]);
    assert.equal(run('diff'), -1);
    for (const entry of ['spawn', 'fake', 'write'])
      assert.throws(() => run(entry), { code: 'validation_unavailable' });
  },
);
test('형식 교정에서 필수 경계 선언을 제거해도 승인하지 않는다', async (t) => {
  const f = prepare(t, []);
  let first = true;
  f.local.respond = (dev, r) => {
    if (dev) return r;
    if (first) {
      first = false;
      return { ...r, summary: '', boundaries: [probe] };
    }
    return { ...r, boundaries: [] };
  };
  await f.run();
  assert(!(await f.read()).evidence.reviewed);
});
test('문자열 안의 단언과 비활성 테스트는 검사 근거가 될 수 없다', async (t) => {
  const { verifyBoundaries } = await import('../src/boundary.ts');
  const f = prepare(t, []);
  for (const text of [
    "const example='assert.equal(subtract(1,2),-1)';",
    "test.skip('off',()=>assert.equal(subtract(1,2),-1));",
    'if(false)assert.equal(subtract(1,2),-1);',
  ]) {
    assert.throws(
      () =>
        verifyBoundaries(
          {
            boundaries: [
              { ...probe, line: 1, kind: 'covered', path: 'test/sum.test.mjs', check: 'test' },
            ],
          },
          {},
          f.rt.config,
          { reviewText: () => text },
          probe.requirement,
        ),
      { code: 'boundary_unverified' },
    );
  }
});
