import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePolicy, allowed } from '../src/policy.ts';
import { Development } from '../src/development.ts';
import { Snapshot, edit, explorer, validate } from '../src/workspace.ts';
import { regularFiles } from '../src/tree.ts';
import { createModels } from '../src/model/models.mjs';
import { createModelUsageTracker } from '../src/model/model-usage.mjs';
import { project, readConfig } from './fixtures.mjs';

const denied = '조회할 수 없습니다.';
const raw = JSON.parse(readConfig('automatic'));
const registered = ['package.json', 'tsconfig.json', 'docs/development.md'];
function policy(developmentReadOnly, extra = {}) {
  return parsePolicy(JSON.stringify({ ...raw, ...extra, developmentReadOnly }));
}

test('개발 조회 목록은 편집할 수 없는 정확한 파일만 등록한다', () => {
  assert.equal(parsePolicy(JSON.stringify(raw)).developmentReadOnly, undefined);
  assert.ok(policy([]));
  assert.ok(policy(registered));
  // A protected file and a file that the edit rules exclude both stay outside the editable set.
  assert.ok(policy(['src/internal/contract.ts']));
  assert.ok(policy(['src/vite.config.json'], { edits: { extensions: ['.mjs'] } }));
  for (const entry of [
    'src/sum.mjs',
    'test/sum.test.mjs',
    '.github/workflows/ci.yml',
    '.env',
    'config/.env.local',
    '.npmrc',
    '.ssh/config',
    'AGENTS.md',
    'certs/client.PEM',
    'config/id_rsa',
    'config/secrets.json',
    'config/credentials.yaml',
    'node_modules/pkg/package.json',
    'docs/../package.json',
    './package.json',
    '/package.json',
    'docs/',
    'docs/*.md',
    'tsconfig.?.json',
  ])
    assert.throws(() => policy([entry]), { code: 'development_read_only' }, entry);
  const many = Array.from({ length: 33 }, (_, i) => 'docs/' + i + '.md');
  assert.ok(policy(many.slice(0, 32)));
  for (const entries of [many, ['package.json', 'package.json'], 'package.json', null, [1]])
    assert.throws(() => policy(entries), { code: 'development_read_only' });
});

test('등록한 읽기 전용 파일의 수정·삭제·이름 변경·덮어쓰기를 차단한다', async (t) => {
  const { local } = project(t, 'automatic');
  writeFileSync(join(local.dir, 'package.json'), '{"name":"fixture"}\n');
  const config = policy(registered);
  // Even a later policy that allows the path must not make a registered file writable.
  config.allow.push('package.json', 'tsconfig.json');
  assert.equal(allowed('package.json', config), false);
  const source = 'export const sum = (a, b) => a + b;\n';
  for (const edits of [
    [{ path: 'package.json', before: '"fixture"', after: '"changed"' }],
    [{ path: 'package.json', before: '{"name":"fixture"}\n', after: null }],
    // A rename is a deletion of the source and a creation at the target.
    [
      { path: 'package.json', before: '{"name":"fixture"}\n', after: null },
      { path: 'src/package.mjs', before: null, after: '{}' },
    ],
    [
      { path: 'src/sum.mjs', before: source, after: null },
      { path: 'tsconfig.json', before: null, after: source },
    ],
    [{ path: 'tsconfig.json', before: null, after: '{}' }],
  ])
    assert.throws(() => edit(local.dir, edits, config), { code: 'protected_path' });
  for (const value of ['{}', null])
    assert.throws(() => validate(local.dir, new Map([['package.json', value]]), config), {
      code: 'protected_path',
    });
  await assert.rejects(
    Development.prototype.publish.call(
      { ctx: { s: {}, config }, work: { git: () => 'package.json\0' } },
      'tree',
      [],
      'base',
      'msg',
    ),
    { code: 'protected_path' },
  );
  // The unregistered neighbour keeps its own rule.
  assert.ok(edit(local.dir, [{ path: 'src/new.mjs', before: null, after: 'x' }], config));
});

function workspace(t, files) {
  const { local } = project(t, 'automatic');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(local.dir, path, '..'), { recursive: true });
    writeFileSync(join(local.dir, path), text);
  }
  local.git('add', '.');
  local.git('commit', '-qm', 'fixture');
  const head = local.git('rev-parse', 'HEAD');
  const work = new Snapshot(local.dir, '');
  t.after(() => work.dispose());
  work.initialize(head);
  work.fetch(raw.base);
  work.checkout(head);
  return { work, head };
}
function asker(work, head, config) {
  const ctx = {
    rt: {},
    s: { base: head, head, developer: 'codex' },
    config,
    guard: async () => ({}),
    save: async () => {},
    mark: async () => {},
  };
  return (phase) =>
    Development.prototype.ask.call(
      { ctx, work, model: { run: async (input) => input } },
      phase,
      {},
    );
}
const read = (input, path, line = 1, count) => input.inspect('read_file', { path, line, count });

