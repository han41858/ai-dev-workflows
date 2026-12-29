// Prepare a reviewable installation outside the checkout. Never execute the candidate's installer.
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  rmSync,
  rmdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { configuration, authenticated } from './config.mjs';
const pin = readFileSync('self/engine.sha', 'utf8').trim();
assert.match(pin, /^[a-f0-9]{64}$/);
const image = process.argv[2];
const config = configuration(image);
const out = mkdtempSync(join(tmpdir(), 'self-stage-'));
const engine = join(out, 'engine');
const target = join(out, 'target');
const workflows = join(target, '.github', 'workflows');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
try {
  mkdirSync(workflows, { recursive: true });
  copyFileSync('.github/workflows/ci.yml', join(workflows, 'ci.yml'));
  writeFileSync(
    join(target, '.github', 'ai-development.json'),
    JSON.stringify(config, null, 2) + '\n',
  );
  run('git', ['worktree', 'add', '--detach', engine, pin]);
  try {
    assert.equal(
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: engine, encoding: 'utf8' }).trim(),
      pin,
    );
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], engine);
    run(
      process.execPath,
      [
        'node_modules/prettier/bin/prettier.cjs',
        '--config',
        '.prettierrc.json',
        '--write',
        join(target, '.github', 'ai-development.json'),
      ],
      engine,
    );
    run(process.execPath, ['scripts/adopt.ts', target], engine);
    const file = join(workflows, 'ai-development.yml');
    writeFileSync(file, authenticated(readFileSync(file, 'utf8')));
    run(process.execPath, ['scripts/adopt.ts', target, '--check'], engine);
    // Old versions accept the same policy but may auto-merge when the hold label is absent.
    run(process.execPath, ['self/pilot.mjs', engine]);
  } finally {
    run('git', ['worktree', 'remove', engine]);
  }
  console.log('설치 검토용 경로', target);
} catch (error) {
  rmSync(target, { recursive: true, force: true });
  // Do not recursively delete a worktree if Git failed to unregister it.
  try {
    rmdirSync(out);
  } catch {
    console.warn('임시 작업 트리 정리 확인 필요', out);
  }
  throw error;
}
