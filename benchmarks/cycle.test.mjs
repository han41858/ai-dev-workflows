import assert from "node:assert/strict";
import test from "node:test";
import { profiles, simulateCycle } from "./cycle.mjs";

for (const profile of profiles) {
  test(`모의 프로필 사이클 ${profile}`, async (t) => {
    const result = await simulateCycle(t, profile);
    assert.equal(result.mode, "mock");
    assert(result.first);
    assert(result.validated);
    assert(result.reviewed);
    assert(result.requests >= 2);
    assert.equal(result.escalation, null);
    assert.equal(result.cost, null);
  });
}
