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
const path = 'src/sum.mjs',
  suite = 'test/public.test.mjs';
const evidence = '// SEVEN_PUBLIC_CHECKS\n';
const boundary = {
  kind: 'probe',
  path,
  line: 2,
  entry: 'subtract',
  requirement: '뺄셈 추가',
  args: '[3,7]',
  expected: '-4',
  check: '',
};
for (const scenario of [
  'targeted',
  'weaken',
  'delete',
  'probe',
  'unstable',
  'unavailable',
  'limit',
]) {
  test('직전 후보의 7건 중 2건 회귀 차단 ' + scenario, async (t) => {
    const f = fixture(t);
    f.rt.config.modelProfile = 'balanced';
    f.rt.config.boundaryChecks = true;
    if (scenario === 'targeted') f.rt.config.checks[0].command = 'node check.mjs "$@"';
    if (scenario === 'limit') f.rt.config.limits.repairs = 1;
    let dev = 0,
      rev = 0,
      replay = 0;
    const trace = [];
    f.local.respond = (isDev, r, body) => {
      if (!isDev) {
        if (rev++) return r;
        return {
          ...r,
          status: 'changes_requested',
          verdict: 'minor',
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
          boundaries: [boundary],
        };
      }
      dev++;
      if (dev === 1)
        return { ...r, edits: [...r.edits, { path: suite, before: null, after: evidence }] };
      if (dev === 3) trace.push(body.includes('숫자 변환 누락'), body.includes('회귀'));
      return {
        ...r,
        edits: [
          {
            path,
            before: 'a - b;',
            after: dev === 2 ? 'Number(a) - b; // faulty' : 'Number(a) - b;',
          },
          ...(dev === 2 && !['probe', 'targeted'].includes(scenario)
            ? [
                {
                  path: suite,
                  before: evidence,
                  after: scenario === 'delete' ? null : '// weaker\n',
                },
              ]
            : []),
        ],
      };
    };
    f.hooks.runner = (dir, img, stage, paths) => {
      const faulty = fs.readFileSync(join(dir, path), 'utf8').includes('// faulty');
      if (stage.name === 'boundary') {
        replay++;
        return { ok: true, observed: scenario === 'probe' && faulty ? 4 : -4 };
      }
      if (
        stage.name === 'test' &&
        (scenario !== 'targeted' || paths.includes(suite)) &&
        fs.existsSync(join(dir, suite)) &&
        fs.readFileSync(join(dir, suite), 'utf8') === evidence
      ) {
        const passed = Array.from(
          { length: 7 },
          (_, i) => i < 5 || !faulty || scenario === 'probe',
        ).filter(Boolean).length;
        if (dev === 2 && scenario === 'unstable')
          return { ok: false, diagnosis: 'hidden-original' };
        if (faulty && scenario === 'unavailable')
          throw new Halt('validation_unavailable', 'hidden-original');
        if (passed !== 7) return { ok: false, diagnosis: 'hidden-original' };
      }
      return { ok: true };
    };
    await f.run();
    const c = await f.read();
    assert(!JSON.stringify(c).includes('SEVEN_PUBLIC_CHECKS'));
    assert(!JSON.stringify(c).includes('hidden-original'));
    if (['unstable', 'unavailable', 'limit'].includes(scenario)) {
      if (scenario === 'unstable') assert.equal(c.execution.reasonCode, 'regression_unclear');
      assert.equal(rev, 1);
      assert(!c.evidence.reviewed);
      assert.equal(dev, 2);
    } else {
      assert.equal(dev, 3);
      assert.equal(rev, 2);
      assert.deepEqual(trace, [true, true]);
      assert(replay >= 2);
      assert.equal(c.usage.check_regression, 1);
      assert(c.evidence.reviewed && c.evidence.reviewed === c.evidence.validated);
      assert.ok(c.execution.regressions);
    }
  });
}

for (const mode of ['ci', 'base', 'grant']) {
  test('저장한 경계 검사를 재개 후 새 후보에 적용 ' + mode, async (t) => {
    const f = fixture(t);
    f.rt.config.modelProfile = 'balanced';
    f.rt.config.boundaryChecks = true;
    let dev = 0,
      rev = 0,
      n = 0;
    f.local.respond = (isDev, r) => {
      if (!isDev) {
        if (rev++ === 0) return { ...r, boundaries: [boundary] };
        f.local.ci = 'pass';
        return r;
      }
      if (++dev === 1) return r;
      return {
        ...r,
        edits: [{ path, before: 'a - b;', after: dev === 2 ? 'a + b;' : 'Number(a) - b;' }],
      };
    };
    f.hooks.runner = (d, img, stage) => {
      if (stage.name !== 'boundary') return { ok: true };
      return { ok: true, observed: ++n === 2 ? 4 : -4 };
    };
    await f.run();
    const initial = await f.read();
    assert(initial.execution.regressions);
    if (mode === 'base') {
      f.local.advance();
      await f.run('issue', { runId: 124 });
    } else {
      f.local.ci = 'fail';
      assert.equal((await f.run('followup')).reason, 'ci_failed');
      const { head, base, pullNumber: pr } = initial.evidence;
      const note =
        mode === 'grant'
          ? 'approve-ci:' +
            JSON.stringify({
              issue: 7,
              head,
              base,
              pr,
              source: '91/1',
              requirement: '추가 승인 조건',
            })
          : '조건 확인';
      await f.run('issue', {
        runId: 124,
        resume: true,
        actor: 'maintainer',
        ciAttempt: '91/1',
        note,
      });
    }
    const end = await f.read();
    if (mode === 'ci') {
      assert.equal(dev, 3);
      assert.equal(rev, 2);
      assert.notEqual(end.evidence.reviewed, initial.evidence.reviewed);
      assert.equal(end.evidence.reviewed, end.evidence.validated);
    } else {
      assert.equal(end.execution.reasonCode, 'regression_unclear');
      assert.equal(end.evidence.head, initial.evidence.head);
      assert.equal(rev, 1);
    }
    assert(n >= 2);
  });
}

