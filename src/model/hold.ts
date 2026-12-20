import { Halt } from '../halt.mjs';

const messages = {
  unclear_requirements: '요구사항이 불명확합니다.',
  missing_context: '작업에 필요한 정보가 부족합니다.',
  edit_scope: '모델이 허용된 편집 범위 밖의 변경이 필요하다고 판단했습니다.',
  conflicting_requirements: '요구사항 간 충돌을 해결해야 합니다.',
  insufficient_evidence: '검증 근거가 부족합니다.',
  human_decision: '사람 확인을 요청했습니다.',
};

export type ReasonDetailCode = keyof typeof messages;
export const detailCodes = Object.keys(messages);

export function reasonDetail(value: unknown): ReasonDetailCode {
  return typeof value === 'string' && Object.hasOwn(messages, value)
    ? (value as ReasonDetailCode)
    : 'human_decision';
}

type HoldCode = 'developer_blocked' | 'review_blocked';
export function holdMessage(code: HoldCode, value: unknown) {
  const detail = reasonDetail(value);
  const role = code === 'developer_blocked' ? '개발자가' : '리뷰어가';
  return detail === 'human_decision' ? role + ' ' + messages[detail] : messages[detail];
}

export class ModelHold extends Halt {
  readonly reasonDetailCode: ReasonDetailCode;

  constructor(code: HoldCode, value: unknown) {
    const detail = reasonDetail(value);
    super(code, holdMessage(code, detail));
    this.reasonDetailCode = detail;
  }
}