test('개발 단계만 등록한 파일을 읽고 리뷰 전용 범위는 서로 상속하지 않는다', async (t) => {
  const { work, head } = workspace(t, {
    'package.json': '{"scripts":{"test":"node --test"},"marker":"package-marker"}\n',
    'tsconfig.json': '{"compilerOptions":{"strict":true}}\n',
    'docs/development.md': 'guide-marker\n',
    'docs/other.md': 'other-marker\n',
    'config/data.bin': 'binary\0marker',
    // Browsable without registration. The same text rule applies to it.
    'src/data.bin': 'binary\0marker',
    'src/internal/contract.ts': 'review-marker\n',
    '.env': 'TOKEN=env-marker\n',
  });
  const config = policy([...registered, 'config/data.bin', 'docs/missing.md'], {
    reviewReadOnly: ['src/internal/contract.ts'],
  });
  const ask = asker(work, head, config);
  for (const phase of ['development', 'revision', 'ci_repair']) {
    const dev = await ask(phase);
    assert.match(read(dev, 'package.json'), /package-marker/, phase);
    assert.match(read(dev, 'tsconfig.json'), /strict/, phase);
    assert.equal(read(dev, 'docs/development.md'), '1 guide-marker\n2 ', phase);
    for (const path of [
      'docs/other.md',
      'docs/missing.md',
      'config/data.bin',
      'src/data.bin',
      '.env',
      'docs/../package.json',
      './package.json',
      '/' + join(work.dir, 'package.json'),
      // The review exception is not inherited by the development model.
      'src/internal/contract.ts',
    ])
      assert.equal(read(dev, path), denied, phase + ' ' + path);
    // Listing and searching use the same registered set, never the rest of the tree.
    assert.deepEqual(dev.inspect('list_files', { query: 'docs/', offset: 0 }).split('\n'), [
      'docs/development.md',
    ]);
    assert.equal(dev.inspect('list_files', { query: '.env', offset: 0 }), '');
    assert.equal(
      dev.inspect('search_text', { query: 'marker', offset: 0 }),
      'docs/development.md:1 guide-marker\n' +
        'package.json:1 {"scripts":{"test":"node --test"},"marker":"package-marker"}',
    );
    const context = JSON.parse(dev.context);
    assert.deepEqual(context.developmentReadOnly, config.developmentReadOnly);
    assert.equal(context.reviewReadOnly, undefined);
    // Only the paths are announced. The contents arrive through a lookup.
    assert.doesNotMatch(dev.context + dev.instructions, /package-marker|guide-marker|strict/);
    assert.match(dev.instructions, /developmentReadOnly/);
  }
  const review = await ask('review');
  for (const path of registered) assert.equal(read(review, path), denied);
  assert.match(read(review, 'src/internal/contract.ts'), /review-marker/);
  assert.equal(review.inspect('search_text', { query: 'marker', offset: 0 }), '');
  assert.equal(JSON.parse(review.context).developmentReadOnly, undefined);
  assert.doesNotMatch(review.instructions, /developmentReadOnly/);
});

test('목록이 없는 기존 설정은 조회 범위와 프롬프트가 그대로다', async (t) => {
  const { work, head } = workspace(t, { 'package.json': '{"marker":"package-marker"}\n' });
  const before = await asker(work, head, parsePolicy(JSON.stringify(raw)))('development');
  const empty = await asker(work, head, policy([]))('development');
  assert.equal(read(before, 'package.json'), denied);
  assert.equal(read(empty, 'package.json'), denied);
  assert.equal(empty.instructions, before.instructions);
  assert.equal(empty.context, JSON.stringify({ ...JSON.parse(before.context) }));
  assert.doesNotMatch(before.instructions + before.context, /developmentReadOnly/);
  // A reviewer keeps every file it could browse, even when the path is registered for development.
  const patterns = { edits: { patterns: { 'src/': ['*.ts'] } } };
  const listed = (config) =>
    explorer(work.dir, config, '')('list_files', { query: 'sum.mjs', offset: 0 });
  assert.equal(
    listed(policy(['src/sum.mjs'], patterns)),
    listed(parsePolicy(JSON.stringify({ ...raw, ...patterns }))),
  );
  assert.match(listed(policy(['src/sum.mjs'], patterns)), /src\/sum\.mjs/);
});

test('작업 사본의 심볼릭 링크는 등록한 경로여도 조회 전에 중단한다', (t) => {
  const { work } = workspace(t, {
    'package.json': '{"marker":"package-marker"}\n',
    'docs/development.md': 'guide-marker\n',
  });
  const config = policy(registered);
  writeFileSync(join(work.root, 'outside.txt'), 'outside-marker');
  rmSync(join(work.dir, 'package.json'));
  symlinkSync(join(work.root, 'outside.txt'), join(work.dir, 'package.json'));
  assert.throws(() => explorer(work.dir, config, '', undefined, true), { code: 'unsafe_file' });
  rmSync(join(work.dir, 'package.json'));
  rmSync(join(work.dir, 'docs'), { recursive: true });
  symlinkSync(work.root, join(work.dir, 'docs'));
  assert.throws(() => explorer(work.dir, config, '', undefined, true), { code: 'unsafe_file' });
});

