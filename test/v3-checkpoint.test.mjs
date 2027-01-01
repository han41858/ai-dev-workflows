import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, decode } from './v2-journal.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { hash, parsePolicy, proof } from '../src/policy.ts';
import { readConfig } from './fixtures.mjs';
import { state, key, config, merged } from './reconciliation-fixtures.mjs';

const issue = state.issue;
const sample = () => ({
  ...state,
  policy: hash('config'),
  pullNumber: 18,
  status: 'ci_failed',
  phase: 'ci',
  reasonCode: 'required_ci_failed',
  validated: proof(state.base, state.head),
  reviewed: proof(state.base, state.head),
  counts: { requests: 3, measured: 2, codex_observed_tokens: 450 },
});
function setup(body) {
  let rows = body ? [{ id: 32, user: { login: 'github-actions[bot]' }, body }] : [];
  const writes = [];
  const api = {
    repo: config.repository,
    list: async () => structuredClone(rows),
    call: async (path, method, payload) => {
      if (!method) return structuredClone(rows[0]);
      writes.push(method);
      rows = [{ id: 32, user: { login: 'github-actions[bot]' }, body: payload.body }];
      return structuredClone(rows[0]);
    },
  };
  return { writes, rows: () => rows, open: () => new CheckpointJournal(api, issue, key) };
}
function marker(body) {
  return JSON.parse(Buffer.from(body.split('-ai-state:')[1].split(' -->')[0], 'base64').toString());
}

test('상태 댓글 응답 유실은 본문을 다시 대조하고 같은 쓰기를 반복하지 않는다', async () => {
  for (const applied of [true, false]) {
    let rows = [],
      writes = 0;
    const api = {
      repo: config.repository,
      list: async () => rows,
      call: async (_, method, { body }) => {
        writes++;
        if (applied) rows = [{ id: 32, user: { login: 'github-actions[bot]' }, body }];
        throw new Error('lost');
      },
    };
    const book = new CheckpointJournal(api, issue, key);
    if (applied) {
      await book.save(sample());
      assert.equal((await book.load()).execution.status, 'ci_failed');
    } else await assert.rejects(book.save(sample()), /lost/);
    assert.equal(writes, 1);
  }
});

test('기존 공개 사유 코드를 유지하고 하이픈이 있는 v3 체크포인트도 그대로 읽는다', async () => {
  const current = setup();
  await current.open().save(sample());
  assert.equal(marker(current.rows()[0].body).common.reasonCode, 'required_ci_failed');

  const reasonCode = 'check_ui-test';
  const published = setup();
  await published.open().save({ ...sample(), status: 'needs_human', reasonCode });
  const body = published.rows()[0].body;
  const old = marker(body);
  old.common.reasonCode = reasonCode;
  const raw = Buffer.from(JSON.stringify(old)).toString('base64');
  const legacy = setup(body.replace(/-ai-state:[^ ]+ -->/, '-ai-state:' + raw + ' -->'));
  const checkpoint = await legacy.open().load();
  assert.equal(checkpoint.execution.reasonCode, reasonCode);
  assert.equal(checkpoint.interruptions[0].reasonCode, reasonCode);
  assert.deepEqual(legacy.writes, []);
});

test('이전 서명 기록은 변환하거나 덮어쓰지 않는다', async () => {
  const s = sample();
  const f = setup(encode(s, key));
  const journal = f.open();
  await assert.rejects(journal.load(), { code: 'checkpoint_legacy' });
  await assert.rejects(journal.save(s));
  assert.deepEqual(f.writes, []);
});

