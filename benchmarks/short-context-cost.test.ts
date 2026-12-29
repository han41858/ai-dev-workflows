import assert from "node:assert/strict";
import test from "node:test";
import { estimateShortContextCost } from "./short-context-cost.ts";

const input = {
  input_tokens: 100,
  output_tokens: 20,
  total_tokens: 120,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 100 },
};
const rate = {
  kind: "responses",
  inputUSDPerMillion: 2,
  rateDate: "2026-01-01",
} as const;

test("확인한 사용량만 단기 비용으로 추정한다", () => {
  assert.deepEqual(estimateShortContextCost(input, true, rate), {
    source: "estimate",
    usd: 0.00045,
    rateDate: rate.rateDate,
  });
  assert.equal(estimateShortContextCost(input, false, rate), null);
  assert.equal(
    estimateShortContextCost({ ...input, total_tokens: 119 }, true, rate),
    null,
  );
});

test("공급자 보고 비용과 용도를 확인하지 못한 캐시를 구분한다", () => {
  assert.deepEqual(
    estimateShortContextCost({ cost_in_usd_ticks: 9 }, false, {
      kind: "provider",
    }),
    { source: "provider", usd: 9e-10 },
  );
  const messages = { ...rate, kind: "messages" } as const;
  assert.equal(estimateShortContextCost(input, true, messages), null);
  assert.equal(
    estimateShortContextCost(
      {
        ...input,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      true,
      messages,
    )?.usd,
    0.0004,
  );
});
