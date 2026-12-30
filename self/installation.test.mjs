import { configuration, authenticated, packageName } from './config.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, install } from '../scripts/installation.ts';

const pin = readFileSync('self/engine.sha', 'utf8').trim();
const read = (p) => readFileSync(p, 'utf8');
const files = ['ai-development', 'ai-reconcile', 'ai-compatibility'].map(
  (n) => '.github/workflows/' + n + '.yml',
);
const config = '.github/ai-development.json';
const repo = 'han41858/ai-dev-workflows';
function verify(root, upgrading = false) {
  const result = check(root, upgrading);
  assert.equal(result.pin, pin);
  assert.deepEqual(JSON.parse(read(join(root, config))), configuration(result.config.image));
  const development = read(join(root, files[0]));
  assert.equal(development.match(/private-ghcr: 'true'/g)?.length, 2);
  assert.equal(result.config.repository, repo);
  assert.equal(result.config.base, 'main');
  assert.deepEqual(result.config.ci, { workflow: 'ci.yml', jobs: ['엔진 및 회귀 테스트'] });
  if (!upgrading) execFileSync(process.execPath, ['scripts/adopt.ts', root, '--check']);
}
test('현재 CI 계약과 전체 SHA를 사용한 임시 설치 및 변조 거부', (t) => {
  assert.match(pin, /^[a-f0-9]{64}$/);
  const dir = mkdtempSync(join(tmpdir(), 'self-ci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.github/workflows'), { recursive: true });
  copyFileSync('.github/workflows/ci.yml', join(dir, '.github/workflows/ci.yml'));
  const policy = configuration(packageName + '@sha256:' + '1'.repeat(64));
  writeFileSync(join(dir, config), JSON.stringify(policy));
  install(dir, pin);
  const path = join(dir, files[0]);
  writeFileSync(path, authenticated(read(path)));
  verify(dir);
  const valid = read(path);
  for (const bad of [
    valid.replace(pin, 'main'),
    valid.replace(pin, 'a'.repeat(64)),
    valid.replace('queue: max', 'queue: invalid'),
    valid.replace('contents: read', 'contents: write'),
  ]) {
    assert.notEqual(valid, bad);
    writeFileSync(path, bad);
    assert.throws(() => check(dir));
  }
  for (const f of files) {
    const path = join(dir, f);
    writeFileSync(path, (f === files[0] ? valid : read(path)).replaceAll(pin, 'a'.repeat(64)));
  }
  assert.throws(() => verify(dir), assert.AssertionError);
});
test('실제 호출부는 구성과 함께 설치되고 승인된 엔진을 유지한다', (t) => {
  const installed = [config, ...files].filter((p) => existsSync(p));
  if (!installed.length) return t.skip('실제 호출부 설치 전');
  verify('.', true);
});