test('인계 후 늦은 재개와 재저장에도 원래 중단 시각·PR·HEAD와 사용량을 보존한다', async () => {
  const f = setup(),
    s = sample();
  const j = f.open();
  await j.save(s);
  const first = await f.open().load();
  assert.equal(first.version, 3);
  assert.equal(first.interruptions.length, 1);
  const [stop] = first.interruptions;
  assert.equal(stop.at, first.execution.updatedAt);
  assert.equal(stop.pullNumber, s.pullNumber);
  assert.equal(stop.head, s.head);
  first.interruptions.length = 0;
  await j.save(s);
  const resumed = f.open();
  const before = await resumed.load();
  assert.equal(before.interruptions.length, 1);
  before.interruptions.length = 0;
  const next = {
    ...s,
    runId: 14,
    head: 'f'.repeat(40),
    status: 'needs_human',
    reasonCode: 'pr_changed',
    validated: undefined,
    reviewed: undefined,
  };
  await resumed.save(next);
  const late = await f.open().load();
  assert.deepEqual(late.interruptions, [stop]);
  assert.equal(late.execution.runId, 14);
  assert.equal(late.evidence.reviewed, undefined);
  assert.deepEqual(late.usage, s.counts);
  assert.throws(() => decode(f.rows()[0].body, config.repository, issue, key), {
    code: 'state_incompatible',
  });
});

test('새 작업 시도만 새 중단을 추가하고 완료 후에는 이전 요청을 거부한다', async () => {
  const f = setup(),
    j = f.open(),
    s = sample();
  await j.save(s);
  const next = {
    ...s,
    runId: 13,
    status: 'developing',
    phase: 'development',
    reasonCode: undefined,
    counts: { ...s.counts, requests: 4, manual_development: 1 },
  };
  await j.save(next);
  await j.save({ ...next, status: 'failed', reasonCode: 'execution_error' });
  const saved = await f.open().load();
  assert.deepEqual(
    saved.interruptions.map((i) => i.runId),
    [12, 13],
  );
  assert.equal(saved.usage.requests, 4);
  await j.save({ ...next, runId: 14, status: 'completed', phase: 'completion', mergedSha: merged });
  await assert.rejects(j.save(next), { code: 'checkpoint_conflict' });
  const final = await f.open().load();
  assert.equal(final.evidence.mergedSha, merged);
  assert.equal(final.execution.status, 'completed');
});

