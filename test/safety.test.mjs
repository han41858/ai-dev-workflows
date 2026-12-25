import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  symlinkSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { allowed, charge, parsePolicy, decide, proof, Halt } from '../src/policy.ts';
import { edit, validate, docker, diagnosticCodes, diagnosticLocations } from '../src/workspace.ts';
import { run } from '../src/pipeline.ts';
import { project, readConfig } from './fixtures.mjs';
const policy = parsePolicy(readConfig('automatic'));
function work(t) {
  const dir = mkdtempSync(join(tmpdir(), 'safe-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/one'), 'one');
  writeFileSync(join(dir, 'src/two'), 'two two');
  return dir;
}
test('필수 검사·이미지·기준 누락은 금지하고 구형 개발자·머지 설정을 거부한다', () => {
  const raw = JSON.parse(readConfig('manual'));
  for (const [key, value] of [
    ['checks', []],
    ['format', null],
    ['image', 'node:24'],
    ['base', ''],
    ['ci', { jobs: [], workflow: 'ci.yml' }],
    ['merge', 'enabled'],
    ['developer', ''],
  ]) {
    assert.throws(() => parsePolicy(JSON.stringify({ ...raw, [key]: value })), Halt);
  }
  delete raw.merge;
  assert.equal(parsePolicy(JSON.stringify(raw)).version, 2);
});
test('보호 경로, 저장소 탈출과 심볼릭 링크를 거부한다', (t) => {
  for (const path of [
    'src/../secret',
    'src/internal/a',
    'src/.env',
    'src/.github/workflows/deploy.yml',
    '/src/out',
    'src/.git/hooks/a',
    'src/x.pem',
    'src/AGENTS.md',
    'src/.npmrc',
    'src/a\\b',
  ]) {
    assert.equal(allowed(path, policy), false, path);
  }
  const dir = work(t);
  symlinkSync(dir, join(dir, 'src/link'));
  assert.throws(() => edit(dir, [{ path: 'src/link/new', before: null, after: 'test' }], policy), {
    code: 'unsafe_file',
  });
});
test('여러 파일의 누락·중복 원문을 함께 알리고 정상 편집도 부분 적용하지 않는다', (t) => {
  const dir = work(t);
  const edits = [
    { path: 'src/new', before: null, after: 'ok' },
    { path: 'src/one', before: 'stale', after: 'ok' },
    { path: 'src/two', before: 'two', after: 'ok' },
  ];
  assert.throws(() => edit(dir, edits, policy), /one.*\nt?src\/two/);
  assert.equal(existsSync(join(dir, 'src/new')), false);
  assert.equal(readFileSync(join(dir, 'src/one'), 'utf8'), 'one');
});
test('변경된 파일만 포맷하고 범위 밖 변경 또는 검사 실패 시 원래 파일을 보존한다', (t) => {
  const dir = work(t);
  const changes = new Map([['src/one', 'changed']]);
  assert.throws(
    () =>
      validate(dir, changes, policy, (copy, _image, step, changed) => {
        assert.equal(step.name, 'format');
        assert.deepEqual(changed, ['src/one']);
        writeFileSync(join(copy, 'src/two'), 'bad');
        return { ok: true };
      }),
    { code: 'format_scope' },
  );
  const result = validate(dir, changes, policy, (copy, _image, step) => {
    if (step.name === 'format') writeFileSync(join(copy, 'src/one'), 'formatted');
    return { ok: true };
  });
  assert.equal(result.get('src/one'), 'formatted');
  assert.equal(readFileSync(join(dir, 'src/one'), 'utf8'), 'one');
  assert.throws(
    () =>
      validate(dir, changes, policy, (copy, _image, step) => ({
        ok: step.name === 'format' || copy === dir,
        diagnosis: 'TS1234',
      })),
    { code: 'check_test' },
  );
});
test(
  '격리 실행에서 호스트 비밀과 외부 네트워크를 차단하고 원본 마운트를 보호한다',
  { skip: process.env.TEST_DOCKER !== '1' },
  (t) => {
    const dir = work(t);
    process.env.TEST_CANDIDATE_SENTINEL = 'fixture';
    const result = docker(
      dir,
      policy.image,
      {
        name: 'sandbox',
        timeoutSeconds: 45,
        command:
          'test -z "$TEST_CANDIDATE_SENTINEL" && test ! -w /candidate/src/one && test ! -e /sys/class/net/eth0 && test ! -e /var/run/docker.sock',
      },
      [],
    );
    assert.equal(result.ok, true, result.diagnosis);
  },
);
test('단계가 되돌아가도 보완 한도와 전체 예산을 초기화하지 않는다', () => {
  const state = { counts: {} };
  for (const step of ['syntax', 'test', 'syntax']) {
    charge(state, step, 2);
    charge(state, 'repairs', 3);
  }
  const previous = JSON.parse(JSON.stringify(state));
  assert.throws(() => charge(previous, 'syntax', 2), { code: 'budget_exhausted' });
  assert.throws(() => charge(previous, 'repairs', 3), { code: 'budget_exhausted' });
});
test('서로 다른 HEAD와 기준의 증거, CI 취소, 승인 누락으로는 머지하지 않는다', () => {
  const state = {
    head: 'h',
    base: 'a',
    status: 'waiting_merge',
    reviewed: proof('a', 'h'),
    validated: proof('a', 'h'),
  };
  const current = {
    currentHead: 'h',
    latestBase: 'a',
    autoApproved: true,
    manual: false,
    ci: 'pass',
  };
  assert.equal(decide(state, current), 'merge');
  for (const [patch, expected] of [
    [{ stopped: true }, 'stopped'],
    [{ currentHead: 'old' }, 'needs_human'],
    [{ ci: 'cancelled' }, 'needs_human'],
    [{ ci: 'unknown' }, 'waiting_ci'],
    [{ latestBase: 'b' }, 'refresh'],
    [{ autoApproved: false }, 'manual'],
  ]) {
    assert.equal(decide(state, { ...current, ...patch }), expected);
  }
  assert.equal(decide({ ...state, status: 'needs_human' }, current), 'hold');
});
test('권한·모델·승인 시점 오류는 유료 요청과 게시 전에 중단한다', async (t) => {
  for (const cause of ['missing_model', 'target_access', 'scope_changed']) {
    const { local, rt, hooks } = project(t, 'manual');
    if (cause === 'missing_model') delete process.env.AI_CLAUDE_MODEL;
    if (cause === 'scope_changed') rt.repo.lastEdit = async () => new Date().toISOString();
    if (cause === 'target_access')
      rt.pub.access = async () => {
        throw new Halt('target_access', '권한 확인');
      };
    assert.equal((await run(rt, 'develop', hooks)).reasonCode, cause);
    assert.equal(local.modelCalls, 0);
    assert.equal(local.prCount, 0);
  }
});
test('검사 도구를 사용할 수 없으면 게시하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => {
    throw new Halt('validation_unavailable', '검사 환경 누락');
  };
  const state = await run(rt, 'develop', hooks);
  assert.equal(state.reasonCode, 'validation_unavailable');
  assert.equal(state.failureKind, 'environment');
  assert.equal(state.counts.repairs ?? 0, 0);
  assert.equal(local.prCount, 0);
  assert.equal(await rt.repo.head('ai/issue-7'), null);
});
test('실패 후보 전체와 정제된 진단을 다음 요청에 전달하고 검증 성공 후 한 번 게시한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  let failed = false,
    corrected = false;
  const request = hooks.request;
  hooks.request = async (url, options) => {
    if (local.modelCalls === 1) {
      const context = JSON.parse(JSON.parse(options.body).input[1].content);
      assert.equal(context.previousCandidate.edits[0].before, 'a + b;');
      assert.equal(context.previousCandidate.diagnosis, 'test TS1234');
      corrected = true;
    }
    return request(url, options);
  };
  hooks.runner = (_dir, _image, stage) => {
    if (stage.name === 'test' && !failed) {
      failed = true;
      return { ok: false, diagnosis: 'test TS1234' };
    }
    return { ok: true };
  };
  const state = await run(rt, 'develop', hooks);
  assert.equal(state.counts.repairs, 1);
  assert.equal(corrected, true);
  assert.equal(local.prCount, 1);
});
test('자동 머지 전 최신 필수 검사 강제가 없으면 머지하지 않는다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  await run(rt, 'develop', hooks);
  const list = rt.repo.list;
  rt.repo.list = (path) => (path.startsWith('/rules/') ? [] : list(path));
  const held = await run(rt, 'complete', hooks);
  assert.equal(held.reasonCode, 'strict_checks');
  // The PR and its checks are already published. Only the merge is withheld for a person.
  assert.equal(held.status, 'needs_human');
  assert.equal(local.prCount, 1);
  assert.equal(local.pr.draft, false);
  assert.equal(local.mergeCount, 0);
});

