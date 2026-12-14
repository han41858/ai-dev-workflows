import { check, latest } from './installation.ts';
import { requireThat } from '../src/policy.ts';
const { config, pin } = check(process.argv[2]);
requireThat(
  config.repository === process.env.GITHUB_REPOSITORY,
  'target',
  '설정의 repository가 다릅니다.',
);
console.log('자동 개발 설정 확인 완료 · ' + pin);
try {
  const sha = await latest();
  if (sha && sha !== pin)
    console.log(
      '::warning::최신 안정 릴리스와 버전이 다릅니다. 변경 기록과 고정 SHA를 확인하세요. ' + sha,
    );
  if (!sha) console.log('안정 릴리스가 없습니다.');
} catch {
  console.log('::warning::최신 안정 릴리스 조회 실패. 고정 SHA만 검사했습니다.');
}