test('기존 배지 필드는 유지하고 공개 댓글과 내부 표식에서 원문을 제외한다', async () => {
  const f = setup();
  const secret = 'private-input-value';
  const s = {
    ...sample(),
    status: 'needs_human',
    reasonCode: 'developer_blocked',
    reasonDetailCode: 'missing_context',
    reason: secret,
    title: secret,
    summary: secret,
    reviewReport: { body: secret },
    preview: { head: state.head, url: 'https://example.org/' + secret, identity: 'artifact:23' },
  };
  await f.open().save(s);
  const body = f.rows()[0].body;
  const { common, engine } = marker(body);
  assert.equal(common.version, 1);
  assert.equal(common.reason, '작업에 필요한 정보가 부족합니다.');
  assert.equal(common.reviewer, 'claude');
  for (const k of [
    'issue',
    'runId',
    'attempt',
    'status',
    'phase',
    'reasonCode',
    'reasonDetailCode',
    'pullNumber',
    'head',
    'developer',
  ])
    assert.equal(common[k], s[k]);
  assert.equal(typeof common.resumable, 'boolean');
  assert.equal(engine.version, 3);
  assert.ok(!body.includes(secret) && !JSON.stringify(marker(body)).includes(secret));
  assert.equal((await f.open().load()).execution.lastRepair, undefined);
  const f2 = setup();
  const repair = { phase: 'ci_repair', reason: 'required_ci_failed', result: 'interrupted' };
  await f2.open().save({
    ...sample(),
    status: 'failed',
    phase: 'ci_repair',
    reasonCode: 'execution_error',
    failureKind: 'model_step',
    lastRepair: repair,
    reason: secret,
  });
  const body2 = f2.rows()[0].body;
  const second = marker(body2);
  assert.equal(second.common.reason, '실행 중 예기치 않은 오류가 발생했습니다.');
  assert.ok(body2.includes('오류 분류 · model_step'));
  assert.ok(body2.includes('최근 보완 · ci_repair · required_ci_failed · interrupted'));
  assert.equal(second.engine.execution.failureKind, 'model_step');
  assert.deepEqual(second.engine.execution.lastRepair, repair);
  assert.ok(!body2.includes(secret) && !JSON.stringify(second).includes(secret));
  const loaded = await f2.open().load();
  assert.equal(loaded.execution.failureKind, 'model_step');
  assert.deepEqual(loaded.execution.lastRepair, repair);
  await assert.rejects(f2.open().save({ ...sample(), failureKind: 'arbitrary' }), {
    code: 'checkpoint_invalid',
  });
  for (const invalidRepair of [
    { phase: 'ci_repair', reason: 'arbitrary', result: 'interrupted' },
    { phase: 'validation', reason: 'check_test', result: 'unknown' },
    { phase: 'validation', reason: 'check_', result: 'pending' },
    { phase: 'validation', reason: 'check_1bad', result: 'pending' },
    { phase: 'validation', reason: 'check_ghp_example', result: 'pending' },
  ]) {
    await assert.rejects(f2.open().save({ ...sample(), lastRepair: invalidRepair }), {
      code: 'checkpoint_invalid',
    });
  }
  const baseConfig = JSON.parse(readConfig('automatic'));
  for (const len of [64, 65]) {
    const name = 'a'.repeat(len);
    const parsed = parsePolicy(
      JSON.stringify({
        ...baseConfig,
        checks: [{ ...baseConfig.checks[0], name }],
      }),
    );
    assert.equal(parsed.checks[0].name, name);
    const store = setup();
    const longRepair = { phase: 'validation', reason: 'check_' + name, result: 'pending' };
    await store.open().save({ ...sample(), phase: 'validation', lastRepair: longRepair });
    assert.ok(
      store.rows()[0].body.includes('최근 보완 · validation · check_' + name + ' · pending'),
    );
    assert.deepEqual((await store.open().load()).execution.lastRepair, longRepair);
  }
});

test('변조·중복·동시 수정·사용량 감소와 승인 변경을 저장 전에 거부한다', async () => {
  const s = sample(),
    f = setup(),
    j = f.open();
  await j.save(s);
  const old = f.open();
  await old.load();
  for (const patch of [
    { counts: { requests: 3 } },
    { counts: { ...s.counts, requests: 1 } },
    { scope: hash('edited') },
    { approval: 2 },
  ]) {
    await assert.rejects(j.save({ ...s, ...patch }), { code: 'checkpoint_conflict' });
  }
  await j.save({ ...s, counts: { ...s.counts, requests: 4 } });
  await assert.rejects(old.save(s), { code: 'stale_state' });
  const row = f.rows()[0];
  row.body += row.body;
  await assert.rejects(f.open().load(), { code: 'duplicate_state' });
  const blob = marker(row.body);
  blob.engine.usage.requests = 0;
  row.body =
    '<!-- ' +
    config.repository.split('/')[1] +
    '-ai-state:' +
    Buffer.from(JSON.stringify(blob)).toString('base64') +
    ' -->';
  await assert.rejects(f.open().load(), { code: 'state_incompatible' });
  assert.equal(f.writes.length, 2);
});

test('크기 초과 시 증빙을 잘라내거나 댓글을 게시하지 않는다', async () => {
  const f = setup(),
    s = sample();
  for (let i = 0; i < 3000; i++) s.counts['check_stage_' + i] = 1;
  await assert.rejects(f.open().save(s), { code: 'checkpoint_size' });
  assert.equal(f.writes.length, 0);
});

