import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { install, check } from './installation.ts';
import { requireThat } from '../src/policy.ts';
const [target, option, ...rest] = process.argv.slice(2);
requireThat(
  target &&
    (!option || ['--updates', '--check', '--mixed', '--v2'].includes(option)) &&
    !rest.length,
  'arguments',
  'node scripts/adopt.ts <저장소 경로> [--updates | --check | --mixed | --v2]',
);
const root = resolve(target);
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
if (option !== '--check') {
  requireThat(
    !git('status', '--porcelain', '--', '../templates', '../scripts', '../src', '../action.yml'),
    'dirty',
    '검토된 엔진 커밋으로 체크아웃하세요.',
  );
  const count = install(
    root,
    git('rev-parse', 'HEAD'),
    option === '--updates',
    option === '--mixed' ? 'mixed' : option === '--v2' ? 'v2' : undefined,
  );
  console.log('갱신 파일 ' + count + '개');
}
const { mode, pin } = check(root);
console.log('자동 개발 호환성 확인 완료 · ' + pin + ' · ' + mode);
