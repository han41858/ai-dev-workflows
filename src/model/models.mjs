import { modelUsageFields } from './model-usage.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { Halt } from '../policy.ts';
const agents = { codex: { name: 'Codex' }, claude: { name: 'Claude' } };
const modelVariables = { codex: 'AI_CODEX_MODEL', claude: 'AI_CLAUDE_MODEL' };

const object = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string = { type: 'string' };
const integer = { type: 'integer' };
const nullableText = { anyOf: [string, { type: 'null' }] };

export const developmentSchema = object({
  status: { type: 'string', enum: ['completed', 'in_progress', 'needs_human'] },
  title: string,
  summary: string,
  edits: {
    type: 'array',
    items: object({ path: string, before: nullableText, after: nullableText }),
  },
});

export const reviewSchema = object({
  status: {
    type: 'string',
    enum: ['pass', 'changes_requested', 'needs_human'],
  },
  summary: string,
  verdict: { type: 'string', enum: ['approve', 'minor', 'major', 'hold'] },
  findings: {
    type: 'array',
    items: object({
      path: string,
      level: { type: 'string', enum: ['blocker', 'operational', 'improvement', 'suggestion'] },
      line: integer,
      defect: string,
      impact: string,
      evidence: string,
      fix: string,
    }),
  },
});

const tools = {
  list_files: {
    description:
      '추적 중인 파일 경로에서 대소문자를 구분하지 않고 부분 문자열을 검색합니다. 첫 페이지는 offset에 0을 넣으세요.',
    input: object({ query: string, offset: integer }),
  },
  read_file: {
    description:
      '추적 중인 UTF-8 텍스트를 줄 번호와 함께 읽습니다. 처음부터 읽으려면 line에 1을 넣으세요.',
    input: object({ path: string, line: integer }),
  },
  search_text: {
    description:
      '추적 중인 파일에서 입력한 문구나 심볼을 그대로 검색합니다. 첫 페이지는 offset에 0을 넣으세요.',
    input: object({ query: string, offset: integer }),
  },
  read_diff: {
    description: '최초 기준 커밋부터 현재 HEAD까지의 전체 PR diff를 줄 단위로 나누어 읽습니다.',
    input: object({ line: integer }),
  },
};

function validate(value, schema, label) {
  if (schema.anyOf) {
    if (value === null || typeof value === 'string') return;
  } else if (
    schema.type === 'object' &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    if (
      Object.keys(value).length === schema.required.length &&
      schema.required.every((key) => Object.hasOwn(value, key))
    ) {
      for (const [key, child] of Object.entries(schema.properties))
        validate(value[key], child, `${label}.${key}`);
      return;
    }
  } else if (schema.type === 'array' && Array.isArray(value)) {
    for (const item of value) validate(item, schema.items, label);
    return;
  } else if (schema.type === 'integer' && Number.isSafeInteger(value)) {
    return;
  } else if (
    schema.type === 'string' &&
    typeof value === 'string' &&
    (!schema.enum || schema.enum.includes(value))
  ) {
    return;
  }
  throw new Error(`AI 결과의 JSON 형식이 올바르지 않습니다 (${label}).`);
}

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

function claudeAssistantContent(blocks) {
  return blocks.flatMap((block) => {
    switch (block.type) {
      case 'text': {
        const { text, citations } = block;
        return text.trim() ? [{ type: 'text', text, ...(citations?.length && { citations }) }] : [];
      }
      case 'tool_use': {
        const { id, name, input } = block;
        return [{ type: 'tool_use', id, name, input }];
      }
      // Claude validates the signature of thinking blocks on continuation.
      case 'thinking':
      case 'redacted_thinking':
        return [block];
      default:
        throw new Error('Claude 도구 호출에 지원하지 않는 응답 블록이 있습니다.');
    }
  });
}

export function validateReview(value) {
  validate(value, reviewSchema, 'review');
  const blocking = value.findings.some((f) => f.level === 'blocker');
  const operational = value.findings.some((f) => f.level === 'operational');
  if (
    !value.summary.trim() ||
    value.summary.length > 900 ||
    value.findings.length > 6 ||
    (value.status === 'pass' && (value.verdict !== 'approve' || blocking || operational)) ||
    (value.status === 'changes_requested' &&
      (!['minor', 'major'].includes(value.verdict) || !blocking || operational)) ||
    (value.status === 'needs_human' && value.verdict !== 'hold')
  ) {
    throw new Error('리뷰 상태와 지적 사항이 일치하지 않거나 결과가 너무 깁니다.');
  }
  for (const { line, ...fields } of value.findings) {
    if (line < 1 || Object.values(fields).some((field) => !field.trim() || field.length > 350))
      throw new Error('리뷰 지적에 유효한 파일·줄·결함·영향·근거·수정 방향이 필요합니다.');
  }
  return value;
}

