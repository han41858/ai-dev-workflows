import { modelUsageFields } from './model-usage.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { Halt } from '../halt.mjs';
// Provider text can contain request data. Store only fixed diagnostic labels.
function providerReason(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/thinking|redacted_thinking|signature/i.test(message)) return '추론 블록 또는 서명';
  if (
    /credit balance|billing|insufficient.quota|usage.limit/i.test(
      [message, error?.code, error?.type].join(' '),
    )
  )
    return '결제 또는 사용량';
  if (/context.length|max(?:imum)? context|prompt is too long|too many input tokens/i.test(message))
    return '입력 길이 한도';
  if (/tool_use|tool_result|function_call|tool call/i.test(message)) return '도구 호출 형식';
  if (/json.schema|output_config|response_format|structured output/i.test(message))
    return '구조화 응답 형식';
  if (/max_tokens|max_output_tokens/i.test(message)) return '출력 토큰 설정';
  if (/model/i.test(message) && /not found|not supported|access|invalid/i.test(message))
    return '모델 설정 또는 접근 권한';
  switch (error?.type ?? error?.code) {
    case 'authentication_error':
    case 'permission_error':
      return '인증 또는 접근 권한';
    case 'rate_limit_error':
    case 'overloaded_error':
    case 'server_error':
    case 'api_error':
      return 'API 한도 또는 공급자 장애';
    case 'invalid_request_error':
      return '잘못된 요청';
    default:
      return '세부 분류 없음';
  }
}

function providerField(error) {
  if (typeof error?.message !== 'string') return '';
  // Match only recognized request fields and bounded decimal indexes.
  const field = error.message.match(
    /^(messages\.\d{1,3}\.content\.\d{1,3}(?:\.(?:text|thinking|signature|input|tool_use_id|type))?|system|model|max_tokens|output_config)(?=\s*:)/,
  )?.[1];
  return field ? `, 필드 ${field}` : '';
}

function streamError(reason) {
  return Object.assign(new Error(reason), { streamReason: reason });
}

function providerRequestId(response) {
  const id = response?.headers.get('request-id') ?? response?.headers.get('x-request-id');
  return id && /^[a-zA-Z0-9_-]{6,100}$/.test(id) ? id : undefined;
}

