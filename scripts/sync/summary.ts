import type { Detail } from './check-detail.ts';
import { appendFileSync } from 'node:fs';
import type { failure, Outcome } from './diagnostics.ts';

const actions: Record<string, string> = {
  'source-ci-pending': '원본 CI 완료 후 다시 실행',
  'source-ci': '원본 HEAD와 필수 작업 성공 확인 후 재실행',
  'source-changed': '최신 원본에서 미리보기부터 재실행',
  'source-not-merged': '원본 PR 머지 확인 후 재실행',
  waiting: '제품 CI·개발·대조 및 머지 가능 여부 계산 완료 후 다음 대조',
  absent: '전파 PR 생성 후 머지 전용 실행',
  'no-ci': '필수 검사와 보호 규칙 등록 후 재검증',
  'ci-jobs': '필수 작업 이름과 해당 시도의 성공 확인 후 재검증',
  'ci-run': '제품 PR HEAD와 CI 성공 확인 후 재검증',
  'base-advanced': '새 기본 브랜치에서 변경안 재검토',
  'review-requested': '수정 요청 해소 후 재검증',
  'review-limit': '전체 리뷰 이력 수동 확인',
  'document-pin-conflict': '문서의 기준 버전 정리 후 재검증',
  stopped: '공통 장애 또는 누적 오류와 직전 반영 결과 확인 후 재실행',
  'merge-result': '실제 머지와 기본 브랜치를 대조한 뒤 재실행',
  'merge-policy': '브랜치 보호 조건 충족 후 재검증',
};
const outcomes: Record<Outcome, [string, string]> = {
  applied: ['이미 반영됨', '결과 트리와 기본 브랜치를 대조한 뒤 재실행'],
  'not-applied': ['미반영 확인', '원인 해소 후 재실행'],
  unconfirmed: ['결과 미확정', '대상의 PR·브랜치에서 실제 반영 여부를 확인한 뒤 재실행'],
};
function action(code: string, reason?: string, operation?: string) {
  if (reason === 'rate-limit' || reason === 'secondary-rate-limit' || code === 'github-429')
    return 'API 제한 해제 후 재실행';
  if (code === 'github-403' && operation === 'branch-rules' && reason === 'plan-required')
    return '요금제의 규칙 지원 여부 확인';
  if (code === 'github-404' && operation === 'list-workflow-runs')
    return '워크플로 경로와 Actions 읽기 권한 확인';
  if (code === 'github-405' && operation === 'merge-pull')
    return '저장소의 squash 허용 여부와 머지 보호 조건 확인';
  if (/^github-40[134]$|auth|token|actor|no-targets/.test(code))
    return '대상과 토큰 권한 확인 후 재실행';
  if (code === 'branch-exists')
    return '같은 이름 브랜치의 커밋과 닫힌 PR 확인 후 직접 정리하고 재실행';
  if (/^github-3/.test(code)) return '저장소 이름 변경·이전 여부 확인 후 재실행';
  if (/^(?:network|invalid-response)$/.test(code)) return 'GitHub 장애 여부 확인 후 재실행';
  if (/^github-5|timeout/.test(code)) return 'API 복구와 직전 쓰기 결과 확인 후 재실행';
  if (/^(pat-pr-changed|stale-proposal|unowned-pr|untrusted-history|tree-mismatch)$/.test(code))
    return 'PR 작성자·변경 이력과 최신 기준 확인 후 재검증';
  return actions[code] ?? '설정과 검증 조건을 바로잡은 뒤 재실행';
}
type Info = ReturnType<typeof failure>;
export function diagnosis(
  stage: string,
  index: number | undefined,
  info: Info,
  blocked = false,
  d: Detail = {},
) {
  const { code, reason, operation, outcome } = info;
  const status =
    code === 'stopped'
      ? '⚪ 미검사'
      : ['waiting', 'absent', 'source-ci-pending'].includes(code)
        ? '🟡 대기'
        : blocked
          ? '🟠 보류'
          : '🔴 오류';
  return (
    '| ' +
    [
      stage,
      d.label ?? index ?? '전체',
      status,
      [
        code,
        operation,
        reason,
        outcome && outcomes[outcome][0],
        d.check,
        d.id ? '실행 ' + d.id : undefined,
        d.cause,
      ]
        .filter(Boolean)
        .join(' · '),
      d.next ??
        (outcome && outcomes[outcome][1]) ??
        (code === 'stopped' && stage === 'snapshot'
          ? '도입 여부 미확인 · 공통 장애 해결 후 재대조'
          : action(code, reason, operation)),
    ].join(' | ') +
    ' |'
  );
}
let started = false;
export function record(
  stage: string,
  index: number | undefined,
  info: Info,
  blocked = false,
  d: Detail = {},
) {
  if (info.code === 'source-ci-pending')
    console.log(
      '::notice::원본 CI가 진행 중이어서 이번 동기화를 건너뜁니다. 자동 재시도는 없습니다. CI 성공 후 필요하면 수동으로 다시 실행하세요.',
    );
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  const mode =
    ['auto', 'merge', 'pr', 'preview'].find((x) => x === (process.env.MODE || 'preview')) ??
    '미확인';
  const title =
    '\n## 동기화 진단 · ' +
    mode +
    '\n\n| 단계 | 대상 | 상태 | 사유 | 다음 조치 |\n|---|---|---|---|---|\n';
  appendFileSync(path, (started ? '' : title) + diagnosis(stage, index, info, blocked, d) + '\n');
  started = true;
}
