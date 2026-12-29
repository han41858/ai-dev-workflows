import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireManualMerge } from './guard.mjs';

test('1인 운영에서 PR과 최신 필수 검사만으로 설치 가능하며 둘 중 하나라도 없으면 거부한다', () => {
  const review = {
    type: 'pull_request',
    parameters: { required_approving_review_count: 0 },
  };
  const ci = {
    type: 'required_status_checks',
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: '엔진 및 회귀 테스트' }],
    },
  };
  requireManualMerge([review, ci]);
  for (const missing of [null, [], [review], [ci]])
    assert.throws(() => requireManualMerge(missing));
  for (const [rule, change] of [
    [ci, { strict_required_status_checks_policy: false }],
    [ci, { required_status_checks: [{ context: '다른 검사' }] }],
  ]) {
    const invalid = [review, ci].map((item) =>
      item === rule ? { ...rule, parameters: { ...rule.parameters, ...change } } : item,
    );
    assert.throws(() => requireManualMerge(invalid));
  }
});
