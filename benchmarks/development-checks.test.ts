import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parsePolicy } from "../src/policy.ts";
import { checkCandidate } from "./development-checks.ts";

test("공개 검사 통과와 숨은 회귀 실패를 구분한다", (t) => {
  const base = mkdtempSync(join(tmpdir(), "benchmark-source-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "src"));
  const file = "src/case.ts";
  writeFileSync(join(base, file), "export const value = 0;\n");
  const policy = parsePolicy(
    readFileSync(
      new URL("../examples/automatic/ai-development.json", import.meta.url),
      "utf8",
    ),
  );
  const stage = (name: string) => ({
    name,
    command: "true",
    timeoutSeconds: 1,
  });
  const result = checkCandidate(
    base,
    [{ path: file, before: "value = 0", after: "value = 1" }],
    policy,
    { acceptance: stage("acceptance"), regression: stage("regression") },
    (candidate, _image, step) => {
      if (step.name === "acceptance" || step.name === "regression") {
        assert.notEqual(candidate, base);
        assert.match(readFileSync(join(candidate, file), "utf8"), /value = 1/);
      }
      return { ok: step.name !== "regression", diagnosis: "", ms: 0, bytes: 0 };
    },
  );
  assert.deepEqual(result, {
    acceptance: true,
    regression: false,
    passed: false,
    reason: "regression",
  });
  assert.match(readFileSync(join(base, file), "utf8"), /value = 0/);
});
