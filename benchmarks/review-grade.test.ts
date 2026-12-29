import assert from "node:assert/strict";
import test from "node:test";
import { grade, type ReviewRubric } from "./review-grade.ts";

const rubric: ReviewRubric = {
  labels: "A",
  key: {
    clean: { expected: "approve", defects: [] },
    faulty: {
      expected: "request_changes",
      defects: [{ id: "D1", critical: true }],
    },
  },
};

test("정상 오차단과 중요 결함 누락을 구분한다", () => {
  const ballot = { cards: { A: { summary: true, findings: [] } } };
  const [clean] = grade(
    "clean",
    [{ label: "A", value: { status: "changes_requested", findings: [] } }],
    ballot,
    rubric,
  );
  assert.equal(clean.falseBlock, true);
  assert.deepEqual(clean.required, []);
  const [miss] = grade(
    "faulty",
    [{ label: "A", value: { status: "pass", findings: [] } }],
    ballot,
    rubric,
  );
  assert.equal(miss.criticalApproval, true);
  assert.deepEqual(miss.required, ["D1"]);
  assert.deepEqual(miss.found, []);
});

test("검증된 지적과 근거·수정 점수를 보존한다", () => {
  const [result] = grade(
    "faulty",
    [{ label: "A", value: { status: "changes_requested", findings: [{}] } }],
    {
      cards: {
        A: {
          summary: true,
          findings: [{ defect: "D1", evidence: true, fix: true }],
        },
      },
    },
    rubric,
  );
  assert.deepEqual(result.found, ["D1"]);
  assert.equal(result.correct, true);
  assert.equal(result.evidence, 1);
  assert.equal(result.fix, 1);
});