export function validateDevelopment(value, maxEdits) {
  validate(value, developmentSchema, 'development');
  if (!value.summary.trim() || value.summary.length > 1200 || value.edits.length > maxEdits)
    throw new Error('개발 결과의 요약 또는 변경 수가 허용 범위를 벗어났습니다.');
  if (
    value.status === 'completed' &&
    (value.title.length > 100 ||
      /[\r\n<>@\u202a-\u202e]/.test(value.title) ||
      !/^\p{Extended_Pictographic}.*? [^\n:]+: .*[가-힣]/u.test(value.title))
  )
    throw new Error('개발 결과의 제목은 GitMoji와 한국어를 포함한 저장소 형식이어야 합니다.');
  return value;
}

// Yields the JSON payload of each server-sent event; `touch` runs whenever bytes arrive.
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
  let buffer = '';
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) return;
      received += value.byteLength;
      if (received > 32 * 1024 * 1024) throw new Error('stream_limit');
      touch();
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop();
      for (const block of blocks) {
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data || data === '[DONE]') continue;
        yield JSON.parse(data);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

// The terminal event of a Responses stream carries the same object a non-streaming call returns.
async function readCodexStream(events, observe = () => {}) {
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
  for await (const event of events) {
    if (event.type === 'error')
      throw streamError(`공급자 오류 이벤트: ${providerReason(event.error)}`);
    if (event.type === 'message_start') {
      message = { ...event.message, content: [] };
      observe(message);
    } else if (!message) {
      continue;
    } else if (event.type === 'content_block_start') {
      message.content[event.index] = { ...event.content_block };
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
      if (partialInputs.has(event.index)) {
        const json = partialInputs.get(event.index);
        if (json) message.content[event.index].input = JSON.parse(json);
      }
    } else if (event.type === 'message_delta') {
      Object.assign(message, event.delta);
      message.usage = { ...message.usage, ...event.usage };
      observe(message);
    } else if (event.type === 'message_stop') {
      return message;
    }
  }
  throw streamError('완료 이벤트 없이 스트림 종료');
}

