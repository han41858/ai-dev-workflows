import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { allowed, parsePolicy } from '../src/policy.ts';
import { edit, explorer } from '../src/workspace.ts';
import { project, readConfig } from './fixtures.mjs';
import { fixture } from './v3-fixture.mjs';

const raw = JSON.parse(readConfig('automatic'));
const { allow, edits, ...settings } = raw;
const { edits: ignoredEditLimit, ...limits } = raw.limits;
const defaultSettings = { ...settings, editPolicy: 'defaultAllow', limits };
const parse = (value = {}) => parsePolicy(JSON.stringify({ ...defaultSettings, ...value }));

test('기본 허용은 명시적으로 선택하며 기존 제한과 충돌하면 오류 처리한다', () => {
  assert.equal(allowed('assets/icons.txt', parsePolicy(JSON.stringify(raw))), false);
  assert.equal(parse().limits.edits, 80);
  assert.equal(parse({ limits: { ...limits, edits: 5 } }).limits.edits, 5);
  assert.throws(() => parse({ editPolicy: undefined }), { code: 'paths' });
  for (const settings of [
    { allow: [] },
    { allow },
    { edits: {} },
    { editPolicy: false },
    { editPolicy: 'defaultallow' },
    { editPolicy: null },
  ])
    assert.throws(() => parse(settings), { code: 'edit_config' });
  assert.throws(() => parse({ limits: { ...limits, edits: 0 } }), { code: 'budget' });
});

test('보호 범위·민감한 파일·비정상 경로는 기본 허용의 대상에서 제외한다', () => {
  const config = parse({ protect: ['ops/', 'package-lock.json'] });
  for (const path of [
    'app/[id]/page.tsx',
    'tests/module.test.rs',
    'assets/이미지 아이콘.svg',
    'package.json',
    'ops-notes/readme.md',
  ])
    assert.equal(allowed(path, config), true, path);
  for (const path of [
    '.github/actions/x.yml',
    'src/AGENTS.md',
    'src/.env.prod',
    'src/.secrets/id_rsa',
    'src/.cache/credentials.json',
    'src/node_modules/pkg.js',
    'src/.venv/tool.py',
    'src/config.pem',
    'ops/deploy.ts',
    'package-lock.json',
    '../outside',
    'src//file',
    'src/.git/config',
    '--config',
    'bad\u202e.txt',
  ])
    assert.equal(allowed(path, config), false, path);
});

test('조회 전용 등록은 역할별로 적용하고 파일 또는 디렉터리 링크를 거부한다', (t) => {
  const policy = parse({
    protect: ['internal/'],
    developmentReadOnly: ['internal/dev.json'],
    reviewReadOnly: ['internal/review.json'],
  });
  const { local } = project(t, 'automatic');
  mkdirSync(join(local.dir, 'internal'));
  writeFileSync(join(local.dir, 'internal/dev.json'), 'development evidence');
  writeFileSync(join(local.dir, 'internal/review.json'), 'review evidence');
  writeFileSync(join(local.dir, 'internal/.env'), 'hidden evidence');
  const inspect = explorer(local.dir, policy, '', undefined, true);
  const review = explorer(local.dir, policy, '', {
    head: 'fixture',
    work: {
      reviewText: (_head, path) =>
        path === 'internal/review.json' ? 'review evidence' : undefined,
    },
  });
  const args = (path) => ({ path, line: 1 });
  assert.match(inspect('read_file', args('internal/dev.json')), /development evidence/);
  assert.doesNotMatch(inspect('read_file', args('internal/review.json')), /review evidence/);
  assert.match(review('read_file', args('internal/review.json')), /review evidence/);
  assert.doesNotMatch(review('read_file', args('internal/dev.json')), /development evidence/);
  assert.doesNotMatch(inspect('read_file', args('internal/.env')), /hidden evidence/);
  assert.throws(
    () =>
      edit(
        local.dir,
        [{ path: 'internal/dev.json', before: 'development evidence', after: 'changed' }],
        policy,
      ),
    { code: 'protected_path' },
  );
  symlinkSync(join(local.dir, 'internal'), join(local.dir, 'linked'));
  assert.throws(
    () => edit(local.dir, [{ path: 'linked/new.txt', before: null, after: 'text' }], policy),
    { code: 'unsafe_file' },
  );
  assert.throws(() => parse({ protect: ['internal/'], developmentReadOnly: ['internal/.env'] }), {
    code: 'development_read_only',
  });
});

test('엔진이 허용 목록 밖의 새 파일을 검증하고 PR 후보에 넣는다', async (t) => {
  const f = fixture(t, 'automatic', 7, JSON.stringify(defaultSettings));
  f.local.respond = (isDev, response) =>
    isDev
      ? {
          ...response,
          edits: [...response.edits, { path: 'assets/icon.svg', before: null, after: '<svg />\n' }],
        }
      : response;
  const r = await f.run();
  assert.equal(r.action, 'queue_merge');
  assert.equal(f.local.git('show', 'ai/issue-7:assets/icon.svg'), '<svg />');
});
