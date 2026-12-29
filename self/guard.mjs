import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Effective branch rules do not expose bypass actors. Check those separately before activation.
export function requireManualMerge(rules) {
  assert(Array.isArray(rules), 'main 규칙을 확인할 수 없습니다.');
  assert(
    rules.some(
      (r) =>
        r.type === 'pull_request' &&
        Number.isInteger(r.parameters?.required_approving_review_count) &&
        r.parameters.required_approving_review_count >= 1 &&
        r.parameters.dismiss_stale_reviews_on_push === true,
    ),
    'main에서 최신 변경에 대한 PR 승인이 필요합니다.',
  );
  assert(
    rules.some((r) => r.type === 'update'),
    'main 업데이트를 수동 머지 담당자에게만 허용하세요.',
  );
  assert(
    rules.some(
      (r) =>
        r.type === 'required_status_checks' &&
        r.parameters?.strict_required_status_checks_policy === true &&
        r.parameters.required_status_checks?.some((c) => c.context === '엔진 및 회귀 테스트'),
    ),
    'main에서 최신 기준의 엔진 및 회귀 테스트를 필수로 지정하세요.',
  );
}
if (import.meta.main) requireManualMerge(JSON.parse(readFileSync(0, 'utf8')));
