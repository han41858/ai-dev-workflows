import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fixture, resign, updateCheckpoint } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { hash, parsePolicy } from '../src/policy.ts';
import { assignment, profileFor, activeSteps } from '../src/model/profile.ts';
import { estimate } from '../src/model/pricing.mjs';
import { open, seal } from '../src/repair-context.ts';
import { createModelUsageTracker } from '../src/model/model-usage.mjs';

// Simulated runs must not append model reports to the real Actions step summary.
const stepSummary = process.env.GITHUB_STEP_SUMMARY;
if (stepSummary !== undefined) {
  delete process.env.GITHUB_STEP_SUMMARY;
  after(() => {
    process.env.GITHUB_STEP_SUMMARY = stepSummary;
  });
}

const terra = 'gpt-6.1-terra',
  sol = 'gpt-6.2-sol',
  luna = 'gpt-6-luna';
const resume = { resume: true, actor: 'maintainer' };
const blocker = {
  level: 'blocker',
  path: 'src/sum.mjs',
  line: 2,
  defect: '음수 처리 누락',
  impact: '잘못된 결과',
  evidence: 'src/sum.mjs:2',
  fix: '음수 처리 추가',
};
const block = (result) => ({
  ...result,
  status: 'changes_requested',
  verdict: 'minor',
  summary: '보완 필요',
  findings: [blocker],
});
const edit = (result, name) => ({
  ...result,
  edits: [
    { path: 'src/' + name + '.mjs', before: null, after: 'export const ' + name + ' = 1;\n' },
  ],
});

// Records what each request asked for. The reply is chosen by the order of the call.
function balanced(t, replies = [], n = 7) {
  const f = fixture(t, 'automatic', n);
  f.rt.config.modelProfile = 'balanced';
  const sent = [];
  const request = f.hooks.request;
  f.hooks.request = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push({ url, model: body.model, effort: body.reasoning?.effort, body: opts.body });
    return request(url, opts);
  };
  f.local.respond = (dev, result) => replies[sent.length - 1]?.(result, dev) ?? result;
  return { ...f, sent, models: () => sent.map((v) => v.model) };
}
// The fixture resets these variables, so call this after it.
function env(t, values) {
  const old = { ...process.env };
  for (const [name, value] of Object.entries(values))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  t.after(() => {
    for (const name of Object.keys(values)) process.env[name] = old[name];
  });
}
const failOnce = (f, at) => {
  let checks = 0;
  f.hooks.runner = (_, i, step) => ({
    ok: step.name !== 'test' || ++checks !== at,
    diagnosis: 'test exit 1',
  });
};

test('modelProfile은 생략과 등록된 프로필만 허용하고 다른 값은 고정 코드로 거부한다', () => {
  const raw = JSON.parse(readConfig('automatic'));
  const parse = (modelProfile) => parsePolicy(JSON.stringify({ ...raw, modelProfile }));
  assert.equal(parse(undefined).modelProfile, undefined);
  for (const name of ['legacy', 'balanced', 'fast', 'quality'])
    assert.equal(parse(name).modelProfile, name);
  for (const name of [
    null,
    '',
    ' ',
    'Balanced',
    'balanced ',
    'faster',
    0,
    true,
    [],
    ['balanced'],
    {},
  ])
    assert.throws(() => parse(name), { code: 'model_profile' }, JSON.stringify(name));
});

// Old installed files can travel through engine updates byte for byte.
const installedWithoutProfile = () =>
  JSON.stringify({
    ...JSON.parse(readConfig('automatic')),
    boundaryChecks: true,
    boundaryRuntime: { modules: '/opt/deps/node_modules', import: 'tsx' },
  });

test('프로필 없는 신규 승인은 adaptive로 실행하고 이전 경계 설정은 사용하지 않는다', async (t) => {
  const raw = installedWithoutProfile();
  const f = fixture(t, 'automatic', 7, raw);
  env(t, { ANTHROPIC_API_KEY: undefined, AI_CODEX_MODEL: undefined, AI_CLAUDE_MODEL: undefined });
  const sent = [];
  const request = f.hooks.request;
  f.hooks.request = (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push(body.model);
    assert(!Object.hasOwn(body.text.format.schema.properties, 'boundaries'));
    return request(url, opts);
  };
  const stages = [];
  f.hooks.runner = (_, image, stage) => {
    stages.push(stage.name);
    return { ok: true };
  };
  assert.equal((await f.run()).action, 'queue_merge');
  const c = await f.read();
  assert.equal(c.approval.models.profile, 'adaptive');
  assert.equal(c.approval.policy, hash(raw));
  assert.deepEqual(sent, [sol, terra]);
  assert.deepEqual(stages, [
    f.rt.config.format.name,
    ...f.rt.config.checks.map(({ name }) => name),
  ]);
});

test('프로필이 없던 기존 승인은 같은 설정으로 재개해도 legacy를 유지한다', async (t) => {
  const raw = installedWithoutProfile();
  const f = fixture(t, 'automatic', 7, raw);
  const sent = [];
  const request = f.hooks.request;
  f.hooks.request = (url, opts) => {
    sent.push(JSON.parse(opts.body).model);
    return request(url, opts);
  };
  // Simulate the previously installed engine selecting legacy from these same raw bytes.
  f.rt.config.modelProfile = 'legacy';
  f.local.respond = (dev, r) =>
    dev
      ? r
      : {
          ...r,
          status: 'needs_human',
          verdict: 'hold',
          reasonDetailCode: 'insufficient_evidence',
        };
  await f.run();
  const saved = await f.read();
  assert.equal(saved.approval.models, undefined);
  assert.equal(saved.approval.policy, hash(raw));
  assert.equal(saved.execution.reasonCode, 'review_blocked');

  const context = {
    ...saved.request,
    approval: saved.approval.event,
    policy: saved.approval.policy,
  };
  const publicHistory = open(f.rt.key, context, 'regression', saved.execution.regressions);
  assert(publicHistory.suites.length > 0);
  updateCheckpoint(f, ({ execution }) => {
    execution.reasonCode = 'boundary_unverified';
    execution.boundaryHold = 'requirement_unclear';
    execution.regressions = seal(f.rt.key, context, 'regression', {
      ...publicHistory,
      probes: [{ path: 'src/sum.mjs', entry: 'subtract', args: [], expected: 0 }],
      open: [''],
    });
  });

  delete f.rt.config.modelProfile;
  f.local.respond = undefined;
  assert.equal((await f.run('issue', { ...resume, runId: 124 })).action, 'queue_merge');
  const resumed = await f.read();
  assert.equal(resumed.approval.models, undefined);
  assert.deepEqual(
    open(f.rt.key, context, 'regression', resumed.execution.regressions),
    publicHistory,
  );
  assert.equal(resumed.execution.boundaryHold, undefined);
  assert.equal(resumed.approval.event, saved.approval.event);
  assert.equal(resumed.approval.policy, saved.approval.policy);
  assert.deepEqual(sent, ['test-codex', 'test-claude', 'test-claude']);
});

