import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { parsePolicy } from '../src/policy.ts';
import { readMergePaths } from '../src/v3/merge-paths.ts';

const raw = JSON.parse(readConfig('automatic'));
const source = 'src/sum.mjs';
const sensitive = 'src/auth/session.mjs';
const plain = { status: 'modified', filename: source };
const added = { status: 'added', filename: sensitive };
function setup(t, files, settings = {}) {
  const f = fixture(
    t,
    'automatic',
    7,
    JSON.stringify({
      ...raw,
      manualMerge: ['src/auth/', 'src/settings.mjs'],
      ...settings,
    }),
  );
  const checks = { files, reads: 0, total: undefined, base: undefined, failure: false };
  const call = f.rt.repo.call;
  f.rt.repo.call = async (path, method, body, optional) => {
    if (path.startsWith('/compare/') && path.endsWith('?per_page=1&page=1')) {
      checks.reads++;
      const base = f.local.git('rev-parse', 'main');
      if (checks.failure) throw new Error('fixture API unavailable');
      return {
        status: 'ahead',
        base_commit: { sha: base },
        merge_base_commit: { sha: checks.base ?? base },
        files: checks.files,
      };
    }
    const r = await call(path, method, body, optional);
    if (path === '/pulls/8' && (!method || method === 'GET'))
      r.changed_files = checks.total ?? checks.files.length;
    return r;
  };
  return { ...f, checks };
}

test('정확한 파일과 디렉터리만 등록하고 설정을 생략할 수 있다', () => {
  for (const manualMerge of [
    null,
    'src/',
    ['*'],
    ['/src/'],
    ['src/../x'],
    ['src/', 'src/'],
    ['src//'],
    ['src/ x'],
  ])
    assert.throws(() => parsePolicy(JSON.stringify({ ...raw, manualMerge })), {
      code: 'manual_merge_config',
    });
  for (const manualMerge of [[], ['src/auth/', 'src/[id].ts', 'package-lock.json']])
    assert.deepEqual(parsePolicy(JSON.stringify({ ...raw, manualMerge })).manualMerge, manualMerge);
});

test('일반 변경은 자동 머지하고 빈 목록에서는 변경 비교를 요청하지 않는다', async (t) => {
  for (const settings of [{}, { manualMerge: [] }]) {
    const f = setup(t, [plain, { status: 'added', filename: 'src/auth.mjs' }], settings);
    assert.equal((await f.run()).action, 'queue_merge');
    assert.equal((await f.run('merge')).action, 'merge');
    assert.equal(f.local.mergeCount, 1);
    assert.equal(f.checks.reads > 0, !settings.manualMerge);
  }
});

test('혼합 변경 및 이동 전후 중 하나라도 대상이면 라벨 해제와 무관하게 보류한다', async (t) => {
  for (const file of [
    added,
    { status: 'removed', filename: sensitive },
    { status: 'renamed', filename: 'src/ordinary.mjs', previous_filename: sensitive },
    { status: 'renamed', filename: sensitive, previous_filename: 'src/ordinary.mjs' },
    { status: 'modified', filename: 'src/settings.mjs' },
  ]) {
    const f = setup(t, [plain, file]);
    const result = await f.run();
    assert.equal(result.reason, 'manual_merge_path');
    assert.equal((await f.read()).execution.status, 'waiting_merge');
    assert(f.local.reports.some((c) => /수동 머지 대상 1개/.test(c.body)));
    assert.equal((await f.run('merge')).reason, 'manual_merge_path');
    assert.equal(f.local.mergeCount, 0);
    assert.equal(f.local.modelCalls, 2);
  }
});

test('기본 허용과 기존 허용 목록에 같은 머지 보류를 적용하고 보호 경로는 차단한다', async (t) => {
  const f = setup(t, [plain, added], { allow: undefined, editPolicy: 'defaultAllow' });
  assert.equal((await f.run()).reason, 'manual_merge_path');
  const protectedFixture = setup(t, [plain, added], { protect: ['src/auth/'] });
  assert.equal((await protectedFixture.run()).reason, 'protected_path');
  assert.equal((await protectedFixture.read()).execution.status, 'needs_human');
  assert.equal(protectedFixture.local.mergeCount, 0);
});

test('불완전한 비교, 잘못된 기준, 이동 원본 누락과 조회 실패는 머지하지 않는다', async (t) => {
  for (const input of [
    { total: 2 },
    { total: 301 },
    { base: 'a'.repeat(40) },
    { failure: true },
    { files: [{ filename: source, status: 'renamed' }] },
    { files: [plain, plain] },
  ]) {
    const f = setup(t, [plain]);
    Object.assign(f.checks, input);
    assert.equal((await f.run()).reason, 'merge_paths_unknown');
    assert.equal((await f.run('merge')).reason, 'merge_paths_unknown');
    assert.equal(f.local.mergeCount, 0);
  }
  let fetched = 0;
  const pr = { number: 8, base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } };
  const api = {
    call: async () => {
      fetched++;
      return { ...pr, state: 'open', head: { sha: 'c'.repeat(40) } };
    },
  };
  assert.equal(await readMergePaths(api, raw, pr, pr.base.sha), undefined);
  assert.equal(fetched, 1);
});

test('머지 예약 이후 변경 근거가 달라지면 게시자 머지 요청을 보내지 않는다', async (t) => {
  const f = setup(t, [plain]);
  assert.equal((await f.run()).action, 'queue_merge');
  const call = f.rt.repo.call;
  f.rt.repo.call = async (path, method, body, optional) => {
    if (
      method === 'PATCH' &&
      path === '/issues/comments/1' &&
      body?.body?.includes('머지 차례 대기')
    )
      f.checks.files = [plain, added];
    return call(path, method, body, optional);
  };
  assert.equal((await f.run('merge')).action, 'release');
  assert.equal(f.local.mergeCount, 0);
});

test('수동으로 검증된 HEAD를 머지한 뒤 후속 대조가 같은 PR과 이슈를 완료한다', async (t) => {
  const f = setup(t, [plain, added]);
  assert.equal((await f.run()).reason, 'manual_merge_path');
  await f.rt.pub.call('/pulls/8/merge', 'PUT', { sha: f.local.pr.head.sha });
  await f.run('followup', { runId: 124 });
  assert.equal(f.local.closeCount, 1);
  assert.equal((await f.read()).execution.status, 'completed');
  assert.equal(f.local.modelCalls, 2);
});

test('리뷰 보완에서 민감 경로가 추가되면 새 HEAD의 전체 변경으로 보류한다', async (t) => {
  const f = setup(t, [plain]);
  let review = 0;
  let develop = 0;
  f.local.respond = (isDev, reply) => {
    if (isDev && ++develop === 2) {
      f.checks.files = [plain, added];
      return {
        ...reply,
        edits: [{ path: sensitive, before: null, after: 'export const safe = true;\n' }],
      };
    }
    if (!isDev && ++review === 1)
      return {
        ...reply,
        status: 'changes_requested',
        verdict: 'minor',
        findings: [
          {
            level: 'blocker',
            path: source,
            line: 2,
            defect: '보호 검사 누락',
            evidence: '누락',
            impact: '잘못된 결과',
            fix: '검사 추가',
          },
        ],
      };
    return reply;
  };
  assert.equal((await f.run()).reason, 'manual_merge_path');
  assert.equal(review, 2);
  assert.equal(develop, 2);
  assert.equal(f.local.mergeCount, 0);
  assert.match(f.local.git('show', 'ai/issue-7:' + sensitive), /export const safe/);
});
