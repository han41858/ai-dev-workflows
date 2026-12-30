import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// Keep synthetic review reports out of the real Actions step summary.
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
if (summaryPath !== undefined) {
  delete process.env.GITHUB_STEP_SUMMARY;
  after(() => {
    process.env.GITHUB_STEP_SUMMARY = summaryPath;
  });
}

const setup = (t, command) => {
  const f = fixture(t);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.format.command = command;
  const requests = [];
  const send = f.hooks.request;
  f.hooks.request = (url, o) => {
    const { input } = JSON.parse(o.body);
    const data = JSON.parse(input[1].content);
    if (data.candidateValidation)
      requests.push({ instructions: input[0].content, ...data.candidateValidation });
    return send(url, o);
  };
  return { ...f, requests };
};
test('100자 적용과 전달된 후보가 일치하고 두 리뷰어가 같은 근거를 받는다', async (t) => {
  const f = setup(t, 'prettier --write --print-width 100 "$@"');
  let formats = 0;
  f.hooks.runner = (_a, _b, _c, paths, format) => {
    if (format) {
      formats++;
      assert.deepEqual(paths, ['src/sum.mjs']);
    }
    return { ok: true };
  };
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(formats, 1);
  const [a, b] = f.requests;
  assert.deepEqual(a, b);
  assert.equal(a.format.result, 'passed');
  assert.equal(a.format.files[0].printWidth, 100);
  assert.equal(a.head, (await f.read()).evidence.head);
  assert.match(a.instructions, /80자.*가정/);
});
test('허용된 JSON 재정의만 해석하고 설정 원문과 셸 인자를 노출하지 않는다', async (t) => {
  const f = setup(t, 'prettier --config .prettierrc.json --write "$@"');
  f.rt.config.protect.push('.prettierrc.json');
  f.rt.config.reviewReadOnly = ['.prettierrc.json'];
  writeFileSync(
    f.local.dir + '/.prettierrc.json',
    JSON.stringify({
      printWidth: 80,
      private: 'do-not-copy',
      overrides: [{ files: 'src/*.mjs', options: { printWidth: 100 } }],
    }),
  );
  for (const args of [
    ['add', '.prettierrc.json'],
    ['commit', '-qm', 'config'],
  ])
    execFileSync('git', args, { cwd: f.local.dir });
  await f.run();
  assert.equal(f.requests[0].format.files[0].printWidth, 100);
  assert.doesNotMatch(JSON.stringify(f.requests), /do-not-copy/);
});
test('임의 래퍼와 옵션은 미확인이고 실패한 포맷은 리뷰까지 가지 않는다', async (t) => {
  const f = setup(t, 'node format.mjs --key hidden-158 "$@"');
  await f.run();
  assert.equal(f.requests[0].format.files[0].printWidth, null);
  assert.doesNotMatch(JSON.stringify(f.requests), /hidden-158/);
  const g = setup(t, 'prettier --write "$@"');
  g.rt.config.limits.repairs = 1;
  g.hooks.runner = (_a, _b, _c, _d, format) => ({ ok: !format, diagnosis: 'format failed' });
  await g.run();
  assert.equal(g.requests.length, 0);
  assert.equal(g.local.prCount, 0);
});

async function rereview(t, other) {
  const f = setup(t, 'prettier --write --print-width=100 "$@"');
  f.rt.config.modelProfile = 'balanced';
  let review = 0;
  f.local.respond = (dev, r) => {
    if (!dev) {
      if (review++) return r;
      return {
        ...r,
        status: 'changes_requested',
        verdict: 'minor',
        findings: [
          {
            level: 'blocker',
            path: 'src/sum.mjs',
            line: 2,
            defect: '입력 누락',
            evidence: '두 번째 인자 없음',
            impact: '잘못된 출력',
            fix: '기본값 지정',
          },
        ],
      };
    }
    if (review)
      return {
        ...r,
        edits: other
          ? [{ path: 'src/other.mjs', before: null, after: 'export const other = 1;\n' }]
          : [{ path: 'src/sum.mjs', before: '(a, b) => a - b', after: '(a, b = 0) => a - b' }],
      };
    return r;
  };
  const d = await f.run();
  assert.equal(d.action, 'queue_merge', d.reason);
  const [first, second] = f.requests;
  assert.notEqual(first.head, second.head);
  assert.equal(second.format.files[0].printWidth, 100);
  const { evidence, usage } = await f.read();
  assert.equal(evidence.formatProof.scope, evidence.reviewed);
  assert.equal(usage.repairs, 1);
  return second.format;
}
test('포맷 통과 뒤에도 기능 결함을 반영하고 새 HEAD의 대상만 재리뷰한다', async (t) => {
  const format = await rereview(t, false);
  assert.equal(format.files[0].targeted, true);
});
test('재리뷰는 이전 파일의 폭과 이번 포맷 대상 여부를 구분한다', async (t) => {
  const format = await rereview(t, true);
  assert.equal(format.omitted, 0);
  assert.deepEqual(
    format.files.map((x) => [x.path, x.printWidth, x.targeted]),
    [
      ['src/other.mjs', 100, true],
      ['src/sum.mjs', 100, false],
    ],
  );
});
test('동적 설정과 보호된 설정을 실행하거나 추측하지 않는다', async (t) => {
  const f = setup(t, 'prettier --write "$@"');
  writeFileSync(f.local.dir + '/prettier.config.js', 'throw Error("never-execute")');
  writeFileSync(f.local.dir + '/.prettierrc', '{"printWidth":123}');
  for (const args of [
    ['add', '.prettierrc', 'prettier.config.js'],
    ['commit', '-qm', 'config'],
  ])
    execFileSync('git', args, { cwd: f.local.dir });
  await f.run();
  assert.equal(f.requests[0].format.files[0].printWidth, null);
});