test('balanced는 OpenAI 키만으로 Terra 개발과 Sol 리뷰를 마친다', async (t) => {
  const f = balanced(t);
  env(t, {
    ANTHROPIC_API_KEY: undefined,
    AI_CODEX_MODEL: undefined,
    AI_CLAUDE_MODEL: undefined,
  });
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol]);
  assert.ok(f.sent.every((v) => v.url.includes('openai') && v.effort === 'medium'));
  const c = await f.read();
  assert.equal(c.approval.models.profile, 'balanced');
  assert.deepEqual(c.execution.actors, {
    development: { agent: 'codex', requested: terra, response: terra },
    review: { agent: 'codex', requested: sol, response: sol },
  });
  const body = f.local.comment.body;
  assert.match(body, /최초 개발 gpt-6\.1-terra \(1회\) · 독립 리뷰 gpt-6\.2-sol \(1회\)/);
  assert.equal(f.local.reports.length, 1);
  assert.match(f.local.reports[0].body, /독립 리뷰 · 요청 `gpt-6\.2-sol` · 응답 `gpt-6\.2-sol`/);
  assert.match(f.local.reports[0].body, /Generated by Codex/);
});

test('차단 지적은 Luna, 그 후보의 로컬 검사 실패는 Terra가 맡고 Sol이 다시 리뷰한다', async (t) => {
  const f = balanced(t, [undefined, block, (r) => edit(r, 'lunar'), (r) => edit(r, 'earth')]);
  // The first candidate runs the test once, so Luna's candidate is the second run.
  failOnce(f, 2);
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, luna, terra, sol]);
  const handed = f.sent[3].body;
  assert.match(JSON.parse(handed).input[0].content, /차단 지적 반영.*previousCandidate.*미적용/);
  assert.doesNotMatch(JSON.parse(JSON.parse(handed).input[1].content).diffStart, /lunar/);
  for (const text of ['음수 처리 누락', 'lunar', 'test exit 1']) assert.ok(handed.includes(text));
  // Each request is a separate conversation with a single user turn.
  for (const { body } of f.sent) {
    assert.equal(JSON.parse(body).previous_response_id, undefined);
    assert.ok(!body.includes('"role":"assistant"'));
  }
  const { usage, evidence } = await f.read();
  assert.equal(usage.requests, 5);
  assert.equal(usage.repairs, 2);
  assert.deepEqual(
    activeSteps().map((step) => usage['step_' + step]),
    [1, 1, 2, 1, undefined],
  );
  assert.equal(evidence.reviewed, evidence.validated);
});

test('최초 개발의 로컬 검사 실패는 Terra, Luna 성공 뒤에는 바로 Sol이 맡는다', async (t) => {
  const first = balanced(t);
  failOnce(first, 1);
  assert.equal((await first.run()).action, 'queue_merge');
  assert.deepEqual(first.models(), [terra, terra, sol]);
  assert.equal((await first.read()).usage.step_validation_repair, 1);

  const clean = balanced(t, [undefined, block, (r) => edit(r, 'lunar')], 17);
  assert.equal((await clean.run()).action, 'queue_merge');
  assert.deepEqual(clean.models(), [terra, sol, luna, sol]);
});

test('중간 제출과 형식 교정은 시작한 모델이 이어간다', async (t) => {
  const f = balanced(t, [
    undefined,
    block,
    (r) => ({ ...edit(r, 'orbit'), status: 'in_progress' }),
    (r) => ({ ...edit(r, 'lunar'), title: '' }),
    ({ title, summary }) => ({ title, summary }),
  ]);
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, luna, luna, luna, sol]);
  assert.equal((await f.read()).usage.step_revision, 3);
});

test('사람 확인 요청과 한도 초과는 다른 모델로 넘기지 않는다', async (t) => {
  const hold = balanced(t, [
    undefined,
    block,
    (r) => ({ ...r, status: 'needs_human', edits: [], reasonDetailCode: 'human_decision' }),
  ]);
  await hold.run();
  assert.deepEqual(hold.models(), [terra, sol, luna]);
  assert.equal((await hold.read()).execution.reasonCode, 'developer_blocked');

  const spent = balanced(t, [undefined, block, (r) => edit(r, 'lunar')], 17);
  spent.rt.config.limits.requests = 4;
  failOnce(spent, 2);
  await spent.run();
  assert.deepEqual(spent.models(), [terra, sol, luna]);
  assert.equal((await spent.read()).execution.reasonCode, 'budget_exhausted');

  const same = balanced(t, [undefined, block, (r) => edit(r, 'lunar'), block], 27);
  await same.run();
  assert.deepEqual(same.models(), [terra, sol, luna, sol]);
  assert.equal((await same.read()).execution.reasonCode, 'repeated_review');
});

test('승인된 CI 보완은 Terra가 맡고 Sol이 새 HEAD를 리뷰한다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'earth'),
    (r) => {
      f.local.ci = 'pass';
      return r;
    },
  ]);
  await f.run();
  f.local.ci = 'fail';
  assert.equal((await f.run('followup')).reason, 'ci_failed');
  const result = await f.run('issue', {
    ...resume,
    ciAttempt: '91/1',
    note: '단위 테스트 실패',
    runId: 124,
  });
  assert.equal(result.action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, terra, sol]);
  for (const call of f.sent.slice(2))
    assert.equal(JSON.parse(JSON.parse(call.body).input[1].content).approvedCI, undefined);
  assert.equal((await f.read()).usage.step_ci_repair, 1);
});

test('후보를 쓴 모델이 리뷰 응답에 나타나면 승인하지 않는다', async (t) => {
  const f = balanced(t);
  const request = f.hooks.request;
  f.hooks.request = async (...args) => {
    const data = await (await request(...args)).json();
    return Response.json({ ...data, model: terra });
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'self_review');
  assert.equal(c.evidence.reviewed, undefined);
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
});

test('Claude 단독 라벨과 명시적 legacy는 Actions 변수의 교차 구성을 유지한다', async (t) => {
  for (const [name, profile, models, n] of [
    ['manual', 'balanced', ['test-claude', 'test-codex'], 7],
    ['automatic', 'legacy', ['test-codex', 'test-claude'], 17],
    ['manual', undefined, ['test-claude', 'test-codex'], 27],
  ]) {
    const f = fixture(t, name, n);
    f.rt.config.modelProfile = profile;
    const seen = [];
    const request = f.hooks.request;
    f.hooks.request = (url, opts) => (seen.push(JSON.parse(opts.body).model), request(url, opts));
    await f.run();
    assert.deepEqual(seen, models);
    assert.equal((await f.read()).approval.models, undefined);
  }
  // Both labels together keep the Codex priority, and so the profile.
  const both = balanced(t, [], 37);
  both.local.issue.labels.push({ name: 'ai:develop:claude' });
  both.events.push({ ...both.events[0], id: 2, label: { name: 'ai:develop:claude' } });
  await both.run();
  assert.deepEqual(both.models(), [terra, sol]);
});

test('필요한 키나 모델 이름이 없으면 대체하지 않고 전송 전에 멈춘다', async (t) => {
  const f = balanced(t);
  env(t, { OPENAI_API_KEY: ' ' });
  await f.run();
  assert.equal(f.sent.length, 0);
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'missing_key');
  assert.equal(c.usage.requests ?? 0, 0);
  assert.match(f.local.comment.body, /API 키/);

  const old = fixture(t, 'automatic', 17);
  env(t, { AI_CLAUDE_MODEL: undefined });
  await old.run();
  assert.equal(old.local.modelCalls, 0);
  assert.equal((await old.read()).execution.reasonCode, 'missing_model');
});

const other = 'f'.repeat(64);

