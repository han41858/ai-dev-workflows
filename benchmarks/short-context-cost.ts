type Usage = Record<string, number | Record<string, number>>;

type Rate = {
  kind: "responses" | "messages" | "provider";
  inputUSDPerMillion?: number;
  rateDate?: string;
};

export function estimateShortContextCost(
  usage: Usage | undefined,
  complete: boolean,
  rate: Rate,
) {
  const ticks = usage?.cost_in_usd_ticks;
  if (rate.kind === "provider") {
    return typeof ticks === "number"
      ? { source: "provider", usd: ticks / 1e10 }
      : null;
  }
  const price = rate.inputUSDPerMillion;
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  if (
    !complete ||
    !price ||
    !rate.rateDate ||
    typeof input !== "number" ||
    typeof output !== "number" ||
    input > 100000
  )
    return null;
  let units = input + output * 5;
  if (rate.kind === "responses") {
    const details = usage?.input_tokens_details;
    if (
      typeof details !== "object" ||
      details.cached_tokens !== 0 ||
      details.cache_write_tokens === undefined ||
      details.cache_write_tokens > input ||
      usage?.total_tokens !== input + output
    )
      return null;
    units += details.cache_write_tokens * 0.25;
  } else if (
    usage?.cache_creation_input_tokens !== 0 ||
    usage?.cache_read_input_tokens !== 0
  ) {
    return null;
  }
  return {
    source: "estimate",
    usd: Number(((units * price) / 1e6).toFixed(10)),
    rateDate: rate.rateDate,
  };
}