test('대용량 등록 파일도 기존 조회 구간과 입력 예산 안에서만 전달한다', async (t) => {
  const rows = Array.from({ length: 5000 }, (_, i) => '"dependency-' + i + '": "' + i + '.0.0",');
  const { work, head } = workspace(t, {
    'package.json': '{"marker":"package-marker"}\n',
    'tsconfig.json': '{}\n',
    'docs/development.md': rows.join('\n') + '\n' + 'x'.repeat(30000) + '\n',
  });
  const config = policy(registered);
  const base = await asker(work, head, parsePolicy(JSON.stringify(raw)))('development');
  const dev = await asker(work, head, config)('development');
  const whole = read(dev, 'docs/development.md');
  assert.equal(whole.split('\n').length, 150);
  assert.ok(whole.length <= 24000);
  assert.equal(read(dev, 'docs/development.md', 5000, 1), '5000 "dependency-4999": "4999.0.0",');
  assert.equal(read(dev, 'docs/development.md', 5001, 1).length, 24000);
  assert.throws(() => read(dev, 'docs/development.md', 1, 151), RangeError);
  const hits = dev.inspect('search_text', { query: 'dependency-', offset: 0 }).split('\n');
  assert.equal(hits.length, 80);

  // The registration adds only the path list and one sentence to the first request.
  const size = (input) => Buffer.byteLength(input.instructions + input.context);
  const added = size(dev) - size(base);
  assert.ok(added > 0 && added < 600, 'added ' + added);

  const logs = [],
    bodies = [];
  const replies = [
    [['read_file', { path: 'docs/development.md', line: 1, count: null }]],
    [
      ['read_file', { path: 'package.json', line: 1, count: 20 }],
      ['read_file', { path: 'docs/other.md', line: 1, count: 20 }],
    ],
    { status: 'needs_human', title: '', summary: '확인 필요', reasonDetailCode: 'none', edits: [] },
  ];
  const models = createModels({
    keys: { codex: 'fake' },
    modelNames: { codex: 'fixture' },
    limits: config.limits,
    log: () => {},
    usageTracker: createModelUsageTracker({ log: (s) => logs.push(JSON.parse(s)) }),
    request: async (_, { body }) => {
      bodies.push(body);
      const value = replies.shift();
      return Response.json({
        status: 'completed',
        output: Array.isArray(value)
          ? value.map(([name, args], i) => ({
              type: 'function_call',
              call_id: String(i),
              name,
              arguments: JSON.stringify(args),
            }))
          : [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
      });
    },
  });
  const result = await models.run({ ...dev, agent: 'codex', model: undefined });
  assert.equal(result.status, 'needs_human');
  // Two lookup turns and the answer: within the configured turns, each under the byte limit.
  assert.equal(bodies.length, 3);
  assert.ok(bodies.length <= config.limits.turns);
  for (const body of bodies) assert.ok(Buffer.byteLength(body) <= config.limits.inputBytes);
  const budget = logs.at(-1).inputBudget;
  assert.equal(budget.tools.read_file.calls, 3);
  assert.equal(budget.size, Buffer.byteLength(bodies[2]));
  // 150 short rows, one small file and one refusal. Nothing else of the large file is sent.
  assert.ok(budget.tools.read_file.bytes < 6000, String(budget.tools.read_file.bytes));
  assert.ok(budget.size - Buffer.byteLength(bodies[0]) < 9000);
  assert.match(bodies[2], /조회할 수 없습니다/);
  assert.doesNotMatch(JSON.stringify(logs), /package-marker|dependency-|development\.md/);
});

test('디렉터리 링크는 내려가기 전에 거부하고 링크 대상을 열거하지 않는다', (t) => {
  const { work } = workspace(t, { 'docs/development.md': 'guide-marker\n' });
  mkdirSync(join(work.root, 'sibling/deep'), { recursive: true });
  writeFileSync(join(work.root, 'sibling/deep/secret.test.mjs'), 'outside-marker');
  symlinkSync(join(work.root, 'sibling'), join(work.dir, 'linked'));
  // A loop back to the parent made a recursive listing fail with ELOOP on some hosts.
  symlinkSync(work.root, join(work.dir, 'loop'));
  assert.throws(() => explorer(work.dir, policy(registered), '', undefined, true), {
    code: 'unsafe_file',
  });
  assert.throws(() => regularFiles(work.dir, true), { code: 'unsafe_file' });
  // The cumulative suite skips links instead of failing. It must not list what they point to.
  const outside = (paths) => paths.filter((p) => /linked|loop|secret/.test(p));
  assert.deepEqual(outside(regularFiles(work.dir, false)), []);
  // A link below a real directory is found at its own level.
  mkdirSync(join(work.dir, 'src/nested'), { recursive: true });
  symlinkSync(join(work.root, 'sibling'), join(work.dir, 'src/nested/linked'));
  writeFileSync(join(work.dir, 'src/nested/a.mjs'), '');
  assert.deepEqual(outside(regularFiles(work.dir, false)), []);
  assert(regularFiles(work.dir, false).includes('src/nested/a.mjs'));
});