test('엔진의 모델 구성이 바뀌면 호출 없이 멈추고 복원 뒤 같은 단계에서 재개한다', async (t) => {
  const f = balanced(t, [
    undefined,
    (r) => ({ ...r, status: 'needs_human', verdict: 'hold', reasonDetailCode: 'human_decision' }),
  ]);
  await f.run();
  assert.equal((await f.read()).execution.reasonCode, 'review_blocked');
  const before = (await f.read()).usage;
  const id = resign(f, other);
  assert.equal((await f.run('issue', { ...resume, runId: 124 })).reason, 'model_profile_changed');
  // Resuming again without restoring the engine must not adopt the new models either.
  assert.equal((await f.run('issue', { ...resume, runId: 125 })).reason, 'model_profile_changed');
  const c = await f.read();
  assert.equal(c.execution.status, 'needs_human');
  assert.equal(c.execution.reasonCode, 'model_profile_changed');
  assert.equal(c.approval.models.id, other);
  assert.deepEqual(c.usage, before);
  assert.equal(f.sent.length, 2);
  assert.match(f.local.comment.body, /모델 구성이 달라/);
  assert.match(f.local.comment.body, /엔진 SHA로 호출부를 복원/);

  resign(f, id);
  assert.equal((await f.run('issue', { runId: 126 })).action, 'human');
  assert.equal(f.sent.length, 2);
  assert.equal((await f.run('issue', { ...resume, runId: 127 })).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, sol]);
});

test('구성이 바뀌어도 리뷰를 마친 후보는 머지하고 기준 갱신만 멈춘다', async (t) => {
  const done = balanced(t);
  await done.run();
  resign(done, other);
  await done.run('merge');
  assert.equal(done.local.mergeCount, 1);
  await done.run('followup');
  assert.equal((await done.read()).execution.status, 'completed');
  assert.equal(done.sent.length, 2);

  const moved = balanced(t, [], 17);
  await moved.run();
  const id = resign(moved, other);
  moved.local.advance();
  assert.equal((await moved.run('merge')).action, 'release');
  assert.equal((await moved.run('followup')).reason, 'model_profile_changed');
  assert.equal((await moved.read()).execution.reasonCode, 'model_profile_changed');
  assert.equal(moved.sent.length, 2);
  resign(moved, id);
  assert.equal((await moved.run('issue', { ...resume, runId: 125 })).action, 'queue_merge');
  assert.deepEqual(moved.models(), [terra, sol, sol]);
  assert.equal((await moved.read()).usage.base_refresh, 1);
});

test('구성 변경은 CI 보완 승인을 소비하지 않는다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'earth'),
    (r) => ((f.local.ci = 'pass'), r),
  ]);
  await f.run();
  f.local.ci = 'fail';
  await f.run('followup');
  const repair = { ...resume, ciAttempt: '91/1', note: '단위 테스트 실패' };
  const id = resign(f, other);
  assert.equal((await f.run('issue', { ...repair, runId: 124 })).reason, 'model_profile_changed');
  const c = await f.read();
  assert.equal(c.execution.status, 'ci_failed');
  assert.equal(c.usage.manual_ci, undefined);
  resign(f, id);
  assert.equal((await f.run('issue', { ...repair, runId: 125 })).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, terra, sol]);
});

test('서명된 기록의 프로필 값이 규격과 다르면 읽지 않는다', async (t) => {
  const f = balanced(t);
  await f.run();
  for (const id of ['short', '', null, 1]) {
    const old = resign(f, id);
    await assert.rejects(f.read(), JSON.stringify(id));
    resign(f, old);
  }
  assert.ok(await f.read());
});

test('구형 기록은 과거 모델을 추정하지 않고 기존 교차 구성으로 이어간다', async (t) => {
  const f = fixture(t);
  f.local.respond = (dev, result) =>
    dev ? result : { ...result, status: 'needs_human', verdict: 'hold' };
  await f.run();
  assert.equal((await f.read()).approval.models, undefined);
  f.rt.config.modelProfile = 'balanced';
  f.local.respond = undefined;
  const seen = [];
  const request = f.hooks.request;
  f.hooks.request = (url, opts) => (seen.push(JSON.parse(opts.body).model), request(url, opts));
  assert.equal((await f.run('issue', { ...resume, runId: 124 })).action, 'queue_merge');
  assert.deepEqual(seen, ['test-claude']);
  assert.equal((await f.read()).approval.models, undefined);
});

test('기존 구성은 식별값이 없고 balanced는 기존 다섯 단계를 배정한다', () => {
  assert.deepEqual(profileFor({}, 'codex'), profileFor({ modelProfile: 'adaptive' }, 'codex'));
  assert.equal(profileFor({ modelProfile: 'legacy' }, 'codex'), undefined);
  assert.equal(profileFor({ modelProfile: 'balanced' }, 'claude'), undefined);
  const models = profileFor({ modelProfile: 'balanced' }, 'codex');
  assert.match(models.id, /^[a-f0-9]{64}$/);
  const state = { models, developer: 'codex' };
  assert.deepEqual(
    activeSteps(models).map((step) => assignment(state, step).model),
    [terra, terra, sol, luna, terra],
  );
  assert.deepEqual(assignment({ developer: 'claude' }, 'review'), { agent: 'codex' });
});

const row = (step, model, usage, extra = {}) => ({
  agent: 'codex',
  mode: step === 'review' ? 'review' : 'development',
  step,
  requestedModel: model,
  responseModel: model,
  complete: true,
  attempt: 1,
  elapsedMs: 1500,
  usage,
  ...extra,
});
const tokens = (input, read, write, output) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: read, cache_write_tokens: write },
  output_tokens: output,
  total_tokens: input + output,
});

test('단계별 요약은 재시도·실패·시간과 확인된 비용을 한 번씩만 합산한다', () => {
  const tracker = createModelUsageTracker({
    log: () => {},
    stepLabels: { development: '최초 개발', review: '독립 리뷰', revision: '리뷰 반영' },
    price: estimate,
  });
  tracker.record(
    row('development', terra, undefined, { complete: false, responseModel: undefined }),
  );
  tracker.record(row('development', terra, tokens(1000000 / 10, 0, 0, 1000), { attempt: 2 }));
  tracker.record(row('review', sol, tokens(1000, 0, 500, 100)));
  tracker.record(row('review', sol, tokens(1000, 0, 500, 100), { agent: 'openai' }));
  tracker.record(row('review', sol, tokens(1000, 0, 500, 100), { agent: 'xai' }));
  tracker.record(row('review', sol, tokens(1000, undefined, 0, 100)));
  tracker.record(row('review', sol, tokens(1000, 0, 0, 100)));
  const text = tracker.summary();
  assert.match(text, /\| 추정 비용 \| OpenAI 캐시 쓰기 관측·비용 미확인 \|/);
  assert.match(
    text,
    /최초 개발 · 요청 gpt-6\.1-terra · 응답 미확인 \| 1 \| 0 \| 0 \| 1 \| 1\.5 \| 미확인 \| 0 \|/,
  );
  assert.match(
    text,
    /최초 개발 · 요청 gpt-6\.1-terra · 응답 gpt-6\.1-terra \| 1 \| 1 \| 1 \| 0 \| 1\.5 \| \$0\.105000 \| 0 \|/,
  );
  assert.match(
    text,
    /독립 리뷰 .* \| 5 \| 0 \| 5 \| 0 \| 7\.5 \| \$0\.003000 \(1\/5건만 확인\) \| 2 \|/,
  );
  assert.doesNotMatch(text, /리뷰 반영/);
});

