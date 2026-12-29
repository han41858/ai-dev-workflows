import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The engine itself holds self-development merges. The ruleset enforces PRs and current CI.
export function requireManualMerge(rules) {
  assert(Array.isArray(rules), 'main 규칙을 확인할 수 없습니다.');
  assert(
    rules.some((r) => r.type === 'pull_request'),
    'main 변경은 PR을 통해서만 허용하세요.',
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
