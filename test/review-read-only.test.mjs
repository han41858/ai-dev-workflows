import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePolicy, allowed } from '../src/policy.ts';
import { Development } from '../src/development.ts';
import { Snapshot, edit, validate } from '../src/workspace.ts';
import { project, readConfig } from './fixtures.mjs';

const path = 'checks/verify.mjs';
const raw = JSON.parse(readConfig('automatic'));
function policy(reviewReadOnly, protect = ['checks/']) {
  return parsePolicy(JSON.stringify({ ...raw, protect, reviewReadOnly }));
}
test('리뷰 예외는 명시적 보호 범위의 정확한 파일만 허용한다', () => {
  assert.ok(policy([path], [path]));
  assert.ok(policy([]));
  for (const entry of [
    '.github/workflows/ci.yml',
    'checks/.env.local',
    'checks/.ssh/id',
    'checks/client.PEM',
    'checks/.npmrc',
    'checks/../a',
    'checks/',
    'checks/*.ts',
    'checks/a?.ts',
    'checks/id_rsa',
    'checks/secrets.json',
    '/checks/a',
  ]) {
    assert.throws(
      () => policy([entry], ['checks/', '.github/']),
      { code: 'review_read_only' },
      entry,
    );
  }
  for (const entries of [[path, path], ['src/sum.mjs'], path, null])
    assert.throws(() => policy(entries), { code: 'review_read_only' });
});
test('개발 및 리뷰에서 보호 파일의 쓰기는 계속 차단한다', async () => {
  const config = policy([path], ['checks/']);
  config.allow.push('checks/');
  assert.equal(allowed(path, config), false);
  assert.throws(() => edit('', [{ path, before: 'a', after: 'b' }], config), {
    code: 'protected_path',
  });
  assert.throws(() => validate('', new Map([[path, 'b']]), config), { code: 'protected_path' });
  await assert.rejects(
    Development.prototype.publish.call(
      { ctx: { s: {}, config }, work: { git: () => path + '\0' } },
      'tree',
      [],
      'base',
      'msg',
    ),
    { code: 'protected_path' },
  );
});
test('독립 리뷰의 read_file만 현재 후보의 지정 파일을 요청할 때 읽는다', async (t) => {
  const { local } = project(t, 'automatic');
  mkdirSync(join(local.dir, 'checks'));
  writeFileSync(join(local.dir, path), 'candidate-marker');
  writeFileSync(join(local.dir, 'checks/other.mjs'), 'other-marker');
  writeFileSync(join(local.dir, 'checks/data.bin'), 'binary\0marker');
  const routes = ['checks/[id]/page.tsx', 'checks/{slug}.ts'];
  mkdirSync(join(local.dir, 'checks/[id]'));
  for (const file of routes) writeFileSync(join(local.dir, file), 'route-marker');
  writeFileSync(join(local.dir, 'checks/slug.ts'), 'neighbor-marker');
  local.git('add', 'checks');
  local.git('commit', '-qm', 'fixture');
  const head = local.git('rev-parse', 'HEAD');
  const work = new Snapshot(local.dir, '');
  t.after(() => work.dispose());
  work.initialize(head);
  work.fetch(raw.base);
  work.checkout(head);
  writeFileSync(join(work.dir, path), 'workspace-marker');
  const ctx = {
    rt: {},
    s: { base: head, head, developer: 'codex' },
    config: policy([...routes, path, 'checks/data.bin', 'checks/missing']),
    guard: async () => ({}),
    save: async () => {},
    mark: async () => {},
  };
  const ask = (mode) =>
    Development.prototype.ask.call({ ctx, work, model: { run: async (input) => input } }, mode, {});
  const read = (input, file) => input.inspect('read_file', { path: file, line: 1 });
  const dev = await ask('development');
  assert.deepEqual(JSON.parse(dev.context).postSubmissionCI, ctx.config.ci.jobs);
  assert.match(dev.instructions, /게시 전 필수/);
  assert.match(dev.instructions, /후속 검사/);
  assert.equal(read(dev, path), '조회할 수 없습니다.');
  assert.equal(JSON.parse(dev.context).reviewReadOnly, undefined);
  const review = await ask('review');
  for (const file of routes) {
    assert.equal(read(dev, file), '조회할 수 없습니다.');
    assert.match(read(review, file), /route-marker/);
  }
  assert.equal(read(review, 'checks/slug.ts'), '조회할 수 없습니다.');
  assert.doesNotMatch(review.context, /candidate-marker/);
  assert.match(read(review, path), /candidate-marker/);
  assert.ok(JSON.parse(review.context).reviewReadOnly.includes(path));
  for (const file of [
    'checks/other.mjs',
    'checks/../checks/verify.mjs',
    'checks/data.bin',
    'checks/missing',
  ])
    assert.equal(read(review, file), '조회할 수 없습니다.');
  assert.equal(review.inspect('search_text', { query: 'marker', offset: 0 }), '');
  assert.equal(review.inspect('list_files', { query: 'checks/', offset: 0 }), '');
  ctx.config = policy(undefined);
  assert.equal(read(await ask('review'), path), '조회할 수 없습니다.');
});