test('단가나 사용량을 확인하지 못한 요청은 비용을 추정하지 않는다', () => {
  const cost = (model, usage, extra) => {
    let seen;
    createModelUsageTracker({ log: () => {}, price: (v) => (seen = estimate(v)) }).record(
      row('development', model, usage, extra),
    );
    return seen;
  };
  assert.equal(cost(luna, tokens(100000, 50000, 0, 10000)), 0.0105);
  assert.equal(cost(luna + '-2026-09-03', tokens(100000, 50000, 0, 10000)), 0.0105);
  assert.equal(cost(sol, tokens(0, 0, 0, 0)), 0);
  assert.equal(cost(astra, tokens(100000, 50000, 0, 10000)), 0.82);
  for (const [model, usage, extra] of [
    ['gpt-6-luna-mini', tokens(10, 0, 0, 1)],
    ['constructor', tokens(10, 0, 0, 1)],
    [sol, undefined],
    [sol, { input_tokens: 10, output_tokens: 1, total_tokens: 11 }],
    [sol, tokens(272001, 0, 0, 1)],
    [sol, tokens(10, 0, 0, 1), { complete: false }],
    [sol, tokens(10, 0, 0, 1), { agent: 'claude' }],
    [sol, tokens(10, 0, 0, 1), { responseModel: undefined }],
  ])
    assert.equal(cost(model, usage, extra), undefined, model);
});

// Answers the listed calls as another model, as a provider alias or fallback would.
function answerAs(f, names) {
  const request = f.hooks.request;
  f.hooks.request = async (...args) => {
    const data = await (await request(...args)).json();
    const name = names[f.sent.length - 1];
    const usage = tokens(10, 0, 0, 5);
    return Response.json({ ...data, usage, ...(name !== undefined && { model: name }) });
  };
}
async function refused(f, calls) {
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'self_review');
  assert.equal(c.evidence.reviewed, undefined);
  assert.equal(f.sent.length, calls);
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  return c;
}

test('중간 제출이나 교정 전 응답을 리뷰 모델이 작성했으면 그 편집을 반영하지 않는다', async (t) => {
  const partial = (r) => ({ ...edit(r, 'orbit'), status: 'in_progress' });
  const invalid = (r) => ({ ...edit(r, 'orbit'), title: '' });
  let n = 7;
  for (const first of [partial, invalid])
    for (const name of [sol, sol + '-2026-09-03', sol.toUpperCase()]) {
      const f = balanced(t, [undefined, block, first, (r) => edit(r, 'lunar')], n);
      n += 10;
      answerAs(f, { 2: name });
      await f.run();
      const before = f.local.git('rev-parse', 'ai/issue-' + f.rt.issue);
      // The conflict is known after the third reply, so no fourth request is paid for.
      const c = await refused(f, 3);
      assert.equal(c.usage.requests, 3);
      assert.equal(c.usage.measured, 3);
      assert.equal(c.usage.step_revision, 1);
      assert.equal(c.evidence.head, before);
      assert.throws(() => f.local.git('show', before + ':src/orbit.mjs'));
      // A later run must not forget who answered, nor spend another request.
      await f.run('issue', { ...resume, runId: 124 });
      assert.equal(f.sent.length, 3);
      assert.equal((await f.read()).evidence.reviewed, undefined);
    }
});

test('다른 단계나 앞선 호출의 작성 모델도 누적해 리뷰 응답과 비교한다', async (t) => {
  // An unplanned model wrote the first part and later answers the review.
  const f = balanced(t, [
    (r) => ({ ...edit(r, 'orbit'), status: 'in_progress' }),
    (r) => edit(r, 'lunar'),
  ]);
  answerAs(f, { 0: 'gpt-other', 2: 'gpt-other' });
  await f.run();
  const c = await refused(f, 3);
  assert.equal(c.execution.actors.development.response, terra);
  assert.deepEqual(c.execution.authors, ['codex:' + terra, 'codex:gpt-other']);

  // The final reply counts too, before the candidate is published.
  const direct = balanced(t, [], 17);
  answerAs(direct, { 0: sol });
  await direct.run();
  await refused(direct, 1);
  assert.equal(direct.local.prCount, 0);
});

test('응답 모델을 확인할 수 없으면 balanced의 독립 리뷰로 인정하지 않는다', async (t) => {
  let n = 7;
  // Neither a missing name nor a malformed one shows that the two models differ.
  for (const [at, name, calls] of [
    [0, null, 1],
    [0, sol + ' ', 1],
    [1, null, 2],
    [1, terra + ' ', 2],
  ]) {
    const f = balanced(t, [], n);
    n += 10;
    answerAs(f, { [at]: name });
    await f.run();
    const c = await f.read();
    assert.equal(c.execution.reasonCode, 'model_unconfirmed');
    assert.equal(c.evidence.reviewed, undefined);
    assert.equal(f.sent.length, calls);
  }
  // The legacy pair uses two providers, so it does not depend on the name.
  const old = fixture(t, 'automatic', n);
  const request = old.hooks.request;
  old.hooks.request = async (...args) =>
    Response.json({ ...(await (await request(...args)).json()), model: null });
  assert.equal((await old.run()).action, 'queue_merge');
});

test('리뷰 대화의 앞선 응답에 작성 모델이 섞이면 마지막 응답이 달라도 승인하지 않는다', async (t) => {
  const f = balanced(t, [undefined, (r) => ({ ...r, summary: '' })]);
  answerAs(f, { 1: terra });
  await f.run();
  assert.deepEqual(f.models(), [terra, sol]);
  await refused(f, 2);
});

const astra = 'gpt-6.3-astra';
test('fast는 Sol이 개발하고 Terra의 차단 지적을 Luna가 반영한다', async (t) => {
  const f = balanced(t, [undefined, block, (r) => edit(r, 'lunar')]);
  f.rt.config.modelProfile = 'fast';
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [sol, terra, luna, terra]);
});
test('quality는 두 리뷰를 동시에 전송하고 둘 다 통과해야 승인한다', async (t) => {
  const f = balanced(t);
  f.rt.config.modelProfile = 'quality';
  const request = f.hooks.request;
  let active = 0,
    peak = 0;
  f.hooks.request = async (...args) => {
    active++;
    peak = Math.max(active, peak);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await request(...args);
    } finally {
      active--;
    }
  };
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(peak, 2);
  assert.deepEqual(f.models(), [terra, sol, astra]);
  const c = await f.read();
  assert.equal(c.usage.requests, 3);
  assert.equal(c.execution.actors.second_review.response, astra);
  assert.match(f.local.reports[0].body, /gpt-6\.3-astra/);
});
test('quality는 Astra만 차단해도 Terra가 수정하고 양쪽이 새 후보를 검토한다', async (t) => {
  const f = balanced(t, [undefined, undefined, block, (r) => edit(r, 'earth')]);
  f.rt.config.modelProfile = 'quality';
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, astra, terra, sol, astra]);
  assert.equal((await f.read()).usage.requests, 6);
});

