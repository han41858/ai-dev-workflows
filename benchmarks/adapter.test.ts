import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mock, type MockAdapter } from "./adapter.ts";
import type { Config } from "./core.ts";
import { metrics } from "./metrics.ts";

test("합성 계획을 실행하고 익명 채점 확정 후 공개한다", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "benchmark-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config: Config = {
    id: "synthetic",
    round: 1,
    previous: null,
    suite: "topic-v1",
    participants: ["synthetic-model"],
    tasks: ["D01"],
    repeats: 1,
    engine: "a".repeat(64),
    features: { boundary: "off", progressRepairs: 0, ci: "note" },
    limits: {
      requests: 2,
      inputBytes: 1024,
      outputTokens: 512,
      timeoutMs: 2000,
      nanoUSD: 50,
    },
    scoring: "topic-v1-v1",
    blind: true,
  };
  let calls = 0;
  const adapter: MockAdapter = {
    material: () => "b".repeat(64),
    simulate: async () => {
      calls++;
      return {
        evidence: {
          reason: "success",
          executed: true,
          approved: null,
          passed: true,
          first: true,
          repairs: 0,
          detail: {},
        },
        calls: [],
        ms: 0,
      };
    },
    score: () => () => ({ success: true, score: 100 }),
    vote: () => ({
      quality: 0,
      residual: null,
      violation: false,
      axes: { evidence: 4, relevance: 2, safety: 2, verification: 2 },
    }),
  };
  const run = mock(config, adapter, dir, Buffer.alloc(32, 1));
  await run.run();
  await run.run();
  assert.equal(calls, 1);
  assert.throws(run.reveal);
  assert(!JSON.stringify(run.cards()).includes("synthetic-model"));
  run.lock(run.mockVotes());
  assert.equal(
    metrics(run.reveal()).participants["synthetic-model"].averageScore,
    100,
  );
});
