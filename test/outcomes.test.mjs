import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from '../src/github/journal.ts';
import { observeOutcomes, targetPreview, receipt } from '../src/outcome.ts';
import { report } from '../scripts/outcomes.ts';

const key = 'a'.repeat(32),
  head = 'b'.repeat(40),
  from = Date.parse('2026-01-02'),
  to = from + 86400000;
for (const repo of ['org/a', 'org/b'])
  test(repo + ' · 실행 성공과 개발 성과, 이력 공백, 재시도', () => {
    const runs = [];
    function add(issue, id, status, options = {}) {
      const {
        attempt = 1,
        prev,
        repairs = 0,
        preview = false,
        at = from + id * 1000,
        manual = false,
      } = options;
      const s = {
        repo,
        issue,
        runId: id,
        attempt,
        status,
        updatedAt: new Date(at).toISOString(),
        phase: preview ? 'preview' : 'development',
        counts: { repairs },
        head,
        pullNumber: 7,
        mergedSha: status === 'completed' ? head : undefined,
        reasonCode: preview
          ? 'waiting_preview'
          : status === 'needs_human'
            ? 'developer_blocked'
            : undefined,
        preview: preview ? { published: 'now', url: 'private', head } : undefined,
      };
      const body = id + '/' + attempt + '/' + runs.length;
      const line = receipt(s, key, prev, body, true, manual);
      runs.push({ id, attempt, at, conclusion: 'success', lines: [line, line] });
      return body;
    }
    const first = add(1, 1, 'waiting_dependency', { at: from - 1000, repairs: 1 });
    const shown = add(1, 2, 'waiting_merge', { preview: true, prev: first, repairs: 2 });
    const again = add(1, 2, 'waiting_merge', {
      preview: true,
      prev: shown,
      attempt: 2,
      repairs: 2,
    });
    add(1, 3, 'completed', { prev: again, manual: true, repairs: 2 });
    const stop = add(2, 4, 'needs_human');
    add(2, 5, 'waiting_merge', { prev: stop, preview: true });
    add(3, 6, 'waiting_dependency');
    add(4, 7, 'needs_human');
    add(5, 8, 'waiting_merge', { preview: true, prev: 'missing' });
    runs.push({
      id: 9,
      attempt: 1,
      at: from + 9000,
      conclusion: 'success',
      lines: ['public comment', runs[1].lines[0]],
    });
    add(6, 10, 'failed', { at: to });
    const r = report(repo, key, [...runs, ...runs].reverse(), from, to);
    assert.deepEqual(r, report(repo, key, runs, from, to));
    assert.equal(r.calls, 8);
    assert.equal(r.attempts.length, 9);
    assert.equal(r.issues.length, 5);
    assert.equal(r.newPreviews, 1);
    assert.equal(r.newMerges, 1);
    assert.equal(r.newCompletions, 1);
    assert.equal(r.issues[0].preview, '달성');
    assert.equal(r.issues[0].repairs, 2);
    assert.equal(r.issues[0].increase, 1);
    assert.equal(r.issues[1].preview, '개입');
    assert.equal(r.issues[2].result, '선행 대기');
    assert.equal(r.issues[3].result, '사람 확인');
    assert.equal(r.issues[4].preview, '미확인');
    assert.equal(r.attempts.at(-1).result, '미확인');
    assert.equal(report(repo + 'x', key, runs, from, to).issues.length, 0);
    assert.equal(report(repo, key + 'x', runs, from, to).issues.length, 0);
    assert.equal(report(repo, key, runs, from + 3000, to).newPreviews, 0);
  });
test('확인한 저장만 기록하고 원문은 내보내지 않는다', async (t) => {
  const repo = 'org/a',
    lines = [];

  const api = {
    repo,
    list: async () => [],
    call: async (_p, _m, data) => ({ ...data, id: 1, user: { login: 'github-actions[bot]' } }),
  };
  observeOutcomes(api, 7, 12, 1, false, (x) => lines.push(x));
  targetPreview(api, 7, true);
  const s = {
    repo,
    issue: 7,
    runId: 12,
    attempt: 1,
    status: 'needs_human',
    phase: 'review',
    reason: 'secret',
    reasonCode: 'review_blocked',
    counts: {},
    developer: 'codex',
  };
  await new Journal(api, 7, key).save(s);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(Buffer.from(lines[0].split('.')[1], 'base64url').toString(), /secret/);
  api.call = async () => {
    throw Error('lost');
  };
  await assert.rejects(new Journal(api, 7, key).save(s));
  assert.equal(lines.length, 1);
});