for (const first of [true, false]) {
  const who = first ? 'Sol' : 'Astra';
  test('quality는 ' + who + ' 요약의 잘림 경계에 걸친 인증정보를 공개하지 않는다', async (t) => {
    const prefix = first ? 'AKIA' : 'AIza';
    const sensitive = (r) => ({
      ...r,
      summary: '가'.repeat(151) + prefix + 'Z'.repeat(first ? 16 : 35),
    });
    const clean = (r) => ({ ...r, summary: '다른 리뷰의 안전한 요약' });
    const f = balanced(t, [undefined, ...(first ? [sensitive, clean] : [clean, sensitive])]);
    f.rt.config.modelProfile = 'quality';
    assert.equal((await f.run()).action, 'queue_merge');
    const body = f.local.reports[0].body;
    assert.ok(!body.includes(prefix));
    assert.match(body, /인증정보 형식 감지로 생략/);
    assert.match(body, /다른 리뷰의 안전한 요약/);
  });
  test(
    'quality는 ' + who + ' 유보 시 상대의 차단 위치만 보존하고 자동 보완하지 않는다',
    async (t) => {
      const hold = (r) => ({
        ...r,
        status: 'needs_human',
        verdict: 'hold',
        reasonDetailCode: 'missing_context',
      });
      const f = balanced(t, [undefined, ...(first ? [hold, block] : [block, hold])]);
      f.rt.config.modelProfile = 'quality';
      await f.run();
      const c = await f.read();
      assert.equal(c.execution.reasonCode, 'review_blocked');
      assert.equal(c.evidence.reviewed, undefined);
      assert.equal(c.usage.requests, 3);
      assert.equal(f.local.pr.draft, true);
      const body = f.local.reports[0].body;
      assert.match(body, /판단 보류/);
      assert.match(body, /머지 차단 .*src\/sum\.mjs:2/);
      assert.doesNotMatch(body, /음수 처리 누락|보완 필요/);
    },
  );
}
test('quality는 8요청에서 첫 리뷰 탐색보다 수정 모델의 원문 조회 여유를 우선한다', async (t) => {
  const f = balanced(t, [undefined, block, undefined, (r) => edit(r, 'earth')]);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.limits.requests = 8;
  assert.equal((await f.run()).action, 'queue_merge');
  for (const s of f.sent.slice(1, 3)) assert.equal(JSON.parse(s.body).tool_choice, 'none');
  assert.notEqual(JSON.parse(f.sent[3].body).tool_choice, 'none');
});

test('quality는 병렬 리뷰에서 다음 보완과 양쪽 재리뷰를 위한 최소 세 요청을 남긴다', async (t) => {
  const f = balanced(t, [undefined, block, undefined, (r) => edit(r, 'earth')]);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.limits.requests = 6;
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.sent.length, 6);
  assert.match(f.local.comment.body, /잔여 0회 · 보완과 병렬 재리뷰 최소 3회/);
  for (const s of f.sent.slice(1)) assert.equal(JSON.parse(s.body).tool_choice, 'none');
});

test('quality는 두 리뷰의 예산을 먼저 확보하고 재리뷰 예산이 없으면 보완하지 않는다', async (t) => {
  const f = balanced(t, [undefined, block]);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.limits.requests = 5;
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'budget_exhausted');
  assert.equal(c.usage.requests, 3);
  assert.equal(c.evidence.reviewed, undefined);
  assert.deepEqual(f.models(), [terra, sol, astra]);
});
test('quality에서 한 리뷰만 형식 교정이 필요하면 그 모델만 다시 호출한다', async (t) => {
  const f = balanced(t, [undefined, (r) => ({ ...r, summary: '' })]);
  f.rt.config.modelProfile = 'quality';
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, astra, sol]);
  assert.equal((await f.read()).usage.requests, 4);
});
test('quality는 Astra 작성 또는 중복된 리뷰 모델 응답을 승인하지 않는다', async (t) => {
  const f = balanced(t);
  f.rt.config.modelProfile = 'quality';
  answerAs(f, { 0: astra });
  await f.run();
  await refused(f, 1);
  const duplicate = balanced(t, [], 17);
  duplicate.rt.config.modelProfile = 'quality';
  const send = duplicate.hooks.request;
  duplicate.hooks.request = async (...args) => {
    const data = await (await send(...args)).json();
    return Response.json({ ...data, model: data.model === astra ? sol : data.model });
  };
  await duplicate.run();
  const c = await duplicate.read();
  assert.equal(c.execution.reasonCode, 'model_unconfirmed');
  assert.equal(c.evidence.reviewed, undefined);
});
test('quality는 응답 한 건을 잃으면 두 요청의 차감을 유지하고 부분 승인하지 않는다', async (t) => {
  const f = balanced(t);
  f.rt.config.modelProfile = 'quality';
  const send = f.hooks.request;
  f.hooks.request = async (...args) => {
    const res = await send(...args);
    if (JSON.parse(args[1].body).model === astra) throw Error('lost');
    return res;
  };
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reservation?.kind, 'review');
  assert.equal(c.usage.requests, 3);
  assert.equal(c.evidence.reviewed, undefined);
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  assert.equal(f.sent.length, 3);
});

test('quality는 요청 한도가 3회면 두 판정을 받고 2회면 최초 개발부터 보내지 않는다', async (t) => {
  const f = balanced(t);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.limits.requests = 3;
  assert.equal((await f.run()).action, 'queue_merge');
  assert.deepEqual(f.models(), [terra, sol, astra]);
  const small = balanced(t, [], 17);
  small.rt.config.modelProfile = 'quality';
  small.rt.config.limits.requests = 2;
  await small.run();
  assert.deepEqual(small.models(), []);
});

test('quality는 두 리뷰의 서로 다른 지적을 한 번에 전달한다', async (t) => {
  const another = (r) => ({
    ...block(r),
    verdict: 'major',
    findings: [blocker, { ...blocker, defect: '경계값 누락' }],
  });
  const f = balanced(t, [undefined, block, another, (r) => edit(r, 'earth')]);
  f.rt.config.modelProfile = 'quality';
  assert.equal((await f.run()).action, 'queue_merge');
  assert.equal(f.sent[3].body.split('음수 처리 누락').length, 2);
  assert.match(f.sent[3].body, /경계값 누락/);
  assert.equal((await f.read()).usage.repairs, 1);
});

test('리뷰 반영만 후보 기준 수정 절차를 받고 새 후보를 독립 검토한다', async (t) => {
  const f = balanced(t, [undefined, block, (r) => edit(r, 'earth')]);
  assert.equal((await f.run()).action, 'queue_merge');
  const calls = f.sent.map((s) => JSON.parse(s.body).input);
  for (const i of [0, 1, 3]) assert.doesNotMatch(calls[i][0].content, /차단 지적 반영/);
  const [instructions, context] = calls[2];
  assert.match(instructions.content, /도구를 사용할 수 없는 경우/);
  assert.match(instructions.content, /차단 지적 반영.*read_diff.*read_file.*before.*needs_human/);
  const data = JSON.parse(context.content);
  assert.deepEqual(data.feedback, [blocker]);
  assert(data.diffStart.length > 0);
  assert.equal(data.diffTruncated, false);
  assert.equal(data.previousCandidate, undefined);
});