for (const scenario of [
  '동일 오류',
  '다른 오류',
  '파일명만 일치',
  '편집 키 순서 변경',
  '다른 편집',
]) {
  test('반복 검사 진단 구분 · ' + scenario, async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    const repeat = ['동일 오류', '편집 키 순서 변경'].includes(scenario);
    rt.config.limits.stageRepairs = 3;
    let attempts = 0;
    local.respond = (dev, result) => {
      if (dev && attempts >= 2) {
        const { path, before, after } = result.edits[0];
        if (scenario === '편집 키 순서 변경') result.edits[0] = { after, before, path };
        if (scenario === '다른 편집') result.edits[0].after = after + ' ';
      }
      return result;
    };
    hooks.runner = (_dir, _image, stage) => {
      if (stage.name !== 'test' || ++attempts % 2 === 0 || attempts > 4) return { ok: true };
      return {
        ok: false,
        hasDiagnosticCode: scenario !== '파일명만 일치',
        diagnosis:
          scenario === '파일명만 일치'
            ? 'test exit 1 src/TS1234.ts'
            : 'test exit 1 src/sum.mjs ' +
              (attempts === 1 || scenario !== '다른 오류' ? 'TS1234' : 'TS5678'),
      };
    };
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.counts.repairs, repeat ? 1 : 2);
    assert.equal(s.lastRepair.result, repeat ? 'repeated' : 'passed');
    assert.equal(local.prCount, repeat ? 0 : 1);
    if (repeat) assert.equal(s.reasonCode, 'repeated_validation');
    assert.doesNotMatch(local.comment.body, /TS1234|TS5678/);
  });
}

