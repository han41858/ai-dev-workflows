import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { summarizeCycles } from "./cycle-summary.mjs";

const profiles = ["fast", "balanced", "quality", "adaptive"];

async function report(directory) {
  const root = resolve(directory);
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const runner = join(root, "benchmarks/cycle.mjs");
  if (!existsSync(runner)) return { sha, status: "unsupported", profiles: [] };

  const cwd = process.cwd();
  const { simulateCycle } = await import(pathToFileURL(runner));
  const rows = [];
  process.chdir(root);
  try {
    for (const profile of profiles) {
      const cleanup = [];
      try {
        const result = await simulateCycle(
          { name: "benchmark suite", after: (fn) => cleanup.push(fn) },
          profile,
        );
        rows.push(result);
      } finally {
        for (const close of cleanup) close();
      }
    }
  } finally {
    process.chdir(cwd);
  }
  return { sha, status: "measured", profiles: rows };
}

const [baseline, candidate] = process.argv.slice(2);
assert(baseline && candidate, "base and candidate checkouts required");
const before = await report(baseline);
const after = await report(candidate);
const comparable = before.status === "measured" && after.status === "measured";
const rows = after.profiles.map((next) => {
  const prev = before.profiles.find((row) => row.profile === next.profile);
  return {
    profile: next.profile,
    before: prev?.outcome ?? null,
    after: next.outcome,
    firstBefore: prev?.first ?? null,
    firstAfter: next.first,
    requestsDelta: prev ? next.requests - prev.requests : null,
    timeMsDelta: prev ? next.ms - prev.ms : null,
    independentReview: next.reviewed,
    escalation: next.escalation,
    paidCost: null,
  };
});
const result = JSON.stringify(
  {
    mode: "mock",
    comparable,
    before,
    after,
    rows,
    metrics: {
      baseline: summarizeCycles(before.profiles),
      candidate: summarizeCycles(after.profiles),
    },
  },
  null,
  2,
);
console.log(result);
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary)
  appendFileSync(
    summary,
    "\n## 기준·후보 엔진 모의 비교\n\n```json\n" + result + "\n```\n",
  );