for (const profile of ['balanced', 'quality']) {
  test(profile + ' 재리뷰에서 직전 후보 대비 긴 수정분의 마지막 줄을 읽는다', async (t) => {
    const parallel = profile === 'quality';
    const revision = (r) => ({
      ...r,
      edits: [
        {
          path: 'src/long.mjs',
          before: null,
          after: '// extra line\n'.repeat(350) + 'export const tail167 = true;\n',
        },
      ],
    });
    const f = balanced(t, [undefined, block, ...(parallel ? [block] : []), revision]);
    f.rt.config.modelProfile = profile;
    const send = f.hooks.request;
    const reads = [],
      inputs = [];
    f.hooks.request = async (url, options) => {
      const body = JSON.parse(options.body);
      const context = JSON.parse(body.input[1].content);
      const result = body.input.find((item) => item.type === 'function_call_output');
      if (!result) inputs.push(body);
      if (context.previousBlockers && !result)
        return Response.json({
          model: body.model,
          status: 'completed',
          output: [
            {
              type: 'function_call',
              call_id: 'delta',
              name: 'read_revision_diff',
              arguments: JSON.stringify({ line: -2, count: 1 }),
            },
          ],
        });
      if (result) reads.push(result.output);
      return send(url, options);
    };
    const d = await f.run();
    assert.equal(d.action, 'queue_merge', d.reason);
    assert.equal(reads.length, parallel ? 2 : 1);
    for (const output of reads) assert.match(output, /^\d+ \+export const tail167 = true;/);
    for (const body of inputs) {
      const x = JSON.parse(body.input[1].content);
      const tool = body.tools.find((v) => v.name === 'read_revision_diff');
      assert.equal(!!tool, !!x.previousBlockers);
      if (!tool) continue;
      assert.equal(x.previousBlockers.truncated, true);
      assert.equal(x.previousBlockers.deltaStart.length, 3200);
      assert.match(x.previousBlockers.deltaStart, /long\.mjs/);
      assert.doesNotMatch(x.previousBlockers.deltaStart, /tail167|sum\.mjs/);
      assert.match(x.diffStart, /sum\.mjs/);
      assert.match(body.input[0].content, /read_revision_diff.*지적 범위.*기존 동작/);
      assert.equal(Object.keys(x).includes('revisionDiff'), false);
    }
    assert.doesNotMatch(JSON.stringify(await f.read()), /tail167|extra line/);
    f.local.advance();
    const refreshed = await f.run('issue', { runId: 125 });
    assert.equal(refreshed.action, 'queue_merge', refreshed.reason);
    assert.equal(
      inputs.at(-1).tools.some((v) => v.name === 'read_revision_diff'),
      false,
    );
  });
}

test('긴 후보는 리뷰 반영에 diff 미리보기의 잘림을 알린다', async (t) => {
  const f = balanced(t, [
    (r) => ({
      ...r,
      edits: [{ path: 'src/long.mjs', before: null, after: '// data\n'.repeat(1800) }],
    }),
    block,
    (r) => edit(r, 'more'),
  ]);
  assert.equal((await f.run()).action, 'queue_merge');
  const context = JSON.parse(JSON.parse(f.sent[2].body).input[1].content);
  assert.equal(context.diffTruncated, true);
  assert.equal(context.diffStart.length, 12000);
});

test('승인 CI 조건은 보완과 새 HEAD 재리뷰에만 전달하고 원문을 기록하지 않는다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'excel'),
    (r) => {
      f.local.ci = 'pass';
      return r;
    },
  ]);
  await f.run();
  f.local.ci = 'fail';
  await f.run('followup');
  const { evidence: e } = await f.read();
  const note =
    'approve-ci:' +
    JSON.stringify({
      issue: 7,
      pr: e.pullNumber,
      base: e.base,
      head: e.head,
      source: '91/1',
      requirement: 'CSV 유지 및 Excel-compatibility-159 승인',
    });
  const d = await f.run('issue', { ...resume, ciAttempt: '91/1', note, runId: 124 });
  assert.equal(d.action, 'queue_merge', d.reason);
  assert.deepEqual(
    f.sent.map((x) => x.body.includes('Excel-compatibility-159')),
    [false, false, true, true],
  );
  const c = await f.read();
  assert.notEqual(c.evidence.head, e.head);
  assert.equal(c.evidence.reviewed, c.evidence.validated);
  assert.doesNotMatch(JSON.stringify(c), /Excel-compatibility-159/);
  await f.run('merge', { runId: 125 });
  assert.equal(f.local.mergeCount, 1);
  await f.run('followup', { runId: 126 });
  assert.equal((await f.read()).execution.status, 'completed');
  assert.equal(c.usage.manual_ci, 1);
});
test('다른 파일만 바꾸고 같은 원인을 바꾸어 표현하면 보완을 두 번 차감하지 않는다', async (t) => {
  const f = balanced(t, [
    undefined,
    block,
    (r) => edit(r, 'elsewhere'),
    (r) => ({
      ...block(r),
      findings: [
        {
          ...blocker,
          line: 3,
          defect: '음수 입력이 아직 처리되지 않음',
          evidence: 'src/sum.mjs:3',
        },
      ],
    }),
  ]);
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'repeated_review');
  assert.match(f.sent[3].body, /previousBlockers/);
  assert.equal(c.usage.repairs, 1);
  assert.equal(c.usage.requests, 4);
});

const ciNote = (f, c, patch = {}) =>
  'approve-ci:' +
  JSON.stringify({
    issue: f.rt.issue,
    pr: c.evidence.pullNumber,
    base: c.evidence.base,
    head: c.evidence.head,
    source: '91/1',
    requirement: '승인 조건 conditional-159',
    ...patch,
  });
async function failed(f) {
  await f.run();
  f.local.ci = 'fail';
  assert.equal((await f.run('followup')).reason, 'ci_failed');
  return f.read();
}
test('CI 명시 승인 대상 불일치·권한 부족·시도 변경은 예약 전에 거부한다', async (t) => {
  const f = balanced(t);
  const c = await failed(f);
  for (const patch of [
    { issue: 99 },
    { head: c.evidence.base },
    { base: c.evidence.head },
    { pr: 99 },
    { source: '91/2' },
    { requirement: '  ' },
    { requirement: 'password=bad' },
  ]) {
    const d = await f.run('issue', {
      ...resume,
      ciAttempt: '91/1',
      note: ciNote(f, c, patch),
      runId: 124,
    });
    assert.equal(d.reason, 'ci_candidate');
  }
  for (const extra of [{ actor: 'reader' }, { ciAttempt: '91/2' }]) {
    await f.run('issue', {
      ...resume,
      ciAttempt: '91/1',
      note: ciNote(f, c),
      runId: 125,
      ...extra,
    });
  }
  assert.equal(f.sent.length, 2);
  assert.equal((await f.read()).usage.manual_ci, undefined);
});
const reviewHold = (r) => ({
  ...r,
  status: 'needs_human',
  verdict: 'hold',
  reasonDetailCode: 'human_decision',
});
test('CI 조건은 로컬 검사 보완과 보류 후 재개에도 동일하고 중복 예약과 철회를 막는다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'first'),
    (r) => edit(r, 'second'),
    reviewHold,
    (r) => {
      f.local.ci = 'pass';
      return r;
    },
  ]);
  f.rt.config.limits.attempts = 3;
  const c = await failed(f);
  failOnce(f, 1);
  const input = { ...resume, ciAttempt: '91/1', note: ciNote(f, c), runId: 124 };
  await f.run('issue', input);
  assert.equal((await f.read()).execution.reasonCode, 'review_blocked');
  await f.run('issue', { ...input, runId: 125 });
  assert.equal(f.sent.length, 5);
  const d = await f.run('issue', { ...resume, runId: 126 });
  assert.equal(d.action, 'queue_merge', d.reason);
  const approvals = f.sent
    .slice(2)
    .map((x) => JSON.parse(JSON.parse(x.body).input[1].content).approvedCI);
  assert.equal(approvals.length, 4);
  for (const a of approvals) {
    assert.equal(a.actor, 'maintainer');
    assert.equal(a.head, c.evidence.head);
    assert.deepEqual(a, approvals[0]);
  }
  const saved = await f.read();
  assert.equal(saved.usage.manual_ci, 1);
  assert.equal(saved.usage.repairs, 1);
  f.events.push(
    { ...f.events[0], id: 2, label: { name: 'ai:stop' }, event: 'labeled' },
    { ...f.events[0], id: 3, label: { name: 'ai:stop' }, event: 'unlabeled' },
  );
  assert.equal((await f.run('issue', { ...resume, runId: 127 })).action, 'hold');
  assert.equal(f.sent.length, 6);
});
test('병렬 중복 지적을 한 번 반영하고 보류 후 재개해도 같은 근거로 중단한다', async (t) => {
  const f = balanced(t, [
    undefined,
    block,
    block,
    (r) => edit(r, 'tryagain'),
    reviewHold,
    undefined,
    block,
    block,
  ]);
  f.rt.config.modelProfile = 'quality';
  f.rt.config.limits.attempts = 3;
  await f.run();
  const c = await f.read();
  assert.equal(c.execution.reasonCode, 'review_blocked');
  assert.doesNotMatch(JSON.stringify(c), /음수 처리/);
  await f.run('issue', { ...resume, runId: 124 });
  const x = await f.read();
  assert.equal(x.usage.repairs, 1);
  assert.equal(x.execution.reasonCode, 'repeated_review');
  for (const call of f.sent.slice(4)) {
    const body = JSON.parse(call.body);
    assert(body.tools.some((tool) => tool.name === 'read_revision_diff'));
    const p = JSON.parse(body.input[1].content).previousBlockers;
    assert.match(p.deltaStart, /tryagain\.mjs/);
    assert.doesNotMatch(p.deltaStart, /sum\.mjs/);
    assert.equal(p.items.length, 1);
    assert.equal(p.to, x.evidence.head);
    assert.notEqual(p.from, p.to);
  }
});