test('실행 오류 분류는 정해진 범주만 사용한다', async () => {
  const { failureKind } = await import('../src/diagnostic.ts');
  assert.equal(failureKind(new Error('비공개'), 'execution_error', 'development'), 'model_step');
  assert.equal(
    failureKind({ cause: { code: 'ETIMEDOUT' } }, 'execution_error', 'review'),
    'timeout',
  );
  assert.equal(failureKind({ code: 'ECONNRESET' }, 'execution_error', 'review'), 'environment');
  assert.equal(failureKind({}, 'execution_error', 'preflight'), 'unknown');
  assert.equal(
    failureKind(new Halt('provider_timeout', ''), 'provider_timeout', 'development'),
    'timeout',
  );
  assert.equal(
    failureKind(new Halt('provider_transport', ''), 'provider_transport', 'review'),
    'model_step',
  );
  assert.equal(
    failureKind(new Halt('invalid_result', ''), 'invalid_result', 'development'),
    'model_step',
  );
});
test('CI 후속 검사를 개발자에게 전달하고 후보와 기준 검사 모두 실패하면 게시를 차단한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.respond = (dev, result, body) => {
    if (dev) assert.match(body, /postSubmissionCI/);
    return result;
  };
  hooks.runner = (_dir, _image, step) => ({ ok: step.name !== 'test', diagnosis: 'test TS1234' });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.reasonCode, 'baseline_failed');
  assert.equal(s.failureKind, 'validation');
  assert.equal(local.prCount, 0);
});

test('진단 코드를 추출할 때 변경 파일명과 실제 오류를 구분한다', () => {
  const paths = ['src/TS1234.ts', 'ERR_FAKE.js', 'src/TypeError.js'];
  assert.deepEqual(diagnosticCodes('src/TS1234.ts ERR_FAKE.js src/TypeError.js', paths), []);
  assert.deepEqual(
    diagnosticCodes(
      'src/TS1234.ts: error TS1234 ERR_FAKE.js E1234 ERR_HTTP2_INVALID_HEADER_VALUE AssertionError TypeError',
      paths,
    ),
    ['TS1234', 'E1234', 'ERR_HTTP2_INVALID_HEADER_VALUE', 'AssertionError', 'TypeError'],
  );
});