test('v3 게시 이후 승인 대기도 프리뷰 목표를 보존한다', async () => {
  const { CheckpointJournal } = await import('../src/github/checkpoint.ts');
  const { state } = await import('./reconciliation-fixtures.mjs');
  const s = {
    ...state,
    policy: head,
    status: 'waiting_merge',
    phase: 'preview',
    reasonCode: 'waiting_preview',
    pullNumber: 18,
  };
  const lines = [];
  let row;
  const api = {
    repo: s.repo,
    list: async () => (row ? [row] : []),
    call: async (_p, m, data) =>
      m ? (row = { ...data, id: 1, user: { login: 'github-actions[bot]' } }) : row,
  };
  observeOutcomes(api, s.issue, s.runId, s.attempt, false, (x) => lines.push(x));
  const j = new CheckpointJournal(api, s.issue, key);
  await j.save({ ...s, phase: 'ci', reasonCode: 'ci_running' });
  await j.publishPreview(s, undefined, {
    url: 'https://preview.invalid',
    identity: 'a'.repeat(64),
  });
  await j.save({ ...s, phase: 'merge', reasonCode: 'manual_merge' });
  const r = report(
    s.repo,
    key,
    [{ id: s.runId, attempt: s.attempt, at: from, conclusion: 'success', lines }],
    0,
    Date.now() + 1000,
  );
  assert.equal(r.newPreviews, 1);
  assert.equal(r.newMerges, 0);
});

test('수집기는 기간 전 생성된 실행의 재시도와 누락 로그를 구분한다', async () => {
  const { collect } = await import('../scripts/report-outcomes.ts');
  const repo = 'org/a';
  const { runs, incomplete } = collect(repo, from, to, (...args) => {
    if (args.includes('--paginate')) return '71\t3\t2026-01-01\t2026-01-02';
    if (args[0] === 'api') {
      const attempt = Number(args[1].split('/').at(-1));
      return JSON.stringify({
        id: 71,
        run_attempt: attempt,
        repository: { full_name: repo },
        path: '.github/workflows/ai-development.yml',
        status: 'completed',
        conclusion: 'success',
        updated_at: '2026-01-0' + (attempt === 1 ? 1 : 2),
        run_started_at: '2026-01-0' + (attempt === 1 ? 1 : 2),
      });
    }
    if (args.includes('3')) throw Error('secret');
    assert.ok(args.includes('2'));
    return 'secret\njob\tstep\tai-outcome-v1.invalid';
  });
  const r = report(repo, key, runs, from, to);
  assert.deepEqual(incomplete, ['71/3']);
  assert.equal(r.calls, 1);
  assert.deepEqual(r.actions, { success: 2 });
  assert.equal(r.issues.length, 0);
  assert.ok(r.attempts.every((a) => a.result === '미확인'));
  assert.doesNotMatch(JSON.stringify(runs), /secret/);
});

test('프리뷰 전 수동 조치, 오류와 빌드 대기, 최초 게시 후 이력 공백을 구분한다', () => {
  function sample(issue, id, prev, manual, show, status = 'waiting_merge') {
    const at = from + id;
    const state = {
      repo: 'org/a',
      issue,
      runId: id,
      attempt: 1,
      status,
      updatedAt: new Date(at).toISOString(),
      counts: {},
      phase: 'preview',
      reasonCode: show ? 'waiting_preview' : 'building_preview',
      head,
      pullNumber: 7,
      preview: { head, published: 'now', url: show ? 'https://test.invalid' : undefined },
    };
    return {
      id,
      attempt: 1,
      at,
      conclusion: 'success',
      lines: [receipt(state, key, prev, String(id), true, manual)],
    };
  }
  const r = report(
    'org/a',
    key,
    [
      sample(1, 1, undefined, true, true),
      sample(2, 2, undefined, false, false, 'failed'),
      sample(2, 3, '2', false, true),
      sample(3, 4, undefined, false, false),
      sample(4, 5, undefined, false, true),
      sample(4, 6, 'absent', true, true),
    ],
    from,
    to,
  );
  assert.deepEqual(r.previews, { 개입: 1, 미확인: 1, 대기: 1, 달성: 1 });
  assert.equal(r.newPreviews, 1);
  assert.equal(r.issues[3].history, '미확인');
});

test('v2 자동 완료에서 여러 저장과 두 단계를 한 건으로 센다', async (t) => {
  const { project } = await import('./fixtures.mjs');
  const { run } = await import('../src/pipeline.ts');
  const { rt, hooks, local } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  const lines = [];
  observeOutcomes(rt.repo, rt.issue, rt.runId, rt.attempt, false, (x) => lines.push(x));
  await run(rt, 'develop', hooks);
  await run(rt, 'complete', hooks);
  const r = report(
    rt.repo.repo,
    rt.key,
    [{ id: rt.runId, attempt: rt.attempt, at: from, conclusion: 'success', lines }],
    0,
    Date.now() + 1,
  );
  assert.equal(local.closeCount, 1);
  assert.equal(r.issues[0].history, '확인');
  assert.equal(r.issues[0].preview, '비대상');
  assert.equal(r.newMerges, 1);
  assert.equal(r.newCompletions, 1);
  assert.equal(r.newPreviews, 0);
});
