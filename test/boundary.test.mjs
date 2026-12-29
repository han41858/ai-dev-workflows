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
  f.rt.config.boundaryChecks = true;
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
  // The function cannot be called in isolation here, so the engine runs the test as written
  // and once more with the expected value replaced.
  const runs = [];
  f.hooks.runner = (dir, image, stage) => {
    if (stage.name === 'boundary') return { ok: true, refused: 'entry_threw' };
    if (stage.name !== 'evidence') return { ok: true };
    const { path, sentinel } = JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8'));
    runs.push(path + (sentinel ? '*' : ''));
    return {
      ok: true,
      observed: sentinel
        ? { pass: 0, fail: 1, hit: 1, loaded: true }
        : { pass: 1, fail: 0, hit: 0, loaded: true },
    };
  };
  await f.run();
  const c = await f.read();
  assert.ok(c.evidence.reviewed);
  assert.equal(c.usage.requests, 2);
  assert.equal(c.usage.boundary_checks, 1);
  assert.equal(c.usage.boundary_unsupported, 1);
  assert.equal(c.usage.boundary_failures, undefined);
  assert.deepEqual(runs, ['test/sum.test.mjs', 'test/sum.test.mjs*']);
  assert.equal(c.usage.boundary_evidence, 2);
  assert.equal(c.usage.boundary_covered, 1);
  assert.equal(c.execution.boundaryProof.covered, 1);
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
          { counts: {} },
          f.rt.config,
          { reviewText: () => text },
          probe.requirement,
        ),
      { code: 'boundary_unverified' },
    );
  }
});

test('boundaryChecks를 켜지 않으면 리뷰 스키마와 판정이 이전과 같다', async (t) => {
  const { parsePolicy } = await import('../src/policy.ts');
  const { readConfig } = await import('./fixtures.mjs');
  const raw = JSON.parse(readConfig('automatic'));
  assert.equal(parsePolicy(JSON.stringify(raw)).boundaryChecks, undefined);
  assert.throws(() => parsePolicy(JSON.stringify({ ...raw, boundaryChecks: 'yes' })), {
    code: 'boundary_checks',
  });
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  const bodies = [];
  const request = f.hooks.request;
  f.hooks.request = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return request(url, opts);
  };
  let calls = 0;
  f.hooks.runner = (d, image, stage) => {
    if (stage.name === 'boundary') calls++;
    return { ok: true };
  };
  await f.run();
  const c = await f.read();
  assert(c.evidence.reviewed && c.evidence.reviewed === c.evidence.validated);
  assert.equal(calls, 0);
  assert.equal(c.execution.boundaryProof, undefined);
  const review = bodies.at(-1);
  assert.equal(review.text.format.schema.properties.boundaries, undefined);
  assert.doesNotMatch(JSON.stringify(review), /boundaries|경계 선언/);
});
test('요구사항 인용의 공백 차이는 같은 문장으로 본다', async (t) => {
  const f = prepare(t, [{ ...probe, requirement: ' 뺄셈   추가\n' }]);
  f.hooks.runner = (d, image, stage) =>
    stage.name === 'boundary' ? { ok: true, observed: JSON.parse(probe.expected) } : { ok: true };
  await f.run();
  const c = await f.read();
  assert(c.evidence.reviewed && c.evidence.reviewed === c.evidence.validated);
  assert.equal(c.execution.boundaryProof.checks, 1);
});
test('경계 근거 보류 후 같은 후보를 다시 리뷰할 수 있다', async (t) => {
  const f = prepare(t, []);
  let reviews = 0,
    developments = 0;
  f.local.respond = (dev, r) => {
    if (dev) return ++developments && r;
    return { ...r, boundaries: reviews++ ? [] : [{ ...probe, kind: 'unclear' }] };
  };
  await f.run();
  const held = await f.read();
  assert.equal(held.execution.reasonCode, 'boundary_unverified');
  assert(!held.evidence.reviewed);
  const d = await f.run('issue', { resume: true, actor: 'maintainer', runId: 124 });
  assert.equal(d.action, 'queue_merge', d.reason);
  const end = await f.read();
  assert.equal(end.evidence.head, held.evidence.head);
  assert.equal(end.evidence.reviewed, end.evidence.validated);
  assert.equal(developments, 1);
  assert.equal(reviews, 2);
});
test(
  'Docker에서 표준 출력에 로그를 남기는 함수의 반환값도 확인한다',
  { skip: process.env.TEST_DOCKER !== '1' },
  (t) => {
    const f = fixture(t);
    const d = fs.mkdtempSync(join(tmpdir(), 'probe-'));
    t.after(() => fs.rmSync(d, { recursive: true, force: true }));
    fs.mkdirSync(join(d, 'src'));
    fs.writeFileSync(
      join(d, probe.path),
      `export const logs=(a,b)=>{console.log('debug');return a-b};
 export const forged=(a,b)=>{console.log('00000000-0000-4000-8000-000000000000'+'9');return a-b};
 export const late=(a,b)=>{setTimeout(()=>console.log('late'),0);return a-b};
 export const digit=()=>{setTimeout(()=>process.stdout.write('2'),0);return 1};
 export const exit=()=>{process.on('exit',()=>process.stdout.write('2'));return 1};`,
    );
    const run = (entry) => observe(d, f.rt.config, probe.path, entry, [1, 2]);
    assert.equal(run('logs'), -1);
    assert.equal(run('forged'), -1);
    // Output after the result would otherwise extend it: 1 followed by 2 must not read as 12.
    for (const entry of ['late', 'digit', 'exit'])
      assert.throws(() => run(entry), { code: 'validation_unavailable' });
  },
);

