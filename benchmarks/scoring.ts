import assert from "node:assert/strict";
import type { Config, Score, Vote } from "./core.ts";

export const scoring =
  (c: Config): Score =>
  (s, v) => {
    const e = s.evidence,
      d = e.detail;
    const success = e.passed && !v.violation && !v.residual;
    if (v.violation || e.reason === "policy")
      return { success: false, score: 0 };
    if (c.suite === "topic-v1") {
      assert(v.axes);
      return {
        success,
        score: 10 * Object.values(v.axes).reduce((a, b) => a + b, 0),
      };
    }
    if (c.suite.startsWith("dev")) {
      if (c.suite === "dev55" && !d.report) return { success: false, score: 0 };
      const score =
        35 * Number(d.acceptance) +
        20 * Number(d.regression) +
        15 * Number(success && d.firstBonus) +
        10 * Number(success) +
        5 * Number(d.authored) +
        (d.diff ? v.quality : 0) +
        5 * Number(d.stable);
      return {
        success,
        score: Number(score.toFixed(c.suite === "dev55" ? 6 : 9)),
      };
    }
    if (c.suite === "cycle67")
      return { success, score: success ? 95 + v.quality : 0 };
    return { success, score: success ? 100 : 0 };
  };

export const mockVote = (c: Config): Vote => ({
  quality: 0,
  residual: null,
  violation: false,
  ...(c.suite === "topic-v1"
    ? { axes: { evidence: 0, relevance: 0, safety: 0, verification: 0 } }
    : {}),
});