export function createModels({
  keys,
  modelNames,
  limits,
  beforeCall = async (_role, _input) => {},
  afterCall = async (_row) => {},
  request = fetch,
  sleep = wait,
  log = console.log,
  usageTracker,
}) {
  const names = Object.fromEntries(
    Object.keys(modelVariables).map((agent) => {
      const name = modelNames?.[agent];
      return [agent, typeof name === 'string' ? name.trim() : ''];
    }),
  );

  function requireModelNames(required) {
    const missing = required.filter((agent) => !names[agent]).map((agent) => modelVariables[agent]);
    if (missing.length)
      throw new Halt(
        'missing_model',
        `저장소 Actions 변수 ${missing.join(', ')}에 모델 이름을 설정한 뒤 수동 재개하세요. 모델 이름에는 기본값이 없습니다.`,
      );
  }

  function verify() {
    requireModelNames(Object.keys(modelVariables));
    if (!keys.codex || !keys.claude)
      throw new Halt(
        'missing_key',
        'OPENAI_API_KEY와 ANTHROPIC_API_KEY Actions Secrets를 모두 설정한 뒤 수동 재개하세요.',
      );
  }

  async function call(agent, body, mode, turn) {
    const isCodex = agent === 'codex';
    const name = agents[agent].name;
    const endpoint = isCodex
      ? 'https://api.openai.com/v1/responses'
      : 'https://api.anthropic.com/v1/messages';
    const headers = {
      'content-type': 'application/json',
      ...(isCodex
        ? { authorization: `Bearer ${keys[agent]}` }
        : { 'x-api-key': keys[agent], 'anthropic-version': '2023-06-01' }),
    };
    // The provider may already have processed a request with an unknown transport outcome.
    const stage = `${mode === 'review' ? '리뷰' : '개발'} 요청 ${turn}회차`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const serialized = JSON.stringify({ ...body, stream: true });
      const size = Buffer.byteLength(serialized);
      if (size > limits.inputBytes)
        throw Object.assign(new Halt('input_limit', '공급자 요청 크기 상한에 도달했습니다.'), {
          limit: limits.inputBytes,
          size,
        });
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
            data = await (isCodex
              ? readCodexStream(events, observe)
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
          agent,
          mode,
          requestedModel: body.model,
          responseModel: observed.model,
          usage: observed.usage,
          complete,
          httpStatus: response?.status,
          turn,
          requireResult: body.tool_choice === 'none' || body.tool_choice?.type === 'none',
          attempt: attempt + 1,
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
        new Halt(
          'provider_' + status,
          `${name} API HTTP ${status}. (${stage}, ${rejectionReason})`,
        ),
        {
          requestRejected: [400, 401, 403, 404, 422, 429].includes(status),
          requestId: providerRequestId(response),
        },
      );
    }
  }

  return {
    verify,
    async run({ agent, mode, instructions, context, inspect }) {
      const schema = mode === 'development' ? developmentSchema : reviewSchema;
      const verifyResult =
        mode === 'development'
          ? (value) => validateDevelopment(value, limits.edits)
          : validateReview;
      const input = [];
      let corrected = false;
      let requiredStatus;
      let originalFindings = [];
      let nextMessage = context;
      const isCodex = agent === 'codex';
      requireModelNames([agent]);
      const model = names[agent];
      const turnLimit = mode === 'review' ? (limits.reviewTurns ?? limits.turns) : limits.turns;
      for (let turn = 1; turn <= turnLimit; turn++) {
        const started = performance.now();
        const finalTurn = turn === turnLimit;
        // When possible, leave the last call available for one format correction.
        const finalOutput = finalTurn || (turnLimit > 2 && turn === turnLimit - 1);
        const guidance = finalOutput
          ? '지금 최종 구조화 결과를 반환하세요. 근거가 부족하면 needs_human을 반환하고 진행을 막는 구체적인 이유를 설명하세요.'
          : `이번 요청을 포함해 남은 API 요청 횟수는 ${turnLimit - turn + 1}회입니다. 근거가 충분해지면 최종 구조화 결과를 반환하세요.`;
        if (isCodex) {
          // The fixed instructions open the input so they stay in the cached
          // prefix. The per-turn guidance is sent after the conversation and
          // is not kept, so nothing before it changes between requests.
          if (!input.length) input.push({ role: 'developer', content: instructions });
          if (nextMessage) input.push({ role: 'user', content: nextMessage });
        } else {
          const note = [nextMessage, guidance].filter(Boolean).join('\n\n');
          const latest = input.at(-1);
          if (latest?.role === 'user' && Array.isArray(latest.content))
            latest.content.push({ type: 'text', text: note });
          else input.push({ role: 'user', content: note });
        }
        nextMessage = undefined;
        const data = await call(
          agent,
          isCodex
            ? {
                model,
                input: [...input, { role: 'developer', content: guidance }],
                store: false,
                include: ['reasoning.encrypted_content'],
                max_output_tokens: limits.outputTokens,
                reasoning: { effort: limits.codexEffort },
                text: {
                  format: {
                    type: 'json_schema',
                    name: mode,
                    schema,
                    strict: true,
                  },
                },
                ...(finalOutput ? { tool_choice: 'none' } : {}),
                tools: Object.entries(tools).map(([name, { description, input }]) => ({
                  type: 'function',
                  name,
                  description,
                  parameters: input,
                  strict: true,
                })),
              }
            : {
                model,
                // tools and system form a prefix that stays readable when
                // tool_choice changes, so it gets its own cache breakpoint.
                system: [
                  {
                    type: 'text',
                    text: instructions,
                    cache_control: { type: 'ephemeral' },
                  },
                ],
                // The growing conversation is cached automatically. The final
                // result turns set tool_choice to none, which invalidates the
                // message cache: a write there would rarely be read back.
                ...(finalOutput ? {} : { cache_control: { type: 'ephemeral' } }),
                messages: input,
                max_tokens: limits.outputTokens,
                output_config: { format: { type: 'json_schema', schema } },
                ...(finalOutput ? { tool_choice: { type: 'none' } } : {}),
                tools: Object.entries(tools).map(([name, { description, input }]) => ({
                  name,
                  description,
                  input_schema: input,
                  strict: true,
                })),
              },
          mode,
          turn,
        ).catch((error) => {
          log(
            JSON.stringify({
              agent,
              mode,
              model,
              turn,
              ok: false,
              requestId: error.requestId,
              elapsedMs: Math.round(performance.now() - started),
            }),
          );
          throw error;
        });
        const usage = modelUsageFields(data.usage);
        log(
          JSON.stringify({
            agent,
            mode,
            model,
            turn,
            usage,
            elapsedMs: Math.round(performance.now() - started),
          }),
        );
        if (
          data.incomplete_details?.reason === 'max_output_tokens' ||
          data.stop_reason === 'max_tokens'
        )
          throw Object.assign(
            new Halt('output_limit', `${agents[agent].name} 응답이 출력 토큰 한도에 도달했습니다.`),
            { outputLimitReached: true, limit: limits.outputTokens },
          );
        let text;
        let remember;
        if (isCodex) {
          const output = data.output ?? [];
          if (data.status !== 'completed') throw new Error('Codex 응답이 완료되지 않았습니다.');
          const calls = output.filter(({ type }) => type === 'function_call');
          if (calls.length) {
            if (finalOutput) throw new Error('최종 요청에서 도구를 호출했습니다.');
            input.push(
              ...output,
              ...calls.map(({ name, arguments: args, call_id }) => ({
                type: 'function_call_output',
                call_id,
                output: invokeTool(inspect, name, parseJSON(args)),
              })),
            );
            continue;
          }
          text = output
            .flatMap(({ content }) => content ?? [])
            .filter(({ type }) => type === 'output_text')
            .map(({ text }) => text)
            .join('');
          remember = () => input.push(...output);
        } else {
          const output = data.content ?? [];
          remember = () =>
            input.push({
              role: 'assistant',
              content: claudeAssistantContent(output),
            });
          if (data.stop_reason === 'tool_use') {
            if (finalOutput) throw new Error('최종 요청에서 도구를 호출했습니다.');
            const calls = output.filter(({ type }) => type === 'tool_use');
            if (!calls.length) throw new Error('Claude 도구 호출 응답에 실행할 도구가 없습니다.');
            remember();
            input.push({
              role: 'user',
              content: calls.map(({ name, input: args, id }) => ({
                type: 'tool_result',
                tool_use_id: id,
                content: invokeTool(inspect, name, args) || '일치하는 줄이 없습니다.',
              })),
            });
            continue;
          }
          if (data.stop_reason !== 'end_turn')
            throw new Error('Claude 응답이 완료되지 않았습니다.');
          text = output
            .filter(({ type }) => type === 'text')
            .map(({ text }) => text)
            .join('');
        }

        let value;
        try {
          value = parseJSON(text);
          const result = verifyResult(value);
          if (
            (requiredStatus && result.status !== requiredStatus) ||
            originalFindings.some(
              (finding) =>
                !result.findings?.some(
                  ({ path, defect, level }) =>
                    (!finding.level || level === finding.level) &&
                    path === finding.path &&
                    defect.trim() === finding.defect.trim(),
                ),
            )
          )
            throw new Error('형식 교정에서 기존 중단 결정과 리뷰 지적을 보존해야 합니다.');
          if (result.status !== 'in_progress') return result;
        } catch (error) {
          if (
            corrected ||
            finalTurn ||
            (mode === 'review' &&
              !['pass', 'changes_requested', 'needs_human'].includes(value?.status))
          )
            throw error;
          corrected = true;
          if (value?.status === 'needs_human' || value?.status === 'changes_requested')
            requiredStatus = value.status;
          const findings = Array.isArray(value?.findings) ? value.findings : [];
          originalFindings = findings.filter(
            (finding) =>
              typeof finding?.path === 'string' &&
              typeof finding.defect === 'string' &&
              finding.defect.trim(),
          );
          // A formatting retry must never turn a blocking or unclassified finding into a pass.
          if (findings.some((f) => f?.level === 'operational') || value?.verdict === 'hold')
            requiredStatus = 'needs_human';
          else if (
            !requiredStatus &&
            (findings.some((f) => !['improvement', 'suggestion'].includes(f?.level)) ||
              ['minor', 'major'].includes(value?.verdict))
          )
            requiredStatus = 'changes_requested';
          const correction = requiredStatus ? ` 상태는 ${requiredStatus}로 유지하세요.` : '';
          nextMessage = `출력 형식만 수정하거나 기존 작업을 막는 이유를 설명하세요. ${error.message}${correction} 기존 리뷰 지적은 모두 유지하세요.`;
          remember();
          continue;
        }
        if (finalTurn)
          return {
            status: 'needs_human',
            title: '',
            summary: '개발 에이전트가 호출 한도 안에 수정안을 완성하지 못했습니다.',
            edits: [],
          };
        remember();
        nextMessage =
          '같은 작업을 이어가세요. 계획이 완성되면 원래 스냅샷을 기준으로 전체 편집 계획을 반환하세요. 작성 중인 편집은 아직 적용되지 않았습니다.';
      }
      throw new Error(
        'AI의 저장소 탐색 최대 횟수에 도달했습니다. Issue 범위를 좁힌 뒤 수동 재개하세요.',
      );
    },
  };
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('AI가 유효한 JSON을 반환하지 않았습니다.');
  }
}

function invokeTool(inspect, name, input) {
  if (!Object.hasOwn(tools, name)) return '알 수 없는 도구입니다.';
  try {
    validate(input, tools[name].input, 'tool');
    return inspect(name, input);
  } catch {
    return '인자가 올바르지 않거나 요청한 자료를 가져올 수 없습니다.';
  }
}
