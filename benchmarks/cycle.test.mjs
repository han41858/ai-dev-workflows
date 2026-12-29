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