test('추가 개발의 원래 실행과 단계별 누적량을 재저장으로 바꿀 수 없다', async () => {
  const f = setup(),
    j = f.open();
  const s = {
    ...sample(),
    manualDevelopment: { source: '11/1', runId: 12 },
    counts: { requests: 4, manual_development: 1, check_test: 1 },
  };
  await j.save(s);
  await assert.rejects(j.save({ ...s, manualDevelopment: { source: '1/1', runId: 12 } }), {
    code: 'checkpoint_conflict',
  });
  await assert.rejects(j.save({ ...s, manualDevelopment: undefined }), {
    code: 'checkpoint_conflict',
  });
  assert.deepEqual((await f.open().load()).execution.manualDevelopment, s.manualDevelopment);
});
test('기록의 코드와 모델명에 인증정보가 섞이면 저장하지 않는다', async () => {
  const f = setup();
  for (const patch of [
    { model: 'sk-fixture' },
    { reasonCode: 'ghp_example' },
    { counts: { ghp_example: 1 } },
  ]) {
    await assert.rejects(f.open().save({ ...sample(), ...patch }), { code: 'checkpoint_invalid' });
  }
  assert.equal(f.writes.length, 0);
});
test('완료 근거가 불완전하거나 현재 후보가 아닌 리뷰·검증은 저장할 수 없다', async () => {
  const f = setup();
  for (const patch of [
    { head: merged },
    { status: 'completed', mergedSha: merged, reviewed: undefined },
    { status: 'completed', mergedSha: merged, pending: { kind: 'close', sha: state.head } },
  ]) {
    await assert.rejects(
      f.open().save({ ...sample(), ...patch }),
      (e) => e.code === 'checkpoint_conflict' || e.code === 'checkpoint_invalid',
    );
  }
  assert.equal(f.writes.length, 0);
});
test('이전 실행과 미확정 쓰기의 다른 예약이 현재 기록을 덮어쓰지 않는다', async () => {
  const f = setup(),
    j = f.open();
  const s = { ...sample(), pending: { kind: 'merge', sha: state.head } };
  await j.save(s);
  for (const patch of [
    { runId: s.runId - 1 },
    { pending: { kind: 'close', sha: s.head } },
    { pending: undefined, status: 'needs_human' },
  ]) {
    await assert.rejects(j.save({ ...s, ...patch }), { code: 'checkpoint_conflict' });
  }
  const loaded = await f.open().load();
  assert.deepEqual(loaded.execution.pending, s.pending);
  assert.equal(f.writes.length, 1);
});

test('한도 중단은 자유 문장 없이 댓글과 배지에 한도·진행 근거를 남긴다', async () => {
  const s = {
    ...sample(),
    status: 'needs_human',
    phase: 'review',
    reasonCode: 'budget_exhausted',
    reason: 'private',
  };
  const limits = { ...config.limits, requests: 3 };
  const f = setup();
  await f.open().save(s, limits);
  const reason = marker(f.rows()[0].body).common.reason;
  assert.match(reason, /모델 요청 3\/3회.*review/);
  assert.ok(f.rows()[0].body.includes(reason));
  const g = setup();
  await g.open().save({ ...s, phase: 'development', reasonCode: 'input_limit' }, limits, {
    size: 1200,
    limit: 1000,
    progress: {
      submissions: 2,
      edits: 3,
      paths: ['src/sum.mjs', 'private', 'src/new.mjs', '.env'],
      policy: config,
      tracked: new Set(['src/sum.mjs', '.env']),
    },
  });
  const body = g.rows()[0].body;
  const blob = marker(body);
  assert.match(blob.common.reason, /200바이트 초과.*중간 제출 2회.*편집 3개.*src\/sum.mjs/);
  assert.ok(body.includes(blob.common.reason));
  assert.doesNotMatch(body + JSON.stringify(blob), /private|new\.mjs|\.env/);
  const h = setup();
  await h.open().save({ ...s, reasonCode: 'output_limit' }, limits);
  assert.match(marker(h.rows()[0].body).common.reason, /출력.*리뷰/);
});