test('두 지적 중 일부만 남으면 계속하고 해결된 뒤의 회귀도 새 지적으로 처리한다', async (t) => {
  const other = { ...blocker, defect: '정수 오버플로', impact: '범위 초과', fix: '정수 검사' };
  const both = (r) => ({ ...block(r), findings: [blocker, other] });
  const next = (r) => ({ ...block(r), findings: [other] });
  const f = balanced(t, [
    undefined,
    both,
    (r) => edit(r, 'a'),
    next,
    (r) => edit(r, 'b'),
    block,
    (r) => edit(r, 'c'),
  ]);
  Object.assign(f.rt.config.limits, { requests: 20, repairs: 6 });
  const d = await f.run();
  assert.equal(d.action, 'queue_merge', d.reason);
  const c = await f.read();
  assert.equal(c.usage.repairs, 3);
  assert.equal(c.execution.priorReview, undefined);
  assert.equal(c.execution.lastFinding, undefined);
  assert.deepEqual(c.execution.comparison.states, ['resolved']);
});
test('위치·순서가 바뀐 재요청과 부분 수정·새 회귀를 구분한다', async () => {
  const { compareBlockers, prior, comparison } = await import('../src/review-comparison.ts');
  const s = { base: 'b', head: 'a' },
    key = 'fixture-only';
  const b = { ...blocker, defect: '오버플로', fix: '범위 검사', evidence: '범위 누락' };
  compareBlockers(s, key, [blocker, b]);
  s.head = 'c';
  const p = prior(key, s);
  const previous = comparison(
    p,
    'c',
    '+++ b/src/sum.mjs\n' + 'x'.repeat(9000),
    new Set([blocker.path]),
  );
  assert.equal(previous.deltaStart.length, 3200);
  assert(previous.truncated);
  const changed = {
    ...blocker,
    line: 7,
    defect: '음수 처리 실패',
    evidence: '[R1:unchanged] 확인',
  };
  assert(
    compareBlockers(
      { ...s },
      key,
      [{ ...b, evidence: '[R2:unchanged] 범위 누락' }, changed],
      previous,
      p,
    ),
  );
  assert(
    !compareBlockers(
      { ...s },
      key,
      [{ ...b, evidence: '[R2:partial] 범위 일부만 검사' }, changed],
      previous,
      p,
    ),
  );
  assert(
    !compareBlockers(
      { ...s },
      key,
      [{ ...b, defect: '0 오인', fix: '0 허용' }, changed],
      previous,
      p,
    ),
  );
  assert.throws(() => prior('another-key', s), { code: 'checkpoint_invalid' });
});

test('기본 보완을 다 써도 이전 차단 해소가 확인된 새 결함은 보완 후 독립 재리뷰한다', async (t) => {
  const f = balanced(t, [
    undefined,
    block,
    (r) => ({ ...r, edits: [{ path: blocker.path, before: 'a - b;', after: 'Number(a) - b;' }] }),
    (r) => ({
      ...block(r),
      summary: '[R1:resolved] 숫자 변환으로 음수 입력 문제를 해결했습니다.',
      findings: [
        {
          ...blocker,
          line: 1,
          defect: '덧셈 변환 누락',
          evidence: '덧셈에서 변환 누락',
          fix: '덧셈 입력 변환',
        },
      ],
    }),
    (r) => ({ ...r, edits: [{ path: blocker.path, before: 'a + b;', after: 'Number(a) + b;' }] }),
  ]);
  f.rt.config.limits.repairs = 1;
  f.rt.config.limits.progressRepairs = 1;
  await f.run();
  const c = await f.read();
  assert.equal(c.usage.progress_repairs, 1);
  assert.equal(c.usage.repairs, 2);
  assert.equal(c.evidence.validated, c.evidence.reviewed);
  assert.deepEqual(f.models(), [terra, sol, luna, sol, luna, sol]);
});

