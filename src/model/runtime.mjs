import { Halt } from '../halt.mjs';
import { modelUsageFields, normalizeUsage } from './model-usage.mjs';
import { callProvider } from './transport.mjs';

const defaults = {
  inputBytes: 512 * 1024,
  outputTokens: 4096,
  requestTimeout: 120000,
  idleTimeout: 30000,
};
const providerNames = new Map([
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['xai', 'xAI'],
]);

function extract(provider, data) {
  if (provider === 'anthropic') {
    if (
      data.stop_reason !== 'end_turn' ||
      data.content.some((b) => !['text', 'thinking', 'redacted_thinking'].includes(b.type))
    )
      return;
    const texts = data.content.filter((b) => b.type === 'text');
    if (texts.length === 1) return texts[0].text;
  } else {
    if (
      data.status !== 'completed' ||
      data.output.some((b) => !['reasoning', 'message'].includes(b.type))
    )
      return;
    const messages = data.output.filter((b) => b.type === 'message');
    const message = messages[0];
    if (
      messages.length === 1 &&
      message.role === 'assistant' &&
      message.content.length === 1 &&
      message.content[0].type === 'output_text'
    )
      return message.content[0].text;
  }
}

// One task, no tools or GitHub access. The caller supplies a trusted local validator.
export async function runStructured({
  provider,
  key,
  model,
  instructions,
  input,
  schema,
  validate,
  limits: overrides,
  request,
  usageTracker,
  beforeCall = () => {},
  afterCall = () => {},
}) {
  const limits = { ...defaults, ...overrides };
  if (
    !providerNames.has(provider) ||
    ![key, model, instructions, input].every((s) => typeof s === 'string' && s.trim()) ||
    !/^[a-zA-Z0-9_.:/-]{1,150}$/.test(model) ||
    schema?.type !== 'object' ||
    typeof validate !== 'function' ||
    !Object.values(limits).every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)
  )
    throw new Halt('invalid_request', '구조화 요청 설정을 확인하세요.');
  const user = { role: 'user', content: input };
  const format = { type: 'json_schema', schema };
  const body =
    provider === 'anthropic'
      ? {
          model,
          system: instructions,
          messages: [user],
          max_tokens: limits.outputTokens,
          output_config: { format },
        }
      : {
          model,
          input: [{ role: 'system', content: instructions }, user],
          store: false,
          max_output_tokens: limits.outputTokens,
          text: { format: { ...format, name: 'result', strict: true } },
        };
  const data = await callProvider({
    provider,
    agent: provider,
    name: providerNames.get(provider),
    key,
    body,
    mode: 'structured',
    turn: 1,
    stage: '구조화 요청',
    limits,
    request,
    usageTracker,
    beforeCall: (_mode, serialized) =>
      beforeCall({ provider, model, inputBytes: Buffer.byteLength(serialized) }),
    afterCall,
  });
  try {
    const value = JSON.parse(extract(provider, data));
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (await validate(value)) === true
    )
      return { value, usage: modelUsageFields(data.usage) };
  } catch {
    // Parser and validator errors can contain private response data.
  }
  throw new Halt('invalid_result', '구조화 결과의 완료 상태 또는 형식을 확인하세요.');
}

// USD per million tokens. Missing or inconsistent observations are not free calls.
export function estimateCost(provider, usage, rates) {
  if (!providerNames.has(provider) || !usage || !rates) return;
  const { input, read, write, output, reasoning, total, cacheMismatch } = normalizeUsage(
    provider,
    usage,
  );
  if (
    cacheMismatch ||
    input === undefined ||
    read === undefined ||
    output === undefined ||
    read > input
  )
    return;
  if (provider === 'openai' && reasoning > output) return;
  if (provider === 'xai' && (reasoning === undefined || usage.total_tokens === undefined)) return;
  const written = write ?? 0;
  const billedOutput = provider === 'xai' ? output + reasoning : output;
  if (total !== input + billedOutput || read + written > input) return;
  const parts = [
    [input - read - written, rates.input],
    [read, rates.read],
    [billedOutput, rates.output],
  ];
  const details = usage.input_tokens_details?.cache_write_tokens_details;
  if (provider === 'openai' && (written || details !== undefined)) {
    // Documented Responses write buckets exclude billed cache reads.
    const short = details?.ttl_30m_tokens;
    const long = details?.ttl_12h_tokens;
    if (!writeSplit(short, long, write)) return;
    parts.push([short, rates.input * 1.25], [long, rates.input * 2.5]);
  } else if (
    provider === 'anthropic' &&
    rates.writeLong !== undefined &&
    (written || usage.cache_creation !== undefined)
  ) {
    const short = usage.cache_creation?.ephemeral_5m_input_tokens;
    const long = usage.cache_creation?.ephemeral_1h_input_tokens;
    if (!writeSplit(short, long, write)) return;
    parts.push([short, rates.write], [long, rates.writeLong]);
  } else {
    parts.push([written, rates.write]);
  }
  let amount = 0;
  for (const [tokens, rate] of parts) {
    if (!tokens) continue;
    if (!Number.isFinite(rate) || rate < 0) return;
    amount += tokens * rate;
  }
  return amount / 1e6;
}

function writeSplit(short, long, total) {
  return (
    Number.isSafeInteger(short) &&
    short >= 0 &&
    Number.isSafeInteger(long) &&
    long >= 0 &&
    short + long === total
  );
}
