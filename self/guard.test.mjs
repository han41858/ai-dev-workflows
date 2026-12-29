import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireManualMerge } from './guard.mjs';

test('수동 머지 라벨 유무와 무관하게 설치 시 main 규칙이 부족하면 거부한다', () => {
  const review = {
    type: 'pull_request',
    parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
  };
  const update = { type: 'update' };
  const ci = {
    type: 'required_status_checks',
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: '엔진 및 회귀 테스트' }],
    },
  };
  requireManualMerge([review, update, ci]);
  for (const missing of [null, [], [review, ci], [update, ci], [review, update]])
    assert.throws(() => requireManualMerge(missing));
  for (const [rule, change] of [
    [review, { required_approving_review_count: 0 }],
    [review, { dismiss_stale_reviews_on_push: false }],
    [ci, { strict_required_status_checks_policy: false }],
    [ci, { required_status_checks: [{ context: '다른 검사' }] }],
  ]) {
    const invalid = [review, update, ci].map((item) =>
      item === rule ? { ...rule, parameters: { ...rule.parameters, ...change } } : item,
    );
    assert.throws(() => requireManualMerge(invalid));
  }
});