test('엔진 고정 SHA와 최초 중단을 보존하고 실제 버전 변경만 기록한다', async () => {
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const f = setup();
  const s = sample(),
    a = 'a'.repeat(40),
    b = 'b'.repeat(64);
  for (const [runId, ref, changes] of [
    [12, a, 0],
    [13, a, 0],
    [14, 'main', 0],
    [15, b, 1],
    [15, b, 1],
  ]) {
    const j = f.open();
    const trace = new EngineTrace(runId, 1, 'han41858/ai-dev-workflows', ref);
    j.trace = trace;
    await j.load();
    await j.save({ ...s, runId, status: runId === 12 ? 'ci_failed' : 'developing' });
    const body = f.rows()[0].body;
    const { engine, common } = marker(body);
    assert.equal(engine.versions.changes.length, changes);
    assert.deepEqual(engine.versions.firstStop, { runId: 12, attempt: 1, sha: a });
    assert.ok(body.includes(trace.summary()));
    assert.match(trace.summary(), new RegExp(ref === 'main' ? '미확인' : ref));
    assert.equal(common.version, 1);
    if (changes)
      assert.deepEqual(engine.versions.changes[0], {
        from: { runId: 13, attempt: 1, sha: a },
        to: { runId: 15, attempt: 1, sha: b },
        unverified: true,
      });
  }
});
test('기존 중단 기록에 현재 SHA를 소급 부여하지 않고 다른 액션의 참조는 무시한다', async () => {
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const f = setup(),
    s = sample(),
    sha = 'a'.repeat(64);
  await f.open().save(s);
  const j = f.open();
  const trace = new EngineTrace(13, 2, 'han41858/ai-dev-workflows', sha);
  j.trace = trace;
  await j.load();
  await j.save({ ...s, runId: 13, attempt: 2 });
  assert.match(trace.summary(), /최초 중단.*12.*미확인/);
  assert.match(trace.summary(), /13.*2.*aaaa/);
  assert.ok(f.rows()[0].body.includes(trace.summary()));
  assert.match(new EngineTrace(13, 2, 'other/repo', sha).summary(), /미확인/);
});

const [shaA, shaB] = ['a'.repeat(40), 'b'.repeat(40)];
// Each entry is a separate run that loads the record, optionally saves, and prints its job summary.
async function engineRuns(f, entries) {
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const summaries = [];
  for (const [n, ref, { attempt = 1, saves = 1, status = 'developing' } = {}] of entries) {
    const trace = new EngineTrace(n, attempt, 'han41858/ai-dev-workflows', ref);
    const j = f.open();
    j.trace = trace;
    await j.load();
    for (let i = 0; i < saves; i++) {
      await j.save({ ...sample(), runId: n, attempt, status });
      assert.ok(f.rows()[0].body.includes(trace.summary()));
    }
    summaries.push(trace.summary());
  }
  return summaries;
}
const transitions = (text) =>
  text
    .split('\n')
    .filter((v) => v.startsWith('엔진 변경'))
    .map((v) => v.trim());
const at = (n, sha, attempt = 1) => '실행 ' + n + ' · 시도 ' + attempt + ' · `' + sha + '`';
const change = (from, to) => '엔진 변경 · ' + from + ' → ' + to;
const stop = { status: 'ci_failed' };