test('수정 응답 후 게시 전 한도 대기는 동일 HEAD 반복 지적으로 보지 않는다', async (t) => {
  const { RateLimitError } = await import('../src/github/rate-limit.ts');
  const f = balanced(t, [
    undefined,
    block,
    (r) => edit(r, 'first'),
    block,
    (r) => edit(r, 'second'),
  ]);
  const runner = f.hooks.runner;
  let interrupted = false;
  f.hooks.runner = (...args) => {
    if (!interrupted && f.sent.length === 3) {
      interrupted = true;
      throw new RateLimitError(Date.now() + 60000, 'primary');
    }
    return runner(...args);
  };
  assert.equal((await f.run()).reason, 'github_rate_limit');
  const original = await f.read();
  assert.equal(original.usage.repairs, 1);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 61000);
  const resumed = await f.run('issue', { runId: 124 });
  assert.equal(resumed.action, 'queue_merge', resumed.reason);
  const end = await f.read();
  assert.notEqual(end.evidence.head, original.evidence.head);
  assert.equal(end.usage.repairs, 2);
  assert.equal(end.usage.requests, 6);
  assert.equal(end.evidence.reviewed, end.evidence.validated);
});
test('CI 승인 뒤 기준 전진은 기존 근거를 보존하고 새 후보를 검사·재리뷰한다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'excel'),
    (r) => {
      f.local.ci = 'pass';
      return r;
    },
  ]);
  const failedState = await failed(f);
  const d = await f.run('issue', {
    ...resume,
    ciAttempt: '91/1',
    note: ciNote(f, failedState),
    runId: 124,
  });
  assert.equal(d.action, 'queue_merge');
  const old = await f.read();
  f.local.advance();
  const updated = await f.run('issue', { runId: 125 });
  assert.equal(updated.action, 'queue_merge', updated.reason);
  const c = await f.read();
  assert.deepEqual(c.execution.ciGrant, old.execution.ciGrant);
  assert.equal(c.execution.ciGrant.base, failedState.evidence.base);
  assert.notEqual(c.evidence.head, old.evidence.head);
  assert.notEqual(c.evidence.base, old.evidence.base);
  assert.equal(c.usage.manual_ci, 1);
  assert.equal(c.usage.base_refresh, 1);
  assert.equal(c.evidence.validated, c.evidence.reviewed);
  assert.notEqual(c.evidence.reviewed, old.evidence.reviewed);
  assert.match(f.sent.at(-1).body, /conditional-159/);
  assert.equal(f.sent.length, 5);
});
test('추가 승인 보류 리뷰에는 검증한 위치만 공개하고 승인 원문은 숨긴다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'excel'),
    (r) => ({
      ...reviewHold(r),
      summary: 'conditional-159',
      findings: [
        { ...blocker, defect: 'conditional-159' },
        { ...blocker, path: 'src/missing.mjs' },
      ],
    }),
  ]);
  const c = await failed(f);
  await f.run('issue', { ...resume, ciAttempt: '91/1', note: ciNote(f, c), runId: 124 });
  const body = f.local.reports.at(-1).body;
  assert.match(body, /src\/sum\.mjs:2/);
  assert.doesNotMatch(body, /conditional-159|missing\.mjs/);
});
test('CI 보완 게시 후 재리뷰 도중 기준이 전진해도 새 후보를 다시 검증한다', async (t) => {
  const f = balanced(t, [
    undefined,
    undefined,
    (r) => edit(r, 'excel'),
    (r) => {
      f.local.ci = 'pass';
      f.local.advance();
      return r;
    },
  ]);
  const original = await failed(f);
  const d = await f.run('issue', {
    ...resume,
    ciAttempt: '91/1',
    note: ciNote(f, original),
    runId: 124,
  });
  assert.equal(d.action, 'queue_merge', d.reason);
  const c = await f.read();
  assert.equal(c.execution.ciGrant.base, original.evidence.base);
  assert.notEqual(c.evidence.base, original.evidence.base);
  assert.equal(c.usage.manual_ci, 1);
  assert.equal(c.usage.base_refresh, 1);
  assert.equal(c.evidence.validated, c.evidence.reviewed);
  assert.equal(f.sent.length, 5);
});

const scopeHold = (reasonDetailCode) => (r) => ({
  ...r,
  status: 'needs_human',
  edits: [],
  reasonDetailCode,
});
const manualCI = { ...resume, ciAttempt: '91/1', runId: 124, note: '호환 조건 확인' };
for (const detail of ['edit_scope', 'human_decision'])
  test(
    'CI 일반 메모로 ' + detail + ' 보류 후 동일 실패에만 명시 승인을 한 번 적용한다',
    async (t) => {
      const f = balanced(t, [
        undefined,
        undefined,
        scopeHold(detail),
        (r) => edit(r, 'excel'),
        (r) => {
          f.local.ci = 'pass';
          return r;
        },
      ]);
      const c = await failed(f);
      await f.run('issue', manualCI);
      const held = await f.read();
      assert.equal(held.execution.reasonCode, 'developer_blocked');
      assert.equal(held.execution.reasonDetailCode, detail);
      assert.equal(held.usage.manual_ci, 1);
      const approved = { ...manualCI, runId: 125, note: ciNote(f, c) };
      for (const patch of [
        { note: manualCI.note },
        { actor: 'reader' },
        { note: ciNote(f, c, { pr: 99 }) },
        { note: ciNote(f, c, { head: c.evidence.base }) },
        { note: ciNote(f, c, { base: c.evidence.head }) },
      ]) {
        const result = await f.run('issue', { ...approved, ...patch });
        assert.notEqual(result.action, 'repair');
        assert.equal(f.sent.length, 3);
      }
      const d = await f.run('issue', approved);
      assert.equal(d.action, 'queue_merge', d.reason);
      const end = await f.read();
      assert.equal(end.usage.manual_ci, 1);
      assert.equal(end.usage.manual_ci_scope, 1);
      assert.notEqual(end.evidence.head, c.evidence.head);
      assert.equal(end.evidence.reviewed, end.evidence.validated);
      assert.deepEqual(f.models(), [terra, sol, terra, terra, sol]);
      for (const call of f.sent.slice(3))
        assert.equal(JSON.parse(JSON.parse(call.body).input[1].content).approvedCI.source, '91/1');
      await f.run('issue', { ...approved, runId: 126 });
      assert.equal(f.sent.length, 5);
    },
  );
for (const scenario of [
  '다른 실패 실행',
  '중단 후 해제',
  '수정 게시 후',
  '승인 후 재보류',
  '다른 보류 사유',
])
  test('CI 범위 추가 승인 차단 · ' + scenario, async (t) => {
    const published = scenario === '수정 게시 후';
    const f = balanced(t, [
      undefined,
      undefined,
      published
        ? (r) => edit(r, 'excel')
        : scopeHold(scenario === '다른 보류 사유' ? 'missing_context' : 'edit_scope'),
      published ? reviewHold : scopeHold('human_decision'),
    ]);
    const c = await failed(f);
    await f.run('issue', manualCI);
    const held = await f.read();
    assert.equal(held.usage.manual_ci, 1);
    if (published) assert.notEqual(held.evidence.head, c.evidence.head);
    let source = '91/1';
    if (scenario === '다른 실패 실행') {
      const call = f.rt.repo.call;
      f.rt.repo.call = async (...args) => {
        const reply = await call(...args);
        if (reply?.workflow_runs) reply.workflow_runs[0].id = 92;
        return reply;
      };
      source = '92/1';
    }
    if (scenario === '중단 후 해제')
      f.events.push(
        { ...f.events[0], id: 2, label: { name: 'ai:stop' }, event: 'labeled' },
        { ...f.events[0], id: 3, label: { name: 'ai:stop' }, event: 'unlabeled' },
      );
    const input = { ...manualCI, ciAttempt: source, note: ciNote(f, held, { source }) };
    const repeat = scenario === '승인 후 재보류';
    if (repeat) {
      await f.run('issue', { ...input, runId: 125 });
      assert.equal((await f.read()).usage.manual_ci_scope, 1);
    }
    const count = f.sent.length;
    const result = await f.run('issue', { ...input, runId: 126 });
    assert.notEqual(result.action, 'repair');
    assert.equal(f.sent.length, count);
    assert.equal((await f.read()).usage.manual_ci_scope ?? 0, repeat ? 1 : 0);
  });

test('제목 교정 뒤 원래 편집을 검사하고 독립 리뷰한다', async (t) => {
  const f = balanced(t, [
    (r) => ({ ...r, title: '@bad' }),
    () => ({ title: '✨ 계산: 수정 반영', summary: '수정 완료' }),
  ]);
  await f.run();
  const c = await f.read();
  assert.deepEqual(f.models(), [terra, terra, sol]);
  assert.ok(c.evidence.validated);
  assert.equal(c.evidence.validated, c.evidence.reviewed);
});
