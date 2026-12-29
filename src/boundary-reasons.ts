// Fixed public reasons for a boundary check that did not end in a verdict, each with the next
// step for a person. Only these texts are published, never the reviewer's or a tool's words.
const holds = {
  requirement_unclear:
    '리뷰어가 경계 조건의 요구사항 근거를 확인하지 못했습니다. 이슈 본문에 기대 동작을 명시한 뒤 다시 리뷰하세요.',
  declaration_invalid:
    '경계 조건 선언의 대상이나 근거를 확인할 수 없습니다. 후보를 확인한 뒤 다시 리뷰하세요.',
  expectation_conflict:
    '같은 입력에 서로 다른 기대값이 선언됐습니다. 이슈의 요구사항과 대조해 기대값을 확정하세요.',
  violation_unresolved: '이 후보에서 재현된 경계 위반이 해결되지 않았습니다. 후보를 수정하세요.',
  environment_failed:
    '승인된 프로젝트 실행 환경이 시작되지 않았습니다(environment_failed). 검사 이미지의 실행기와 의존성 경로를 확인한 뒤 다시 실행하세요.',
  config_unprotected:
    '모델이 편집할 수 있는 실행기 설정이 있어 프로젝트 실행 환경을 쓰지 않았습니다(config_unprotected). 해당 설정을 보호 경로로 옮긴 뒤 다시 실행하세요.',
  config_missing:
    '정책의 files에 지정한 보호 파일이 후보에 없어 프로젝트 실행 환경을 쓰지 않았습니다(config_missing). 파일을 복구하거나 정책을 고친 뒤 다시 실행하세요.',
  condition_unresolved:
    '앞선 리뷰에서 확인하지 못한 경계 조건이 남아 있습니다. 이슈 본문에 기대 동작을 명시하고, 리뷰어가 검증할 수 있는 조건으로 다시 선언해야 합니다.',
} as const;
export type BoundaryHold = keyof typeof holds;
export const boundaryHolds: Record<BoundaryHold, string> = holds;
// The codes by which an isolated run refuses a target it cannot load or call.
export const refusalCodes = [
  'runtime_unsupported',
  'unsupported_syntax',
  'invalid_syntax',
  'module_not_found',
  'load_failed',
  'entry_missing',
  'entry_threw',
] as const;
export function boundaryReason(detail: unknown) {
  if (typeof detail !== 'string') return;
  if (Object.hasOwn(holds, detail)) return holds[detail as BoundaryHold];
  if ((refusalCodes as readonly string[]).includes(detail))
    return (
      '격리 경계 검사 대상을 이 환경에서 실행할 수 없습니다(' +
      detail +
      '). 지원 범위를 확인해 프로젝트 실행 환경을 설정하거나 해당 조건을 수동으로 검증하세요.'
    );
}
// The code a halted boundary check carries, if it is one of the fixed ones.
export function boundaryDetail(error: unknown) {
  const detail = error && typeof error === 'object' && 'detail' in error ? error.detail : undefined;
  return boundaryReason(detail) ? (detail as string) : undefined;
}