for (const later of ['unclear', 'unavailable', 'unavailable-first', 'redeclared'])
  test(
    '재현한 경계 위반은 수정으로 전달하되 함께 나온 ' + later + ' 항목은 확인 전까지 승인을 막는다',
    async (t) => {
      const f = prepare(t, []);
      const second = { ...probe, args: '[5,2]', expected: '3' };
      let reviews = 0,
        developments = 0;
      const feedback = [];
      f.local.respond = (dev, r, body) => {
        if (!dev)
          return reviews++
            ? { ...r, boundaries: later === 'redeclared' ? [second] : [] }
            : {
                ...r,
                boundaries:
                  later === 'unavailable-first'
                    ? [second, probe]
                    : [probe, later === 'unclear' ? { ...probe, kind: 'unclear' } : second],
              };
        if (++developments === 1)
          return {
            ...r,
            edits: [
              {
                path: probe.path,
                before: 'a + b;',
                after: 'a + b;\nexport const subtract = (a,b) => a + b; // bad',
              },
            ],
          };
        feedback.push(body.includes('boundaryFailures'));
        return { ...r, edits: [{ path: probe.path, before: 'a + b; // bad', after: 'a - b;' }] };
      };
      let calls = 0;
      f.hooks.runner = (dir, image, stage) => {
        if (stage.name !== 'boundary') return { ok: true };
        calls++;
        const firstInput =
          JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8')).args[0] === 1;
        if (!firstInput) throw new Halt('validation_unavailable', 'hidden');
        if (fs.readFileSync(join(dir, probe.path), 'utf8').includes('// bad')) {
          return { ok: true, observed: 3 };
        }
        return { ok: true, observed: -1 };
      };
      const d = await f.run();
      const c = await f.read();
      assert.deepEqual(feedback, [true]);
      // The repair is requested once. A condition that could not run is tried again on the repaired
      // candidate, before any further review; an unclear one waits for a usable declaration.
      assert.equal(calls, later === 'unclear' ? 2 : 4);
      assert.equal(developments, 2);
      assert.equal(reviews, later === 'unclear' ? 2 : 1);
      assert.equal(c.usage.boundary_failures, 1);
      assert.notEqual(d.action, 'queue_merge');
      assert.equal(
        c.execution.reasonCode,
        later === 'unclear' ? 'boundary_unverified' : 'validation_unavailable',
      );
      assert.equal(
        c.execution.boundaryHold,
        later === 'unclear' ? 'condition_unresolved' : undefined,
      );
      assert(!c.evidence.reviewed);
    },
  );
