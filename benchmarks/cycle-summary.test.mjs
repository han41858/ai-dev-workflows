import assert from "node:assert/strict";
import test from "node:test";
import { summarizeCycles } from "./cycle-summary.mjs";

test("평가 전 중단과 검사 실패, 성공 후 보완을 분리한다", () => {
  const result = summarizeCycles([
    {
      profile: "fast",
      outcome: "merge_ready",
      first: true,
      ms: 5,
      reviewed: true,
    },
    { profile: "fast", outcome: "blocked", first: null, ms: 1 },
    {
      profile: "adaptive",
      outcome: "merge_ready",
      first: false,
      escalation: "repeated_failure",
      ms: 4,
    },
  ]);
  assert.deepEqual(result.firstSuccess, {
    numerator: 1,
    denominator: 2,
    value: 0.5,
  });
  assert.equal(result.firstUnevaluated, 1);
  assert.equal(result.finalFailureOrHold, 1);
  assert.deepEqual(result.recovered, {
    numerator: 1,
    denominator: 1,
    value: 1,
  });
  assert.equal(result.mockTimeMs, 10);
  assert.equal(result.paidCostPerSuccess, null);
  assert.equal(result.reviewDetection, null);
});

test("실행기가 없는 기준은 전부 미측정이다", () => {
  const result = summarizeCycles([]);
  assert.equal(result.finalSuccess.value, null);
  assert.equal(result.mockTimeMs, null);
});
