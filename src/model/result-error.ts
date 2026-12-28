// Fixed text only. Neither the type nor the message may carry provider output.
const messages = {
  invalid_json: 'JSON 해석 오류 · 모델 응답을 JSON으로 읽을 수 없습니다.',
  invalid_fields:
    '필드·값 오류 · 모델 응답의 필수 필드, 형식 또는 허용 값이 스키마와 일치하지 않습니다.',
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
