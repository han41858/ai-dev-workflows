import assert from "node:assert/strict";
import test from "node:test";
import { simulateCycle } from "./cycle.mjs";

const sol = "gpt-6.2-sol";
const terra = "gpt-6.1-terra";
const astra = "gpt-6.3-astra";
for (const [profile, expected] of Object.entries({
  fast: [sol, terra],
  balanced: [terra, sol],
  quality: [terra, sol, astra],
  adaptive: [sol, terra],
})) {
  test(`모의 프로필 사이클 ${profile}`, async (t) => {
    const result = await simulateCycle(t, profile);
    assert.equal(result.mode, "mock");
    assert.equal(result.outcome, "merge_ready");
    assert.equal(result.first, true);
    assert(result.validated);
    assert(result.reviewed);
    assert.equal(result.requests, expected.length);
    assert.deepEqual(
      result.calls,
      expected.map((model, i) => ({
        model,
        role: i ? "review" : "development",
      })),
    );
    assert.equal(result.escalation, null);
    assert.equal(result.cost, null);
  });
}

test("리뷰 보완 뒤에도 최초 검사 통과를 유지한다", async (t) => {
  const result = await simulateCycle(t, "fast", (run) => {
    let reviews = 0;
    let dev = 0;
    run.local.respond = (isDev, reply) => {
      if (isDev) {
        if (++dev === 1) return reply;
        return {
          ...reply,
          edits: [
            { path: "src/sum.mjs", before: "a - b;", after: "Number(a) - b;" },
          ],
        };
      }
      if (++reviews > 1) return reply;
      return {
        ...reply,
        status: "changes_requested",
        verdict: "minor",
        findings: [
          {
            level: "blocker",
            path: "src/sum.mjs",
            line: 2,
            defect: "숫자 변환 누락",
            impact: "오류",
            fix: "변환 추가",
            evidence: "타입",
          },
        ],
      };
    };
  });
  assert.equal(result.outcome, "merge_ready");
  assert.equal(result.first, true);
  assert.equal(result.repairs, 1);
});

test("실제 사이클 실행기가 후보를 벤치마크 평가기에 전달한다", async () => {
  const { runCycle } = await import("./cycle-runner.ts");
  const { hash } = await import("../src/policy.ts");
  const path = "src/sum.mjs";
  const before = "export const sum = (a, b) => a - b;\n";
  const after = "export const sum = (a, b) => a + b;\n";
  const edits = [{ path, before, after }];
  const files = { [path]: before };
  const task = {
    baseSha: hash(before),
    input: {
      files,
      title: "합계 수정",
      body: "두 정수를 더합니다.",
      projectRules: "기존 테스트를 유지합니다.",
      editRules: "합계 함수만 수정합니다.",
      allowedPaths: [path],
      protectedPaths: [],
    },
    fixture: { base: files, public: "" },
  };
  const diff = "합계 함수 수정";
  const evaluations = [];
  const result = await runCycle(
    "fixture",
    "fast",
    () => assert.fail("복원된 후보는 모델을 호출하지 않습니다."),
    {
      edits,
      diff,
      review: {
        status: "pass",
        verdict: "approve",
        summary: "통과",
        findings: [],
      },
    },
    (name) => import(`../src/${name}.ts`),
    { edits: 5 },
    undefined,
    {
      problem: () => task,
      evaluate: (candidateTask, candidateEdits) => {
        assert.equal(candidateTask, task);
        evaluations.push(candidateEdits);
        const pass = { code: "pass", pass: 1, tests: 1 };
        return {
          reason: "success",
          diagnosis: "",
          diff,
          run: {
            formatted: { [path]: after },
            acceptance: pass,
            regression: pass,
          },
        };
      },
      hash,
      safeUsage: () => null,
      price: () => null,
      image: "benchmark-test-image",
      requirement: () => undefined,
    },
  );

  assert.deepEqual(evaluations, [edits]);
  assert.equal(result.card.reason, "success");
  assert.equal(result.card.success, true);
  assert.equal(result.calls, 0);
});