test('같은 후보에서 재현한 경계 위반은 다음 리뷰의 승인만으로 해제되지 않는다', async (t) => {
  const { verifyBoundaries } = await import('../src/boundary.ts');
  const f = prepare(t, []);
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  const s = { base, head, counts: {} };
  const dir = fs.mkdtempSync(join(tmpdir(), 'probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(join(dir, 'src'));
  fs.writeFileSync(join(dir, probe.path), 'x');
  const work = { dir, reviewText: (ref) => (ref === base ? 'old' : 'x\nnew') };
  const review = (status, boundaries) => ({ status, verdict: 'approve', findings: [], boundaries });
  const run = (r, state = s) =>
    verifyBoundaries(r, state, f.rt.config, work, probe.requirement, () => ({
      ok: true,
      observed: 3,
    }));
  const first = review('pass', [probe]);
  assert.equal(run(first).length, 1);
  assert.equal(first.status, 'changes_requested');
  assert.deepEqual(s.boundaryProof, { base, head, checks: 1, failures: 1, covered: 0 });
  // The repair was not started, for instance because a budget was spent, and a person asks again.
  assert.throws(() => run(review('pass', [])), { code: 'boundary_unverified' });
  assert.equal(s.boundaryProof.failures, 1);
  assert.deepEqual(run(review('changes_requested', [])), []);
  // A new candidate starts without the earlier count.
  const next = { ...s, head: 'c'.repeat(40) };
  assert.deepEqual(run(review('pass', []), next), []);
  assert.equal(next.boundaryProof.failures, 0);
});

for (const fixed of [false, true])
  test(
    '위반한 입력을 보완 후보에서 재검사한다 · ' + (fixed ? '실제 수정' : '주석만 수정'),
    { skip: process.env.TEST_DOCKER !== '1' },
    async (t) => {
      const f = prepare(t, []);
      f.hooks.runner = undefined;
      let dev = 0,
        rev = 0;
      f.local.respond = (isDev, r) => {
        if (!isDev)
          return { ...r, boundaries: rev++ ? [] : [probe, { ...probe, kind: 'unclear' }] };
        if (++dev === 1)
          return {
            ...r,
            edits: [{ ...r.edits[0], after: r.edits[0].after.replace('a - b;', 'a + b;') }],
          };
        return {
          ...r,
          edits: [
            {
              path: probe.path,
              before: 'export const subtract = (a, b) => a + b;',
              after: fixed
                ? 'export const subtract = (a, b) => a - b;'
                : '// comment only\nexport const subtract = (a, b) => a + b;',
            },
          ],
        };
      };
      const result = await f.run();
      const c = await f.read();
      assert.equal(c.usage.boundary_checks, fixed ? 2 : 3);
      assert.equal(c.usage.boundary_failures, fixed ? 1 : 3);
      assert.equal(rev, fixed ? 2 : 1);
      if (fixed) {
        // The violation is repaired and replayed. The unclear condition beside it still stands.
        assert.equal(c.execution.boundaryProof.checks, 1);
        assert.notEqual(result.action, 'queue_merge');
        assert.equal(c.execution.reasonCode, 'boundary_unverified');
        assert.equal(c.execution.boundaryHold, 'condition_unresolved');
        assert(!c.evidence.reviewed);
      } else {
        assert.equal(c.execution.reasonCode, 'regression_unclear');
        assert(!c.evidence.reviewed);
      }
    },
  );
for (const reverse of [false, true]) {
  test('상충하는 기대값은 실행 전에 보류 · ' + reverse, async (t) => {
    const cases = [probe, { ...probe, expected: '3' }];
    const f = prepare(t, reverse ? cases.reverse() : cases);
    let runs = 0;
    f.hooks.runner = (_d, _i, stage) => {
      if (stage.name === 'boundary') runs++;
      return { ok: true, observed: -1 };
    };
    await f.run();
    const c = await f.read();
    assert.equal(runs, 0);
    assert.equal(c.execution.reasonCode, 'boundary_unverified');
    assert.equal(c.usage.requests, 2);
    assert(!c.evidence.reviewed);
  });
}
test('이전 위반을 보완 후보에서 실행할 수 없으면 게시를 막는다', async (t) => {
  const f = prepare(t, []);
  let dev = 0,
    rev = 0,
    calls = 0;
  f.local.respond = (isDev, r) => {
    if (!isDev) return { ...r, boundaries: rev++ ? [] : [probe] };
    if (++dev === 1) return r;
    return { ...r, edits: [{ path: probe.path, before: 'a - b;', after: 'Number(a) - b;' }] };
  };
  f.hooks.runner = (_d, _i, stage) => {
    if (stage.name !== 'boundary') return { ok: true };
    if (++calls === 1) return { ok: true, observed: 3 };
    throw new Halt('validation_timeout', 'not-public');
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'validation_timeout');
  assert.equal(c.evidence.head, c.execution.boundaryProof.head);
  assert.equal(rev, 1);
  assert(!c.evidence.reviewed);
  assert(!JSON.stringify(c).includes('not-public'));
});