test('npx 실행에서 설정 없는 package.json은 건너뛰고 제외 가능성은 추정하지 않는다', async (t) => {
  for (const ignore of [false, true]) {
    const f = setup(t, 'npx prettier --write "$@"');
    const paths = ['package.json', '.prettierrc', '.gitignore'];
    writeFileSync(f.local.dir + '/.gitignore', 'node_modules/\n');
    if (ignore) paths.push('.prettierignore');
    f.rt.config.reviewReadOnly = paths;
    f.rt.config.protect.push(...paths);
    writeFileSync(f.local.dir + '/package.json', '{"name":"sample"}');
    writeFileSync(f.local.dir + '/.prettierrc', '{"printWidth":100}');
    if (ignore) writeFileSync(f.local.dir + '/.prettierignore', 'src/sum.mjs\n');
    for (const args of [
      ['add', ...paths],
      ['commit', '-qm', 'formatter'],
    ])
      execFileSync('git', args, { cwd: f.local.dir });
    await f.run();
    const format = f.requests[0].format;
    assert.equal(format.files[0].targeted, true);
    assert.equal(format.files[0].printWidth, 100);
    assert.equal(format.files[0].ignored, null);
  }
});

test('일반적인 .gitignore는 명령에 명시한 폭을 지우지 않는다', async (t) => {
  const f = setup(t, 'prettier --write --print-width 100 "$@"');
  writeFileSync(f.local.dir + '/.gitignore', 'node_modules/\n');
  execFileSync('git', ['add', '.gitignore'], { cwd: f.local.dir });
  execFileSync('git', ['commit', '-qm', 'ignore dependencies'], { cwd: f.local.dir });
  await f.run();
  const [file] = f.requests[0].format.files;
  assert.equal(file.source, 'command');
  assert.equal(file.printWidth, 100);
  assert.equal(file.ignored, null);
});

test('포맷 도구와 정형 스크립트는 호출만 식별하고 규칙이나 CI 결과는 추정하지 않는다', async (t) => {
  for (const [command, expected] of [
    ['eslint --fix "$@"', 'eslint --fix'],
    ['rustfmt --check "$@"', 'rustfmt --check'],
    ['npm run format:changed -- "$@"', 'npm run format:changed'],
    ['node scripts/format.mjs "$@"', 'node project format script'],
    ['eslint --fix "$@" && echo hidden-token', null],
  ]) {
    const f = setup(t, command);
    assert.equal((await f.run()).action, 'queue_merge');
    const evidence = f.requests[0];
    assert.equal(evidence.format.command, expected);
    assert.equal(evidence.format.files[0].printWidth, null);
    assert.equal(evidence.format.files[0].ignored, null);
    assert.deepEqual(evidence.postSubmissionCI, {
      workflow: f.rt.config.ci.workflow,
      requiredJobs: f.rt.config.ci.jobs,
      evidence: 'separate',
    });
    assert.match(evidence.instructions, /파일·요구사항별 검증 범위는 추정하지/);
    assert.match(evidence.instructions, /CI 실행 결과가 이 근거에 없다는 이유만으로 보류하지/);
    assert.match(evidence.instructions, /필수 CI는 엔진이 머지 전에 별도로 확인/);
    assert.doesNotMatch(JSON.stringify(evidence.format), /hidden-token/);
  }
});