test(
  '실제 Node 검사 7건 중 2건을 깨뜨린 후보는 테스트 삭제 후에도 게시할 수 없다',
  { skip: process.env.TEST_DOCKER !== '1' },
  async (t) => {
    const f = fixture(t);
    f.rt.config.modelProfile = 'balanced';
    f.rt.config.boundaryChecks = true;
    f.hooks.runner = undefined;
    let dev = 0,
      rev = 0;
    const source =
      "import {test} from 'node:test';import assert from 'node:assert/strict';import {subtract} from '../src/sum.mjs';\nfor(const a of [-2,-1,0,1,2,3,4])test(String(a),()=>assert.equal(subtract(a,1),a-1));\n";
    f.local.respond = (isDev, r) => {
      if (!isDev)
        return rev++
          ? r
          : {
              ...r,
              status: 'changes_requested',
              verdict: 'minor',
              findings: [
                {
                  level: 'blocker',
                  path,
                  line: 2,
                  defect: '타입',
                  impact: '입력',
                  fix: '명시 변환',
                  evidence: '누락',
                },
              ],
            };
      if (++dev === 1)
        return { ...r, edits: [...r.edits, { path: suite, before: null, after: source }] };
      return {
        ...r,
        edits: [
          { path, before: 'a - b;', after: dev === 2 ? 'Math.abs(a) - b;' : 'Number(a) - b;' },
          ...(dev === 2 ? [{ path: suite, before: source, after: null }] : []),
        ],
      };
    };
    await f.run();
    const c = await f.read();
    assert.equal(dev, 3);
    assert.equal(rev, 2);
    assert.equal(c.usage.check_regression, 1);
    assert.ok(c.evidence.reviewed && c.evidence.reviewed === c.evidence.validated);
  },
);

test('리뷰 지적대로 테스트 기대값을 고친 후보는 회귀로 단정하지 않고 보류한다', async (t) => {
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  let dev = 0,
    rev = 0;
  f.local.respond = (isDev, r) => {
    if (!isDev) {
      rev++;
      return {
        ...r,
        status: 'changes_requested',
        verdict: 'minor',
        findings: [
          {
            level: 'blocker',
            path,
            line: 2,
            defect: '요구와 다른 결과이며 테스트 기대값도 잘못됨',
            impact: '오류',
            fix: '구현과 테스트 기대값 수정',
            evidence: '요구사항',
          },
        ],
      };
    }
    if (++dev === 1)
      return { ...r, edits: [...r.edits, { path: suite, before: null, after: '// EXPECT_V1\n' }] };
    return {
      ...r,
      edits: [
        { path, before: 'a - b;', after: 'a - b; // V2' },
        { path: suite, before: '// EXPECT_V1\n', after: '// EXPECT_V2\n' },
      ],
    };
  };
  f.hooks.runner = (dir, img, stage) => {
    if (stage.name !== 'test' || !fs.existsSync(join(dir, suite))) return { ok: true };
    const v2 = fs.readFileSync(join(dir, path), 'utf8').includes('// V2');
    return v2 === fs.readFileSync(join(dir, suite), 'utf8').includes('V2')
      ? { ok: true }
      : { ok: false, diagnosis: 'hidden-original' };
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'regression_unclear');
  assert.equal(c.usage.check_regression, 1);
  assert.equal(c.usage.repairs, 2);
  assert.equal(dev, 3);
  assert.equal(rev, 1);
  assert.equal(c.execution.lastRepair.result, 'repeated');
  assert(!JSON.stringify(c).includes('hidden-original'));
});

test('일반 검사 이름이 regression이어도 누적 검사 판정과 섞이지 않는다', async (t) => {
  const f = fixture(t);
  f.rt.config.modelProfile = 'balanced';
  f.rt.config.checks = [{ ...f.rt.config.checks[0], name: 'regression' }];
  let dev = 0;
  f.local.respond = (isDev, r) =>
    isDev && ++dev < 3
      ? { ...r, edits: [{ ...r.edits[0], after: r.edits[0].after + ' // faulty ' + dev }] }
      : r;
  f.hooks.runner = (dir, img, stage) =>
    stage.name === 'regression' && fs.readFileSync(join(dir, path), 'utf8').includes('// faulty')
      ? { ok: false, diagnosis: 'x' }
      : { ok: true };
  const d = await f.run();
  assert.equal(d.action, 'queue_merge', d.reason);
  const c = await f.read();
  assert.equal(dev, 3);
  assert.equal(c.usage.check_regression, 2);
});
