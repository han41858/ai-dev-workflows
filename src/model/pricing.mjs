import { undated } from './model-usage.mjs';
import { estimateCost } from './runtime.mjs';

// Standard tier, USD per million tokens, up to 272K input tokens per request.
// https://developers.openai.com/api/docs/pricing (checked 2026-12-28)
const shortContext = 272000;
const rates = {
  'gpt-6.3-astra': { input: 8, read: 0.4, output: 40 },
  'gpt-6.1-terra': { input: 1, read: 0.05, output: 5 },
  'gpt-6.2-sol': { input: 2, read: 0.1, output: 10 },
  'gpt-6-luna': { input: 0.1, read: 0.01, output: 0.5 },
};

// Undefined means the cost is unknown, never zero. Requests with cache writes stay unknown
// because the provider does not state how writes and reads overlap within the input.
export function estimate({ agent, responseModel, raw, normalized, complete }) {
  const model = undated(responseModel);
  if (agent !== 'codex' || !complete || !model || !Object.hasOwn(rates, model)) return;
  if (!(normalized.input <= shortContext) || normalized.write === undefined) return;
  return estimateCost('openai', raw, rates[model]);
}
