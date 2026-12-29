// Fixed text only. Neither the type nor the message may carry provider output.
const messages = {
  invalid_json: 'JSON 해석 오류 · 모델 응답을 JSON으로 읽을 수 없습니다.',
  invalid_fields:
    '필드·값 오류 · 모델 응답의 필수 필드, 형식 또는 허용 값이 스키마와 일치하지 않습니다.',
  missing_field: '필수 필드 누락 · 응답에 필요한 항목이 없습니다.',
  unexpected_field: '추가 필드 · 응답에 허용하지 않은 항목이 있습니다.',
  field_type: '자료형 오류 · 필드의 자료형을 확인하세요.',
  field_enum: '허용 값 오류 · 정해진 선택 범위를 벗어났습니다.',
  invalid_title: '개발 제목 오류 · GitMoji, 한국어, 금지 문자와 100자 제한을 확인하세요.',
  empty_summary: '빈 요약 · 공백 외 문자가 필요합니다.',
  summary_limit: '요약 길이 초과 · 단계별 길이 제한을 확인하세요.',
  edit_limit: '편집 수 초과 · 중간 제출을 포함한 편집 수를 확인하세요.',
  review_mismatch: '리뷰 판정 오류 · 상태, 판정과 차단 지적이 일치하지 않습니다.',
  finding_limit: '리뷰 지적 길이 초과 · 각 문자열 필드는 350자 이내여야 합니다.',
  invalid_finding: '리뷰 지적 오류 · 줄 번호 또는 지적 필드의 내용을 확인하세요.',
  empty_edits: '빈 편집 · 완료로 제출했지만 적용할 편집이 없습니다.',
  no_effective_change: '실제 변경 없음 · 제출한 모든 편집의 전후 내용이 같습니다.',
  status_changed: '상태 보존 오류 · 형식 교정에서 기존 중단 결정이나 리뷰 지적이 바뀌었습니다.',
  invalid_response: '응답 구성 오류 · 응답이 완료되지 않았거나 허용하지 않는 블록·도구 호출입니다.',
};

export type ResultError = keyof typeof messages;

export function resultError(value: unknown): ResultError | undefined {
  return typeof value === 'string' && Object.hasOwn(messages, value)
    ? (value as ResultError)
    : undefined;
}
export const resultErrorMessage = (type: ResultError | undefined) => type && messages[type];

// Development rejects a malformed response atomically. No individual edit is
// salvaged, and previously validated in_progress edits belong to another turn.
type EditRule = ResultError | 'output_limit';
export function editDiagnosis(rule: EditRule, submitted: number | null, carried: number) {
  const noop = rule === 'no_effective_change';
  return {
    rule,
    submitted,
    carried,
    excluded: noop ? 0 : submitted,
    ineffective: submitted === null ? null : noop ? submitted + carried : 0,
  };
}
export type EditDiagnostics = ReturnType<typeof editDiagnosis>[];

// Reconstruct the bounded projection at output boundaries, never forward error objects.
export function editDiagnostics(value: unknown): EditDiagnostics | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 2) return;
  const rows: EditDiagnostics = [];
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
  for (const item of value) {
    const rule = item?.rule === 'output_limit' ? 'output_limit' : resultError(item?.rule);
    if (!rule || !count(item.carried) || !(item.submitted === null || count(item.submitted)))
      return;
    rows.push(editDiagnosis(rule, item.submitted, item.carried));
  }
  return rows;
}

export function editMessage(value: EditDiagnostics | undefined) {
  return editDiagnostics(value)
    ?.map(
      ({ rule, submitted, carried, excluded, ineffective }, i) =>
        (i ? '교정 후' : '편집 진단') +
        ' ' +
        rule +
        ' · ' +
        (submitted === null
          ? '제출 수 미확인'
          : '제출 ' +
            submitted +
            '개 · 제외 ' +
            excluded +
            '개 · 효과 없음 ' +
            ineffective +
            '개') +
        (carried ? ' · 이전 중간 제출 ' + carried + '개' : ''),
    )
    .join(' / ');
}
