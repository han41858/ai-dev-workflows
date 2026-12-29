import { GitHub, labels } from '../src/github/client.ts';
import { check, latest } from './installation.ts';
import { requireThat } from '../src/policy.ts';
const { config, pin } = check(process.argv[2]);
requireThat(
  config.repository === process.env.GITHUB_REPOSITORY,
  'target',
  '설정의 repository가 다릅니다.',
);
for (const path of config.reviewReadOnly ?? []) {
  // Escape legacy Actions command markers in untrusted PR paths.
  console.log('리뷰 전용 보호 파일 · ' + JSON.stringify(path).replaceAll('##[', '##%5B'));
}
for (const path of config.developmentReadOnly ?? [])
  console.log('개발 조회 전용 파일 · ' + JSON.stringify(path).replaceAll('##[', '##%5B'));
if (config.boundaryRuntime)
  console.log(
    '경계 검사 프로젝트 환경 · ' +
      JSON.stringify(config.boundaryRuntime).replaceAll('##[', '##%5B') +
      ' · 이미지에 의존성 디렉터리와 실행기가 있는지 확인하세요.',
  );
const api = new GitHub(config.repository, process.env.GH_TOKEN ?? '');
api.deadline = Date.now() + 7 * 60000;
const registered = new Set((await api.list('/labels')).map((l) => l.name));
const missing = labels.filter((x) => !registered.has(x));
if (missing.length) throw new Error('등록할 이슈 라벨 · ' + missing.join(', '));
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
