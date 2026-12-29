import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docker } from '../src/workspace.ts';

const image = process.argv[2];
assert(image, '검증 이미지 참조가 필요합니다.');
const dir = mkdtempSync(join(tmpdir(), 'self-validation-'));
const stage = (command) => ({ name: 'self', command, timeoutSeconds: 600 });
try {
  execFileSync('git', ['checkout-index', '--all', '--prefix=' + dir + '/']);
  const changed = join(dir, 'changed.ts');
  const untouched = join(dir, 'untouched.ts');
  for (const path of [changed, untouched]) writeFileSync(path, 'const n=1');
  assert(docker(dir, image, stage('/usr/local/bin/format "$@"'), ['changed.ts'], true).ok);
  assert.equal(readFileSync(changed, 'utf8'), 'const n = 1;\n');
  assert.equal(readFileSync(untouched, 'utf8'), 'const n=1');
  rmSync(changed);
  rmSync(untouched);
  // Run the full positive check once on a candidate produced by the offline pilot.
  const id = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
    encoding: 'utf8',
  }).trim();
  const start = Date.now();
  execFileSync(process.execPath, ['self/pilot.mjs', '.', id], { stdio: 'inherit' });
  for (const name of ['package-lock.json', 'package.json']) {
    const path = join(dir, name);
    const original = readFileSync(path);
    writeFileSync(path, original + '\n');
    assert(!docker(dir, image, stage('/usr/local/bin/check'), []).ok);
    writeFileSync(path, original);
  }
  console.log('변경 파일 포맷·격리 검사·의존성 불일치 차단 통과', Date.now() - start, 'ms');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