// Yields the JSON payload of each server-sent event; `touch` runs whenever bytes arrive.
// An event without its closing blank line is dropped, so a cut stream never looks finished.
// Reads race the abort signal so a silent stream ends even if the body ignores the signal.
async function* serverEvents(body, touch, signal) {
  const reader = body.getReader();
  const aborted = new Promise((_, reject) => {
    const fail = () => reject(new Error('aborted'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => {});
  const decoder = new TextDecoder();
  let partial = '';
  let data = [];
  let endedWithCr = false;
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) return;
      received += value.byteLength;
      if (received > 32 * 1024 * 1024) throw new Error('stream_limit');
      touch();
      const text = decoder.decode(value, { stream: true });
      if (!text) continue;
      // A CR ends its line at once; an LF opening the next text belongs to the same line break.
      const lines = text.slice(endedWithCr && text[0] === '\n' ? 1 : 0).split(/\r\n?|\n/);
      endedWithCr = text.endsWith('\r');
      lines[0] = partial + lines[0];
      partial = lines.pop();
      for (const line of lines) {
        if (line) {
          if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
          continue;
        }
        const payload = data.join('\n');
        data = [];
        if (!payload || payload === '[DONE]') continue;
        yield JSON.parse(payload);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

// The terminal event of a Responses stream carries the same object a non-streaming call returns.
async function readResponsesStream(events, observe = () => {}) {
  for await (const event of events) {
    if (event.response) observe(event.response);
    if (event.type === 'error')
      throw streamError(`공급자 오류 이벤트: ${providerReason(event.error ?? event)}`);
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type))
      return event.response;
  }
  throw streamError('완료 이벤트 없이 스트림 종료');
}

// Rebuilds the Message a non-streaming call returns from its incremental events.
async function readClaudeStream(events, observe = () => {}) {
  let message;
  const partialInputs = new Map();
  const openBlocks = new Set();
  let misordered = false;
  for await (const event of events) {
    if (event.type === 'error')
      throw streamError(`공급자 오류 이벤트: ${providerReason(event.error)}`);
    if (event.type === 'message_start') {
      message = { ...event.message, content: [] };
      observe(message);
    } else if (!message) {
      continue;
    } else if (
      ['content_block_delta', 'content_block_stop'].includes(event.type)
        ? !openBlocks.has(event.index)
        : event.type === 'content_block_start' && Object.hasOwn(message.content, event.index)
    ) {
      // A block starts once and takes data only while it is open.
      misordered = true;
    } else if (event.type === 'content_block_start') {
      message.content[event.index] = { ...event.content_block };
      openBlocks.add(event.index);
      if (event.content_block.type === 'tool_use') partialInputs.set(event.index, '');
    } else if (event.type === 'content_block_delta') {
      const block = message.content[event.index];
      const { delta } = event;
      if (delta.type === 'text_delta') block.text += delta.text;
      else if (delta.type === 'citations_delta')
        block.citations = [...(block.citations ?? []), delta.citation];
      else if (delta.type === 'input_json_delta')
        partialInputs.set(event.index, partialInputs.get(event.index) + delta.partial_json);
      else if (delta.type === 'thinking_delta') block.thinking += delta.thinking;
      else if (delta.type === 'signature_delta')
        block.signature = (block.signature ?? '') + delta.signature;
    } else if (event.type === 'content_block_stop') {
      openBlocks.delete(event.index);
      if (partialInputs.has(event.index)) {
        const json = partialInputs.get(event.index);
        if (json) message.content[event.index].input = JSON.parse(json);
      }
    } else if (event.type === 'message_delta') {
      Object.assign(message, event.delta);
      message.usage = { ...message.usage, ...event.usage };
      observe(message);
    } else if (event.type === 'message_stop') {
      // A strict tool call may stay open when the output limit or a refusal ends the message.
      // Those stop reasons keep their own handling; a usable result needs every block closed.
      if (['end_turn', 'tool_use'].includes(message.stop_reason)) {
        if (misordered) throw streamError('콘텐츠 블록 순서 오류');
        if (openBlocks.size) throw streamError('콘텐츠 블록 종료 없이 스트림 종료');
      }
      return message;
    }
  }
  throw streamError('완료 이벤트 없이 스트림 종료');
}

const endpoints = {
  openai: 'https://api.openai.com/v1/responses',
  anthropic: 'https://api.anthropic.com/v1/messages',
  xai: 'https://api.x.ai/v1/responses',
};

export const serializeRequest = (body) => JSON.stringify({ ...body, stream: true });
export async function callProvider({
  inputBudget: measureInput,
  provider,
  key,
  agent,
  name,
  body,
  mode,
  step,
  turn,
  stage,
  limits,
  beforeCall,
  afterCall,
  request = fetch,
  sleep = wait,
  usageTracker,
}) {
  if (!Object.hasOwn(endpoints, provider))
    throw new Halt('invalid_provider', '지원하지 않는 공급자입니다.');
  const responses = provider !== 'anthropic';
  const endpoint = endpoints[provider];
  const headers = {
    'content-type': 'application/json',
    ...(responses
      ? { authorization: `Bearer ${key}` }
      : { 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  };
  // The provider may already have processed a request with an unknown transport outcome.
  for (let attempt = 0; attempt < 2; attempt++) {
    const serialized = serializeRequest(body);
    const size = Buffer.byteLength(serialized);
    const inputBudget = measureInput?.(size, limits.inputBytes);
    if (size > limits.inputBytes) {
      if (inputBudget) usageTracker?.blocked?.({ agent, mode, turn, inputBudget });
      throw Object.assign(
        new Halt(
          'input_limit',
          `공급자 요청 크기 상한에 도달했습니다. 입력 ${size}바이트가 상한 ${limits.inputBytes}바이트를 ${size - limits.inputBytes}바이트 초과해 전송하지 않았습니다(출력 잘림이 아닙니다). 이슈를 독립적으로 검증 가능한 단위로 나누어 새로 승인하거나 프로젝트 지침 크기를 줄인 뒤 재개하세요. 승인된 이슈의 제목과 본문은 고치지 마세요.`,
        ),
        { limit: limits.inputBytes, size },
      );
    }
    await beforeCall(mode, serialized);
    const idle = new AbortController();
    let timer;
    const touch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(), limits.idleTimeout);
    };
    let response;
    let rejectionReason;
    const observed = {};
    let complete = false;
    const observe = (data) => {
      if (typeof data?.model === 'string' && /^[a-zA-Z0-9_.:-]{1,100}$/.test(data.model))
        observed.model = data.model;
      if (data?.usage) observed.usage = modelUsageFields(data.usage);
    };
    const timeout = AbortSignal.timeout(limits.requestTimeout);
    const started = performance.now();
    try {
      touch();
      const signal = AbortSignal.any([idle.signal, timeout]);
      response = await request(endpoint, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: serialized,
        signal,
      });
      if (response.ok) {
        let data;
        if (!response.headers.get('content-type')?.includes('text/event-stream')) {
          data = await response.json();
        } else {
          const events = serverEvents(response.body, touch, signal);
          data = await (responses
            ? readResponsesStream(events, observe)
            : readClaudeStream(events, observe));
        }
        observe(data);
        complete = true;
        return data;
      }
      const payload = await response.json().catch(() => null);
      observe(payload);
      rejectionReason = providerReason(payload?.error) + providerField(payload?.error);
    } catch (error) {
      const reason = timeout.aborted
        ? '요청 시간 초과'
        : idle.signal.aborted
          ? '응답 대기 시간 초과'
          : (error?.streamReason ??
            (response ? '응답 본문 수신 또는 해석 실패' : 'HTTP 응답 수신 실패'));
      throw Object.assign(
        new Halt(
          timeout.aborted || idle.signal.aborted ? 'provider_timeout' : 'provider_transport',
          `${name} API 응답을 확인할 수 없습니다. (${stage}, ${reason})`,
        ),
        { requestId: providerRequestId(response) },
      );
    } finally {
      clearTimeout(timer);
      const row = {
        ...(inputBudget && { inputBudget }),
        agent,
        mode,
        ...(step && { step }),
        requestedModel: body.model,
        responseModel: observed.model,
        usage: observed.usage,
        complete,
        httpStatus: response?.status,
        turn,
        requireResult:
          mode === 'structured' || body.tool_choice === 'none' || body.tool_choice?.type === 'none',
        attempt: attempt + 1,
        elapsedMs: Math.round(performance.now() - started),
      };
      usageTracker?.record(row);
      await afterCall(row);
    }
    const status = response.status;
    const retryAfter = response.headers.get('retry-after');
    if (rejectionReason?.includes('결제 또는 사용량'))
      throw new Halt('provider_quota', name + ' 결제 또는 사용량을 확인하세요.');
    if (!attempt && (status === 429 || status === 503 || status === 529)) {
      const seconds = retryAfter === null ? 2 : Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 10) {
        await sleep(seconds * 1000);
        continue;
      }
    }
    throw Object.assign(
      new Halt('provider_' + status, `${name} API HTTP ${status}. (${stage}, ${rejectionReason})`),
      {
        requestRejected: [400, 401, 403, 404, 422, 429].includes(status),
        requestId: providerRequestId(response),
      },
    );
  }
}
