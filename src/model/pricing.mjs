import { undated } from './model-usage.mjs';
import { estimateCost } from './runtime.mjs';

// Standard tier, USD per million tokens, up to 272K input tokens per request.
// https://developers.openai.com/api/docs/pricing (checked 2026-12-28)
const shortContext = 272000;
const openai = {
  'gpt-6.3-astra': { input: 8, read: 0.4, output: 40 },
  'gpt-6.1-terra': { input: 1, read: 0.05, output: 5 },
  'gpt-6.2-sol': { input: 2, read: 0.1, output: 10 },
  'gpt-6-luna': { input: 0.1, read: 0.01, output: 0.5 },
};

// Standard Anthropic API, USD per million tokens. Keep unsupported and retired IDs unknown.
// https://platform.claude.com/docs/en/about-claude/pricing
const anthropic = {
  'claude-fable-5-2': [8, 0.2, 40],
  'claude-opus-5-6': [4, 0.2, 20],
  'claude-opus-5-5': [4, 0.2, 20],
  'claude-opus-4-6': [5, 0.5, 25],
  'claude-sonnet-5-6': [2, 0.1, 10],
  'claude-sonnet-5-5': [2, 0.1, 10],
  'claude-sonnet-4-6': [3, 0.3, 15],
  'claude-haiku-4-5': [1, 0.1, 5],
  'claude-haiku-4-5-20251001': [1, 0.1, 5],
};

// Undefined means cost is unknown. Only completed, attributable responses are priced.
export function estimate({ agent, responseModel, raw, normalized, complete }) {
  const model = undated(responseModel);
  if (!complete || !model || normalized.write === undefined) return;
  if (agent === 'codex' && Object.hasOwn(openai, model) && normalized.input <= shortContext)
    return estimateCost('openai', raw, openai[model]);
  if (agent === 'claude' && Object.hasOwn(anthropic, model)) {
    const [input, read, output] = anthropic[model];
    return estimateCost('anthropic', raw, {
      input,
      read,
      output,
      write: input * 1.25,
      writeLong: input * 2,
    });
  }
}