test('같은 엔진 재개와 A → B → A를 구분하고 실제 전환만 순서대로 표시한다', async () => {
  const same = setup();
  await engineRuns(same, [
    [12, shaA, stop],
    [13, shaA],
    [13, shaA, { attempt: 2 }],
  ]);
  assert.deepEqual(transitions(same.rows()[0].body), []);
  const f = setup();
  await engineRuns(f, [
    [12, shaA, stop],
    [13, shaB, { saves: 3 }],
    [13, shaB, { attempt: 2 }],
    [14, shaA, { saves: 2 }],
  ]);
  const expected = [change(at(12, shaA), at(13, shaB)), change(at(13, shaB, 2), at(14, shaA))];
  assert.deepEqual(transitions(f.rows()[0].body), expected);
  // Reading and rendering the same record again neither repeats nor drops a transition.
  const { engineLines } = await import('../src/github/engine-trace.ts');
  for (let i = 0; i < 2; i++) {
    const { versions } = await f.open().load();
    assert.deepEqual(transitions(engineLines(versions)), expected);
    const [text] = await engineRuns(f, [[15, shaA, { saves: 0 }]]);
    assert.deepEqual(transitions(text), expected);
  }
});
test('상태를 저장하지 않은 실행의 요약에도 직전 기록과 다른 엔진 전환을 표시한다', async () => {
  const f = setup();
  await engineRuns(f, [[12, shaA, stop]]);
  const before = f.rows()[0].body;
  const [text] = await engineRuns(f, [[13, shaB, { saves: 0 }]]);
  assert.deepEqual(transitions(text), [change(at(12, shaA), at(13, shaB))]);
  assert.equal(f.rows()[0].body, before);
  const g = setup();
  await g.open().save(sample());
  const [old] = await engineRuns(g, [[13, shaB, { saves: 0 }]]);
  assert.match(old, /최초 중단 · 실행 12 · 시도 1 · 미확인/);
  assert.deepEqual(transitions(old), []);
});
test('미확인 실행을 사이에 둔 전환은 직접 전환으로 단정하지 않는다', async () => {
  const gap = ' · 사이에 미확인 실행 있음';
  for (const [refs, expected] of [
    [[shaA, 'main', shaA], []],
    [['main', shaB], []],
    [['main', 'main', shaB], []],
    [[shaA, 'main', shaB], [change(at(12, shaA), at(14, shaB)) + gap]],
    [[shaA, 'main', undefined, shaB], [change(at(12, shaA), at(15, shaB)) + gap]],
    [
      [shaA, 'main', shaB, shaA],
      [change(at(12, shaA), at(14, shaB)) + gap, change(at(14, shaB), at(15, shaA))],
    ],
  ]) {
    const f = setup();
    const texts = await engineRuns(
      f,
      refs.map((ref, i) => [12 + i, ref, { saves: 2, ...(i ? {} : stop) }]),
    );
    assert.deepEqual(transitions(f.rows()[0].body), expected);
    refs.forEach((ref, i) => {
      if (ref?.length !== 40) assert.match(texts[i], /^엔진 SHA · 실행 \d+ · 시도 1 · 미확인/);
    });
    if (refs[0] === 'main') assert.match(f.rows()[0].body, /최초 중단 · 실행 12 · 시도 1 · 미확인/);
  }
});
test('중단 이력 없이 결과 미확정으로 멈춘 이전 기록에 현재 엔진을 최초 중단으로 쓰지 않는다', async () => {
  const f = setup();
  const s = { ...sample(), status: 'developing', reasonCode: undefined };
  const rt = { config, policySHA: s.policy };
  const j = f.open();
  await j.save(s, config.limits);
  const id = await j.beginModel(rt, 'review', s.head, 1);
  await assert.rejects(j.endModel(rt, id, false, s));
  const c = await f.open().load();
  assert.equal(c.execution.status, 'needs_human');
  assert.deepEqual([c.interruptions, c.versions], [[], undefined]);
  const [text] = await engineRuns(f, [[13, shaB, { saves: 0 }]]);
  assert.match(text, /최초 중단 · 실행 12 · 시도 1 · 미확인/);
  const { EngineTrace } = await import('../src/github/engine-trace.ts');
  const trace = new EngineTrace(13, 1, 'han41858/ai-dev-workflows', shaB);
  assert.deepEqual(trace.project(c, true).firstStop, { runId: 12, attempt: 1 });
});

test('같은 상태를 다시 저장할 때 시각만 갱신하지 않고 외부 변경을 확인한다', async () => {
  const f = setup(),
    journal = f.open();
  await journal.save(sample());
  const body = f.rows()[0].body;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await journal.save(sample());
  assert.deepEqual(f.writes, ['POST']);
  assert.equal(f.rows()[0].body, body);
  f.rows()[0].body += 'changed';
  await assert.rejects(journal.save(sample()), { code: 'stale_state' });
});
