import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { install, check, latest } from '../scripts/installation.ts';
import { readConfig } from './fixtures.mjs';
const previous = 'a'.repeat(40),
  fixed = 'b'.repeat(40);
function target(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'consumer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.github/workflows');
  mkdirSync(dir, { recursive: true });
  const raw = readConfig(name);
  const { ci } = JSON.parse(raw);
  writeFileSync(join(root, '.github/ai-development.json'), raw);
  writeFileSync(join(dir, ci.workflow), readFileSync('examples/' + name + '/' + ci.workflow));
  return { root, dir };
}
for (const name of ['automatic', 'manual']) {
  test(name + ' · 버전 확인, 전체 호출부 일괄 교체, 재적용과 복귀', async (t) => {
    const { root, dir } = target(t, name);
    const snapshot = () =>
      readdirSync(dir)
        .sort()
        .map((p) => readFileSync(join(dir, p), 'utf8'));
    assert.equal(install(root, previous, true), 4);
    const baseline = snapshot();
    const path = join(dir, 'ai-reconcile.yml');
    const expected = readFileSync(path, 'utf8');
    const doc = parse(expected);
    assert.deepEqual(doc.on.push.branches, [JSON.parse(readConfig(name)).base]);
    assert.match(doc.jobs.reconcile.if, /github.ref_protected/);
    assert.match(doc.jobs.reconcile.if, /github.event.deleted == false/);
    assert.deepEqual(doc.on.issues.types, ['closed', 'reopened', 'edited', 'unlabeled']);
    assert.match(doc.jobs.reconcile.if, /github.event.label.name == 'ai:stop'/);
    const oldPush = expected
      .replace('edited, unlabeled]', 'edited]')
      .split('\n')
      .filter((line) => !line.includes('github.event.label.name'))
      .join('\n');
    writeFileSync(path, oldPush);
    assert.throws(() => check(root), { code: 'caller' });
    assert.equal(install(root, previous, true), 1);
    assert.equal(readFileSync(path, 'utf8'), expected);
    const legacy = readFileSync('test/fixtures/reconcile-target.yml', 'utf8')
      .replace('ENGINE_SHA', previous)
      .replace('CI_WORKFLOW_NAME', () => "'" + doc.on.workflow_run.workflows[0] + "'");
    writeFileSync(path, legacy);
    assert.throws(() => check(root), { code: 'caller' });
    assert.equal(install(root, previous, true), 1);
    assert.equal(readFileSync(path, 'utf8'), expected);
    const before = check(root);
    const newPin = await latest(async (url) =>
      url.endsWith('/latest')
        ? Response.json({ tag_name: 'v1.0.1' })
        : Response.json({ sha: fixed }),
    );
    assert.notEqual(before.pin, newPin);
    assert.equal(install(root, newPin, true), 3);
    assert.equal(check(root).pin, fixed);
    assert.deepEqual(
      snapshot(),
      baseline.map((s) => s.replaceAll(previous, fixed)),
    );
    assert.equal(install(root, newPin, true), 0);
    assert.equal(install(root, previous), 3);
    assert.deepEqual(snapshot(), baseline);
    const bot = parse(readFileSync(join(root, '.github/dependabot.yml'), 'utf8'));
    assert.deepEqual(bot.updates[0].groups['ai-dev-workflows'].patterns, [
      'han41858/ai-dev-workflows',
    ]);
  });
}
test('대조 호출부는 필수 CI 완료에서도 시작하고 CI 표시 이름 변경과 이전 호출부를 다룬다', (t) => {
  const { root, dir } = target(t, 'automatic');
  const p = join(dir, 'ai-reconcile.yml');
  // The caller published before CI completion started the reconcile workflow.
  writeFileSync(
    p,
    "name: AI 후속 작업 대조\nrun-name: AI 후속 실행과 실제 이슈 대조\non:\n  schedule:\n    - cron: '17,47 * * * *'\n  workflow_dispatch:\npermissions: {}\nconcurrency:\n  group: ai-reconcile\n  cancel-in-progress: false\njobs:\n  reconcile:\n    name: 누락된 실행 찾기\n    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)\n    runs-on: ubuntu-24.04\n    timeout-minutes: 15\n    environment: ai-development\n    permissions:\n      actions: write\n      issues: write\n      pull-requests: read\n      contents: read\n    steps:\n      - name: 대기 또는 중단된 이슈 재확인\n        uses: han41858/ai-dev-workflows@ENGINE_SHA\n        with:\n          stage: reconcile\n        env:\n          GH_TOKEN: ${{ github.token }}\n          AI_STATE_KEY: ${{ secrets.AI_STATE_KEY }}\n".replace(
      'ENGINE_SHA',
      previous,
    ),
  );
  for (const name of ['ai-development.yml', 'ai-compatibility.yml'])
    writeFileSync(
      join(dir, name),
      readFileSync('templates/' + name, 'utf8').replaceAll('ENGINE_SHA', previous),
    );
  const warning = t.mock.method(console, 'warn', () => {});
  assert.throws(() => check(root), { code: 'caller' });
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(install(root, fixed), 3);
  const doc = parse(readFileSync(p, 'utf8'));
  assert.deepEqual(doc.on.workflow_run, {
    workflows: ['예제 검사', 'AI 자동 개발'],
    types: ['completed'],
  });
  assert.deepEqual(Object.keys(doc.on), [
    'issues',
    'push',
    'repository_dispatch',
    'workflow_dispatch',
    'workflow_run',
  ]);
  assert.deepEqual(doc.on.push.branches, ['main']);
  assert.deepEqual(doc.on.repository_dispatch.types, [
    'ai-preview-ready-v1',
    'ai-dependencies-changed-v1',
  ]);
  assert.deepEqual(doc.on.issues.types, ['closed', 'reopened', 'edited', 'unlabeled']);
  assert.deepEqual(doc.concurrency, { group: 'ai-reconcile', queue: 'max' });
  assert.equal(doc.jobs.reconcile.steps.length, 1);
  assert.equal(doc.jobs.reconcile.steps[0].with.stage, 'reconcile');
  for (const guard of [
    "github.event.workflow_run.event == 'pull_request'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "startsWith(github.event.workflow_run.head_branch, 'ai/issue-')",
  ])
    assert.ok(doc.jobs.reconcile.if.includes(guard), guard);
  assert.deepEqual(doc.jobs.reconcile.permissions, {
    actions: 'write',
    issues: 'write',
    'pull-requests': 'read',
    deployments: 'read',
    contents: 'read',
  });
  const ci = join(dir, 'ci.yml'),
    raw = readFileSync(ci, 'utf8');
  writeFileSync(ci, raw.replace('name: 예제 검사', "name: It's CI"));
  assert.throws(() => check(root), { code: 'caller' });
  assert.equal(install(root, fixed), 1);
  assert.deepEqual(parse(readFileSync(p, 'utf8')).on.workflow_run.workflows, [
    "It's CI",
    'AI 자동 개발',
  ]);
  // Replacement patterns and quotes in the name must reach the caller unchanged.
  for (const name of ['CI $&', "$' CI $`", 'CI $1 $$', "A', 'B", 'CI ENGINE_SHA', 'BASE_BRANCH']) {
    writeFileSync(
      ci,
      raw.replace('name: 예제 검사', () => 'name: ' + JSON.stringify(name)),
    );
    assert.equal(install(root, fixed), 1);
    assert.deepEqual(parse(readFileSync(p, 'utf8')).on.workflow_run.workflows, [
      name,
      'AI 자동 개발',
    ]);
    assert.equal(check(root).pin, fixed);
  }
  // A list the project extended is not the generated form, so it is kept and reported.
  writeFileSync(ci, raw);
  assert.equal(install(root, fixed), 1);
  const extended = readFileSync(p, 'utf8').replace(
    "workflows: ['예제 검사', 'AI 자동 개발']",
    "workflows: ['예제 검사', 'Extra']",
  );
  const emptied = extended.replace("workflows: ['예제 검사', 'Extra']", 'workflows: []');
  for (const changed of [extended, emptied]) {
    writeFileSync(p, changed);
    assert.throws(() => check(root), { code: 'caller' });
    assert.throws(() => install(root, fixed), { code: 'conflict' });
    assert.equal(readFileSync(p, 'utf8'), changed);
  }
  writeFileSync(ci, raw.replace('name: 예제 검사\n', ''));
  assert.throws(() => check(root), { code: 'ci_workflow_name' });
});
test('버전 혼용, 의도하지 않은 권한·입력·표시 이름 변경, 시간 초과와 설정 충돌을 거부한다', (t) => {
  const { root, dir } = target(t, 'manual');
  install(root, previous);
  const p = join(dir, 'ai-development.yml'),
    raw = readFileSync(p, 'utf8');
  const doc = parse(raw);
  assert.match(doc['run-name'], /#.*inputs.issue/);
  assert.equal(doc.on.workflow_dispatch.inputs.issue.type, 'number');
  assert.equal(doc.on.workflow_dispatch.inputs.resume.type, 'boolean');
  assert.equal(doc.jobs.develop.environment, 'ai-development');
  assert.deepEqual(doc.concurrency, {
    group: 'ai-issue-${{ github.event.issue.number || inputs.issue }}',
    queue: 'max',
  });
  assert.deepEqual(doc.jobs.complete.concurrency, {
    group: 'ai-merge-${{ github.event.repository.default_branch }}',
    queue: 'max',
  });
  assert.equal(doc.on.workflow_dispatch.inputs.checkpoint.type, 'string');
  const marker = doc.jobs.develop.steps.at(-1);
  writeFileSync(
    p,
    raw.replace(/      - name: 자동 대조 인계 수신[\s\S]*?\n  complete:/, '  complete:'),
  );
  assert.equal(install(root, previous), 1);
  assert.equal(readFileSync(p, 'utf8'), raw);
  assert.equal(marker.name, '자동 대조 인계 수신');
  assert.ok(marker.if.includes("github.triggering_actor == 'github-actions[bot]'"));
  assert.match(
    marker.if,
    /github-actions.*inputs.checkpoint != ''.*steps.develop.outputs.ready == 'true'/,
  );
  for (const [from, to, code] of [
    [previous, fixed, 'version'],
    ['type: number', 'type: string', 'caller'],
    ['contents: read', 'contents: write', 'caller'],
    ['90', '10', 'caller'],
    ['issues:', 'pull_request_target:', 'caller'],
  ]) {
    writeFileSync(p, raw.replace(from, to));
    assert.throws(() => check(root), { code });
  }
  assert.throws(() => install(root, fixed), { code: 'conflict' });
  writeFileSync(p, raw);
  const ci = join(dir, 'validate.yml');
  writeFileSync(ci, readFileSync(ci, 'utf8').replace('단위 테스트', '새 이름'));
  assert.throws(() => check(root), { code: 'ci_name' });
});

test('게시와 머지는 단일 PAT를 쓰고 독립 대조와 호환성 검사에는 전달하지 않는다', () => {
  const caller = (name) => readFileSync('templates/ai-' + name + '.yml', 'utf8');
  const workflow = caller('development');
  const { jobs } = parse(workflow);
  for (const stage of ['develop', 'complete']) {
    const { env } = jobs[stage].steps.find((step) => step.with?.stage === stage);
    assert.equal(env.AI_GITHUB_TOKEN, '${{ secrets.AI_GITHUB_TOKEN }}');
    assert.equal(env.GH_TOKEN, '${{ github.token }}');
    assert.equal(env.AI_STATE_KEY, '${{ secrets.AI_STATE_KEY }}');
  }
  assert.doesNotMatch(workflow, /AI_(PUBLISH|MERGE)_TOKEN/);
  for (const name of ['reconcile', 'compatibility']) {
    assert.doesNotMatch(caller(name), /AI_(GITHUB|PUBLISH|MERGE)_TOKEN/);
  }
});

test('GHCR 인증 호출부의 설치 검증과 버전 갱신', (t) => {
  const { root, dir } = target(t, 'manual');
  const configPath = join(root, '.github/ai-development.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.image = 'ghcr.io/example/checks@sha256:' + 'a'.repeat(64);
  writeFileSync(configPath, JSON.stringify(config));
  install(root, previous);
  const caller = join(dir, 'ai-development.yml');
  const authenticate = (text) =>
    text
      .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
      .replace(/^(          stage: (?:develop|complete))$/gm, "$1\n          private-ghcr: 'true'");
  const authenticated = authenticate(readFileSync(caller, 'utf8'));
  writeFileSync(
    caller,
    authenticated.replace(/      - name: 자동 대조 인계 수신[\s\S]*?\n  complete:/, '  complete:'),
  );
  assert.equal(install(root, previous), 1);
  assert.equal(readFileSync(caller, 'utf8'), authenticated);
  install(root, previous, false, 'mixed');
  assert.equal(readFileSync(caller, 'utf8').split('private-ghcr:').length, 4);
  install(root, previous, false, 'v2');
  assert.equal(readFileSync(caller, 'utf8'), authenticated);
  const legacy = authenticate(
    readFileSync('test/fixtures/development-v2.yml', 'utf8').replaceAll('ENGINE_SHA', previous),
  );
  writeFileSync(
    caller,
    legacy.replace(
      /      manual_development_attempt:[\s\S]*?      review_head:/,
      '      review_head:',
    ),
  );
  assert.equal(install(root, previous), 1);
  assert.equal(readFileSync(caller, 'utf8'), authenticated);
  assert.equal(check(root).pin, previous);
  writeFileSync(
    caller,
    legacy.replace(/      development_note:[\s\S]*?\n\npermissions:/, '\npermissions:'),
  );
  assert.equal(install(root, fixed), 3);
  assert.equal(readFileSync(caller, 'utf8'), authenticated.replaceAll(previous, fixed));
  assert.equal(check(root).pin, fixed);
  writeFileSync(caller, readFileSync(caller, 'utf8').replace('packages: read', 'packages: write'));
  assert.throws(() => check(root), { code: 'caller' });
});

test('검증 게시 워크플로 누락과 지원 이벤트가 없는 설정을 설치·검사에서 거부한다', (t) => {
  const { root, dir } = target(t, 'manual');
  const config = JSON.parse(readConfig('manual'));
  config.preview = {
    environment: 'app-preview',
    vercel: {
      project: 'app',
      scope: 'team',
      publisher: { workflow: 'publish.yml', projectId: 'prj_123' },
    },
  };
  writeFileSync(join(root, '.github/ai-development.json'), JSON.stringify(config));
  const path = join(dir, 'publish.yml');
  assert.throws(() => install(root, fixed), { code: 'publisher_workflow' });
  assert.throws(() => check(root), { code: 'publisher_workflow' });
  const workflow = (events) =>
    writeFileSync(
      path,
      'on: ' +
        events +
        '\njobs:\n  publish:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
    );
  workflow('workflow_dispatch');
  assert.throws(() => install(root, fixed), { code: 'publisher_event' });
  workflow('repository_dispatch');
  install(root, fixed);
  assert.deepEqual(
    parse(readFileSync(join(dir, 'ai-reconcile.yml'), 'utf8')).on.workflow_run.workflows.slice(1),
    ['.github/workflows/publish.yml', 'AI 자동 개발'],
  );
  for (const events of [
    'repository_dispatch',
    '[issues, workflow_dispatch]',
    '{workflow_run: {workflows: [Build], types: [completed]}}',
  ]) {
    workflow(events);
    assert.equal(check(root).pin, fixed);
  }
  workflow('[pull_request, workflow_dispatch]');
  assert.throws(() => check(root), { code: 'publisher_event' });
  config.preview.vercel.publisher.workflow = 'dependabot.yml';
  writeFileSync(join(root, '.github/ai-development.json'), JSON.stringify(config));
  writeFileSync(join(root, '.github/dependabot.yml'), 'on: issues');
  assert.throws(() => check(root), { code: 'publisher_workflow' });
  writeFileSync(join(dir, 'dependabot.yml'), 'on: issues');
  assert.throws(() => check(root), { code: 'caller' });
  writeFileSync(join(dir, 'dependabot.yml'), 'name: .github/workflows/publish.yml\non: issues');
  assert.equal(check(root).pin, fixed);
});

test('이전 기본 호출부만 수동 재개 입력을 포함하도록 갱신한다', (t) => {
  const { root, dir } = target(t, 'automatic');
  install(root, previous);
  const path = join(dir, 'ai-development.yml');
  const current = readFileSync(path, 'utf8');
  const legacy = readFileSync('test/fixtures/development-v2.yml', 'utf8').replaceAll(
    'ENGINE_SHA',
    previous,
  );
  writeFileSync(
    path,
    legacy.replace(
      /      manual_development_attempt:[\s\S]*?      review_head:/,
      '      review_head:',
    ),
  );
  assert.equal(install(root, previous), 1);
  assert.equal(readFileSync(path, 'utf8'), current);
  const old =
    legacy.split('      development_note:')[0] +
    '\npermissions: {}\n' +
    legacy.split('permissions: {}\n')[1];
  writeFileSync(path, old);
  assert.equal(install(root, fixed), 3);
  assert.match(readFileSync(path, 'utf8'), /manual_ci_attempt:/);
  assert.match(readFileSync(path, 'utf8'), /manual_development_attempt:/);
  assert.equal(check(root).pin, fixed);
});

test('설치와 호환성 검사에서 리뷰 전용 예외의 보호 범위를 동일하게 확인한다', (t) => {
  const { root } = target(t, 'automatic');
  const file = join(root, '.github/ai-development.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.reviewReadOnly = ['src/internal/contract.ts'];
  writeFileSync(file, JSON.stringify(config));
  install(root, fixed);
  assert.deepEqual(check(root).config.reviewReadOnly, config.reviewReadOnly);
  config.reviewReadOnly = ['src/public.ts'];
  writeFileSync(file, JSON.stringify(config));
  assert.throws(() => check(root), { code: 'review_read_only' });
  assert.throws(() => install(root, previous), { code: 'review_read_only' });
});

test('호환성 검사에 등록한 리뷰 전용 경로를 출력한다', async (t) => {
  const { root } = target(t, 'automatic');
  const config = JSON.parse(readConfig('automatic'));
  config.reviewReadOnly = ['src/internal/[id].ts', 'src/internal/{slug}.ts'];
  writeFileSync(join(root, '.github/ai-development.json'), JSON.stringify(config));
  install(root, fixed);
  const { labels } = await import('../src/github/client.ts');
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(globalThis, 'fetch', async (url) =>
    String(url).includes('/labels?')
      ? Response.json(labels.map((name) => ({ name })))
      : new Response(null, { status: 404 }),
  );
  const env = process.env;
  const argv = process.argv;
  try {
    process.env = { GITHUB_REPOSITORY: config.repository, GH_TOKEN: 'fixture' };
    process.argv = [...argv.slice(0, 2), root];
    await import('../scripts/check.ts');
  } finally {
    process.argv = argv;
    process.env = env;
  }
  for (const file of config.reviewReadOnly) assert.ok(lines.some((line) => line.includes(file)));
});

test('이벤트 우선 예약으로 갱신할 때 CI 이름 변경을 반영하고 미확인 변경은 보존한다', (t) => {
  const { root, dir } = target(t, 'automatic');
  install(root, previous);
  const rec = join(dir, 'ai-reconcile.yml');
  const compat = join(dir, 'ai-compatibility.yml');
  const ci = join(dir, 'ci.yml');
  const read = (file) => readFileSync(file, 'utf8');
  const oldRec = readFileSync('test/fixtures/reconcile-05.yml', 'utf8')
    .replace('CI_WORKFLOW_NAME', "'예제 검사'")
    .replace('ENGINE_SHA', previous)
    .replace("'5 * * * *'", "'17,47 * * * *'");
  const oldCompat = read(compat).replace(
    '  workflow_dispatch:',
    "  schedule:\n    - cron: '23 3 * * 1'\n  workflow_dispatch:",
  );
  writeFileSync(rec, oldRec);
  writeFileSync(compat, oldCompat);
  const warning = t.mock.method(console, 'warn', () => {});
  assert.throws(() => check(root), { code: 'caller' });
  assert.equal(warning.mock.callCount(), 1);
  writeFileSync(ci, read(ci).replace('예제 검사', "It's CI"));
  const custom = oldCompat.replace('issues: read', 'issues: write');
  writeFileSync(compat, custom);
  assert.throws(() => install(root, fixed), { code: 'conflict' });
  assert.equal(read(compat), custom);
  assert.equal(read(rec), oldRec);
  writeFileSync(compat, oldCompat);
  assert.equal(install(root, fixed), 3);
  assert.equal(check(root).pin, fixed);
  assert.equal(install(root, fixed), 0);
  assert.equal(parse(read(rec)).on.schedule, undefined);
  assert.deepEqual(parse(read(rec)).on.workflow_run.workflows, ["It's CI", 'AI 자동 개발']);
  const checkWorkflow = parse(read(compat));
  assert.deepEqual(checkWorkflow.on, { pull_request: null, workflow_dispatch: null });
  assert.equal(checkWorkflow.name, 'AI 개발 설정 검사');
  assert.equal(checkWorkflow.jobs.compatibility.name, '자동 개발 호환성');
  assert.deepEqual(checkWorkflow.permissions, { contents: 'read', issues: 'read' });
  assert.equal(checkWorkflow.jobs.compatibility.steps.at(-1).with.stage, 'check');
});

test('설치 검사는 대조 예약만 경고하고 수동 복구와 사용자 변경을 보존한다', (t) => {
  const { root, dir } = target(t, 'automatic');
  install(root, previous);
  const path = join(dir, 'ai-reconcile.yml');
  const current = readFileSync(path, 'utf8');
  const warnings = t.mock.method(console, 'warn', () => {});
  writeFileSync(join(dir, 'unrelated.yml'), "on:\n  schedule:\n    - cron: '5 * * * *'\n");
  check(root);
  assert.equal(warnings.mock.callCount(), 0);
  writeFileSync(path, current.replace('  workflow_dispatch:\n', ''));
  assert.throws(() => check(root), { code: 'caller' });
  assert.equal(warnings.mock.callCount(), 0);
  const old = readFileSync('test/fixtures/reconcile-05.yml', 'utf8')
    .replace('CI_WORKFLOW_NAME', "'예제 검사'")
    .replace('ENGINE_SHA', previous);
  for (const text of [old, old.replace('issues: write', 'issues: read') + '# custom\n']) {
    writeFileSync(path, text);
    assert.throws(() => check(root), { code: 'caller' });
    assert.match(
      warnings.mock.calls.at(-1).arguments[0],
      /::warning file=.github\/workflows\/ai-reconcile.yml::.*schedule.*scripts\/adopt.ts/,
    );
    if (text !== old) assert.throws(() => install(root, fixed), { code: 'conflict' });
    assert.equal(readFileSync(path, 'utf8'), text);
  }
  assert.equal(warnings.mock.callCount(), 2);
  writeFileSync(path, old);
  install(root, fixed);
  check(root);
  assert.equal(warnings.mock.callCount(), 2);
  assert.ok(Object.hasOwn(parse(readFileSync(path, 'utf8')).on, 'workflow_dispatch'));
});

for (const name of ['automatic', 'manual'])
  test(name + ' · SHA만 바꾸면 v2를 유지하고 선택 설치와 복귀는 두 호출부를 함께 바꾼다', (t) => {
    const { root, dir } = target(t, name);
    install(root, previous);
    const snapshot = () =>
      readdirSync(dir)
        .sort()
        .map((p) => readFileSync(join(dir, p), 'utf8'));
    const initial = snapshot();
    install(root, fixed);
    assert.equal(check(root).mode, 'v2');
    const path = join(dir, 'ai-reconcile.yml'),
      v2 = readFileSync(path, 'utf8');
    assert.equal(install(root, fixed, false, 'mixed'), 2);
    assert.equal(check(root).mode, 'mixed');
    assert.equal(install(root, previous), 3);
    assert.equal(check(root).mode, 'mixed');
    install(root, previous, false, 'v2');
    assert.deepEqual(snapshot(), initial);
    install(root, fixed, false, 'mixed');
    writeFileSync(path, v2);
    assert.throws(() => check(root));
    assert.throws(() => install(root, previous));
  });

test('혼합 호출부의 자동 대조 인계 수신 단계를 검증하고 이전 혼합 양식을 이관한다', async (t) => {
  const { checkForUpdate } = await import('../scripts/installation.ts');
  const authenticate = (text) =>
    text
      .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
      .replace(
        /^(          stage: (?:develop|complete|select|v3-followup))$/gm,
        "$1\n          private-ghcr: 'true'",
      );
  for (const privateGhcr of [false, true]) {
    const { root, dir } = target(t, 'manual');
    const caller = join(dir, 'ai-development.yml');
    const configPath = join(root, '.github/ai-development.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (privateGhcr) config.image = 'ghcr.io/example/checks@sha256:' + 'a'.repeat(64);
    writeFileSync(configPath, JSON.stringify(config));
    install(root, previous);
    const v2 = privateGhcr
      ? authenticate(readFileSync(caller, 'utf8'))
      : readFileSync(caller, 'utf8');
    if (privateGhcr) writeFileSync(caller, v2);
    assert.equal(check(root).mode, 'v2');
    install(root, previous, false, 'mixed');
    const current = readFileSync(caller, 'utf8');
    assert.match(current, /자동 대조 인계 수신/);
    if (privateGhcr) assert.match(current, /private-ghcr: 'true'/);
    const legacy = current.replace(
      /      - name: 자동 대조 인계 수신[\s\S]*?\n  complete:/,
      '  complete:',
    );
    writeFileSync(caller, legacy);
    assert.throws(() => check(root), { code: 'caller' });
    const update = checkForUpdate(root);
    assert.equal(update.migrations.get('.github/workflows/ai-development.yml'), current);
    assert.equal(install(root, previous), 1);
    assert.equal(readFileSync(caller, 'utf8'), current);
    assert.equal(install(root, previous), 0);
    install(root, previous, false, 'v2');
    assert.equal(readFileSync(caller, 'utf8'), v2);
  }
});