test('진단 위치는 변경 파일의 검증된 줄 번호만 추출한다', () => {
  const changed = ['src/sum.mjs', 'src/sum.ts', 'src/app.py', 'src/plain.js'];
  const lines = [
    'at src/sum.mjs:12:4',
    'src/sum.ts(8,3): error TS2322',
    'File "/tmp/project/src/app.py", line 27, in main',
    'failed inside src/plain.js without line',
    'src/untracked.mjs:99',
  ].join('\n');
  assert.deepEqual(diagnosticLocations(lines, changed), [
    'src/sum.mjs:12',
    'src/sum.ts:8',
    'src/app.py:27',
    'src/plain.js',
  ]);
});

test('모델이 유효하지 않은 JSON을 반복하면 invalid_result·model_step으로 중단한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.request = async () =>
    Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{broken' }] }],
    });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'invalid_result');
  assert.equal(s.failureKind, 'model_step');
  assert.equal(local.prCount, 0);

  const p2 = project(t, 'automatic');
  let call = 0;
  p2.hooks.request = async () =>
    Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text:
                ++call === 1
                  ? JSON.stringify({
                      status: 'in_progress',
                      title: '',
                      summary: '중간 편집',
                      reasonDetailCode: 'none',
                      edits: [{ path: 'src/sum.mjs', before: 'a + b;', after: 'a + b; // tmp' }],
                    })
                  : '{broken',
            },
          ],
        },
      ],
    });
  const s2 = await run(p2.rt, 'develop', p2.hooks);
  assert.equal(s2.status, 'needs_human');
  assert.equal(s2.reasonCode, 'invalid_result');
  assert.match(s2.reason, /중간 제출 1회/);
  assert.match(s2.reason, /수동 재개하세요/);
  assert.doesNotMatch(s2.reason, /이슈를 독립적으로 검증 가능한 단위로 나누어/);
});

test(
  '실제 Docker 검사 시간 초과는 보완 차감과 게시 없이 timeout으로 기록한다',
  { skip: process.env.TEST_DOCKER !== '1' },
  async (t) => {
    const { local, rt, hooks } = project(t, 'automatic');
    rt.config.format = { ...rt.config.format, command: 'sleep 10', timeoutSeconds: 1 };
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.reasonCode, 'validation_timeout');
    assert.equal(s.failureKind, 'timeout');
    assert.equal(s.counts.repairs ?? 0, 0);
    assert.equal(local.prCount, 0);
    assert.equal(await rt.repo.head('ai/issue-7'), null);
  },
);
test('기준 검사는 통과해도 후보만 계속 실패하면 보완 상한에서 게시를 차단한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  rt.config.limits.stageRepairs = 1;
  let checks = 0;
  hooks.runner = (_dir, _image, step) => ({
    ok: step.name !== 'test' || ++checks % 2 === 0,
    diagnosis: 'test exit 1',
  });
  const s = await run(rt, 'develop', hooks);
  assert.equal(checks, 4);
  assert.equal(s.reasonCode, 'budget_exhausted');
  assert.equal(s.lastRepair.reason, 'check_test');
  assert.equal(s.lastRepair.result, 'failed');
  assert.equal(local.prCount, 0);
  assert.equal(await rt.repo.head('ai/issue-7'), null);
});
test('중단 예외는 원인에 시간 제한 근거가 있을 때만 timeout으로 분류한다', async () => {
  const { failureKind } = await import('../src/diagnostic.ts');
  const abort = (cause) => Object.assign(new Error('abort', { cause }), { code: 'ABORT_ERR' });
  for (const cause of [new DOMException('', 'TimeoutError'), { code: 'ETIMEDOUT' }])
    assert.equal(failureKind(abort(cause), 'execution_error', 'development'), 'timeout');
  assert.equal(failureKind(abort(undefined), 'execution_error', 'development'), 'unknown');
});
