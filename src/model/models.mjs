import { isDeepStrictEqual } from 'node:util';
import { compactLookups, inputMeter, inputReserve } from './input-budget.mjs';
import { editDiagnosis } from './result-error.ts';
import { detailCodes, reasonDetail } from './hold.ts';
import { callProvider, serializeRequest } from './transport.mjs';
import { modelUsageFields } from './model-usage.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { Halt } from '../policy.ts';
const agents = { codex: { name: 'Codex' }, claude: { name: 'Claude' } };
const keyVariables = { codex: 'OPENAI_API_KEY', claude: 'ANTHROPIC_API_KEY' };
const modelVariables = { codex: 'AI_CODEX_MODEL', claude: 'AI_CLAUDE_MODEL' };
class FormatError extends Error {
  // One of the fixed types in result-error.ts.
  constructor(message, type = 'invalid_fields') {
    super(message);
    this.type = type;
  }
}

const object = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string = { type: 'string' };
const integer = { type: 'integer' };
const nullableText = { anyOf: [string, { type: 'null' }] };

const detailSchema = { type: 'string', enum: ['none', ...detailCodes] };
export const maxDevelopmentSummary = 1200;
export const developmentSchema = object({
  status: { type: 'string', enum: ['completed', 'in_progress', 'needs_human'] },
  title: string,
  summary: string,
  reasonDetailCode: detailSchema,
  edits: {
    type: 'array',
    items: object({ path: string, before: nullableText, after: nullableText }),
  },
});

const metadataSchema = object({ title: string, summary: string });
const gitmoji = new Map([
  [':sparkles:', '✨'],
  [':bug:', '🐛'],
  [':memo:', '📝'],
  [':recycle:', '♻️'],
  [':white_check_mark:', '✅'],
]);
function normalizeTitle(title) {
  if (typeof title !== 'string') return '';
  if (/^\p{Extended_Pictographic}.*? [^\n:]+: .*[가-힣]/u.test(title)) return title;
  return title
    .replace(/^:[a-z_]+:(?= )/, (token) => gitmoji.get(token) ?? token)
    .replace(/^(\p{Extended_Pictographic}\uFE0F? [^:：\r\n]+?)[ ]*[:：][ ]*(?=\S)/u, '$1: ');
}

export const maxReviewFindings = 6;
export const reviewSchema = object({
  status: {
    type: 'string',
    enum: ['pass', 'changes_requested', 'needs_human'],
  },
  summary: string,
  reasonDetailCode: detailSchema,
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

const boundarySchema = object({
  ...reviewSchema.properties,
  boundaries: {
    type: 'array',
    items: object({
      kind: { type: 'string', enum: ['probe', 'covered', 'unclear'] },
      path: string,
      line: integer,
      requirement: string,
      entry: string,
      args: string,
      expected: string,
      check: string,
    }),
  },
});
const count = { anyOf: [integer, { type: 'null' }] };
const rangeHint =
  ' line은 시작 줄(음수는 끝 기준), count는 필요한 줄 수(1~150, null은 150)입니다. 최대 24,000자이므로 필요한 구간만 요청하세요.';
const baseTools = {
  list_files: {
    description:
      '추적 중인 파일 경로에서 대소문자를 구분하지 않고 부분 문자열을 검색합니다. 첫 페이지는 offset에 0을 넣으세요.',
    input: object({ query: string, offset: integer }),
  },
  read_file: {
    description:
      '추적 중인 UTF-8 텍스트를 줄 번호와 함께 읽습니다. 처음부터 읽으려면 line에 1을 넣으세요.' +
      rangeHint,
    input: object({ path: string, line: integer, count }),
  },
  search_text: {
    description:
      '추적 중인 파일에서 입력한 문구나 심볼을 그대로 검색합니다. 첫 페이지는 offset에 0을 넣으세요.',
    input: object({ query: string, offset: integer }),
  },
  read_diff: {
    description:
      '최초 기준 커밋부터 현재 HEAD까지의 전체 PR diff를 줄 단위로 나누어 읽습니다.' + rangeHint,
    input: object({ line: integer, count }),
  },
};

const revisionTools = {
  ...baseTools,
  read_revision_diff: {
    description: '직전 리뷰 후보부터 현재 HEAD까지의 수정분만 줄 단위로 읽습니다.' + rangeHint,
    input: baseTools.read_diff.input,
  },
};

function validate(value, schema, label) {
  if (schema.anyOf) {
    if (value === null) return;
    return validate(value, schema.anyOf[0], label);
  } else if (
    schema.type === 'object' &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key))
        throw new FormatError(
          `JSON 형식 오류 · 필수 필드 ${label}.${key}를 포함하세요.`,
          'missing_field',
        );
    }
    if (Object.keys(value).length !== schema.required.length)
      throw new FormatError(
        `JSON 형식 오류 · ${label}에 정의된 필드만 제출하세요.`,
        'unexpected_field',
      );
    for (const [key, child] of Object.entries(schema.properties))
      validate(value[key], child, `${label}.${key}`);
    return;
  } else if (schema.type === 'array' && Array.isArray(value)) {
    for (const item of value) validate(item, schema.items, label);
    return;
  } else if (schema.type === 'integer' && Number.isSafeInteger(value)) {
    return;
  } else if (schema.type === 'string' && typeof value === 'string') {
    if (schema.enum && !schema.enum.includes(value))
      throw new FormatError(
        `JSON 형식 오류 · ${label}은 허용된 값 중 하나여야 합니다.`,
        'field_enum',
      );
    return;
  }
  throw new FormatError(
    `JSON 형식 오류 · ${label}의 자료형은 ${schema.type}이어야 합니다.`,
    'field_type',
  );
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
        throw new FormatError(
          'Claude 도구 호출에 지원하지 않는 응답 블록이 있습니다.',
          'invalid_response',
        );
    }
  });
}

// Transport only guarantees a finished response. Check the blocks before reading them, so a
// damaged response is not mistaken for an empty answer that a correction could fix.
const isText = (value) => typeof value === 'string';
// The next request links a tool result by these, so a blank one is as unusable as none.
const isNamed = (value) => isText(value) && value.trim() !== '';
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const blockFields = {
  text: { text: isText },
  output_text: { text: isText },
  tool_use: { id: isNamed, name: isNamed, input: isObject },
  function_call: { call_id: isNamed, name: isNamed, arguments: isText },
};
function responseBlocks(value) {
  const valid = (block) =>
    isObject(block) &&
    isNamed(block.type) &&
    (!Object.hasOwn(blockFields, block.type) ||
      Object.entries(blockFields[block.type]).every(([field, check]) => check(block[field])));
  if (!Array.isArray(value) || !value.every(valid))
    throw new FormatError('응답 블록의 구조가 올바르지 않습니다.', 'invalid_response');
  for (const { type, content } of value) if (type === 'message') responseBlocks(content);
  return value;
}

// Older responses may omit this display-only field. Never retry to classify a hold.
function validateResult(value, schema, label) {
  if (value && typeof value === 'object' && !Array.isArray(value))
    value.reasonDetailCode =
      value.status === 'needs_human' ? reasonDetail(value.reasonDetailCode) : 'none';
  validate(value, schema, label);
}

export function validateReview(value, boundaryReview = false) {
  if (boundaryReview) {
    try {
      validate(value?.boundaries, boundarySchema.properties.boundaries, 'boundaries');
    } catch {
      throw new Halt('boundary_unverified', '경계 검사 선언을 확인하세요.');
    }
    if (value.boundaries.length > 3)
      throw new Halt('boundary_unverified', '경계 검사가 상한을 초과했습니다.');
  }
  validateResult(value, boundaryReview ? boundarySchema : reviewSchema, 'review');
  if (value.findings.length > maxReviewFindings)
    throw new Halt(
      'review_blocked',
      `리뷰 지적이 ${maxReviewFindings}건을 초과했습니다. 후보를 확인하고 재검토하세요.`,
    );
  if (!value.summary.trim()) throw new FormatError('리뷰 요약이 비어 있습니다.', 'empty_summary');
  if (value.summary.length > 900)
    throw new FormatError('리뷰 요약은 900자 이하여야 합니다.', 'summary_limit');
  const blocking = value.findings.some((f) => f.level === 'blocker');
  const operational = value.findings.some((f) => f.level === 'operational');
  if (
    (value.status === 'pass' && (value.verdict !== 'approve' || blocking || operational)) ||
    (value.status === 'changes_requested' &&
      (!['minor', 'major'].includes(value.verdict) || !blocking || operational)) ||
    (value.status === 'needs_human' && value.verdict !== 'hold')
  ) {
    throw new FormatError('리뷰 상태와 지적 사항이 일치하지 않습니다.', 'review_mismatch');
  }
  for (const { line, ...fields } of value.findings) {
    if (Object.values(fields).some((field) => field.length > 350))
      throw new FormatError(
        (boundaryReview ? '형식 교정 시 모든 경계 선언도 그대로 유지하세요. ' : '') +
          '리뷰 지적의 각 문자열 필드는 350자(UTF-16 코드 단위) 이하여야 합니다.',
        'finding_limit',
      );
    if (line < 1 || Object.values(fields).some((field) => !field.trim()))
      throw new FormatError(
        '리뷰 지적에 유효한 파일·줄·결함·영향·근거·수정 방향이 필요합니다.',
        'invalid_finding',
      );
  }
  return value;
}

export function validateDevelopment(value, maxEdits) {
  validateResult(value, developmentSchema, 'development');
  const errors = [];
  if (!value.summary.trim()) errors.push('요약은 공백 외 문자가 필요합니다.');
  if (value.summary.length > maxDevelopmentSummary)
    errors.push(`요약 ${value.summary.length}자 제출, 최대 ${maxDevelopmentSummary}자입니다.`);
  if (value.edits.length > maxEdits)
    errors.push(`edits ${value.edits.length}개 제출, 최대 ${maxEdits}개입니다.`);
  if (errors.length)
    throw new FormatError(
      errors.join(' '),
      !value.summary.trim()
        ? 'empty_summary'
        : value.summary.length > maxDevelopmentSummary
          ? 'summary_limit'
          : 'edit_limit',
    );
  if (
    value.status === 'completed' &&
    (value.title.length > 100 ||
      /[\r\n<>@\u202a-\u202e]/.test(value.title) ||
      !/^\p{Extended_Pictographic}.*? [^\n:]+: .*[가-힣]/u.test(value.title))
  )
    throw new FormatError(
      '개발 결과의 제목은 GitMoji와 한국어를 포함한 저장소 형식이어야 합니다. 100자 이내로 작성하고 줄바꿈과 < > @를 제외하세요.',
      'invalid_title',
    );
  return value;
}

// Net changes across edits are only known after they are applied. The engine checks those.
function requireChange(edits) {
  if (!edits.length)
    throw new FormatError('completed로 제출했지만 적용할 편집이 없습니다.', 'empty_edits');
  if (edits.every(({ before, after }) => before === after))
    throw new FormatError(
      'completed로 제출한 모든 편집이 내용을 바꾸지 않습니다.',
      'no_effective_change',
    );
}

export function createModels({
  keys,
  modelNames,
  limits,
  turnsLeft = (_role) => Infinity,
  beforeCall = async (_role, _input, _tools, _step) => {},
  afterCall = async (_row) => {},
  request = fetch,
  sleep = wait,
  log = console.log,
  usageTracker,
}) {
  let runSequence = 0;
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

  // Routes name the models themselves, so only the keys of the providers they use are needed.
  function verify(routes) {
    if (routes) {
      requireModelNames(routes.filter(({ model }) => !model).map(({ agent }) => agent));
      const missing = [...new Set(routes.map(({ agent }) => agent))].filter(
        (agent) => !keys[agent]?.trim(),
      );
      if (missing.length)
        throw new Halt(
          'missing_key',
          `${missing.map((agent) => keyVariables[agent]).join(', ')} Actions Secret을 설정한 뒤 수동 재개하세요.`,
        );
      return;
    }
    requireModelNames(Object.keys(modelVariables));
    if (!keys.codex || !keys.claude)
      throw new Halt(
        'missing_key',
        'OPENAI_API_KEY와 ANTHROPIC_API_KEY Actions Secrets를 모두 설정한 뒤 수동 재개하세요.',
      );
  }

  function call(agent, body, mode, turn, inputBudget, step) {
    return callProvider({
      step,
      inputBudget,
      provider: agent === 'codex' ? 'openai' : 'anthropic',
      key: keys[agent],
      agent,
      name: agents[agent].name,
      body,
      mode,
      turn,
      stage: `${mode === 'review' ? '리뷰' : '개발'} 요청 ${turn}회차`,

      limits,
      beforeCall: (role, input) => beforeCall(role, input, !body.tool_choice, step),
      afterCall,
      request,
      sleep,
      usageTracker,
    });
  }

  return {
    verify,
    async run({
      agent,
      model: assigned,
      step,
      mode,
      instructions,
      context,
      inspect,
      revision = false,
      boundaryReview = false,
    }) {
      const tools = mode === 'review' && revision ? revisionTools : baseTools;
      if (mode === 'review')
        instructions +=
          '\n' +
          (boundaryReview ? '형식 교정 시 모든 경계 선언도 그대로 유지하세요. ' : '') +
          '리뷰 지적의 각 문자열 필드는 350자, 요약은 900자(UTF-16 코드 단위) 이내로 작성하세요.';
      let pendingMetadata;
      let schema = mode === 'development' ? developmentSchema : reviewSchema;
      const verifyResult =
        mode === 'development'
          ? (value) => validateDevelopment(value, limits.edits)
          : (value) => validateReview(value, boundaryReview);
      let input = [];
      const withoutHint = new WeakMap();
      const meter = inputMeter(context, ++runSequence);
      let corrected = false;
      let correcting = false;
      // The response error that no later valid response has settled yet.
      let unresolved;
      let requiredStatus;
      let originalFindings = [];
      let originalBoundaries = [];
      let nextMessage = context;
      // Edits from well-formed in_progress responses, in order. Nothing is applied until completed.
      const submitted = [];
      let submissions = 0;
      const progress = () => ({
        submissions,
        edits: submitted.length,
        paths: [...new Set(submitted.map(({ path }) => path))],
      });
      const editDiagnostics = [];
      const noteRejected = (rule, value) => {
        if (mode !== 'development') return;
        const count = Array.isArray(value?.edits) ? value.edits.length : null;
        editDiagnostics.push(editDiagnosis(rule, count, submitted.length));
      };
      const invalidResult = ({ message, type }) =>
        Object.assign(
          new Halt('invalid_result', message),
          { resultError: type },
          mode === 'development' ? { progress: progress() } : {},
        );
      const isCodex = agent === 'codex';
      if (!assigned) requireModelNames([agent]);
      const model = assigned ?? names[agent];
      const turnLimit = mode === 'review' ? (limits.reviewTurns ?? limits.turns) : limits.turns;
      const reserve = mode === 'development' ? inputReserve(limits) : 0;
      let compacted = 0;
      const explored = (history) =>
        history.some((item) =>
          isCodex
            ? item?.type === 'function_call_output'
            : item?.role === 'user' &&
              Array.isArray(item.content) &&
              item.content.some((block) => block?.type === 'tool_result'),
        );
      try {
        for (let turn = 1; turn <= turnLimit; turn++) {
          const started = performance.now();
          const finalTurn = turn === turnLimit;
          // When possible, leave the last call available for one format correction.
          const available = turnsLeft(mode);
          const room = Math.min(available, turnLimit - turn + 1);
          let finalOutput =
            !!pendingMetadata || room <= 1 || (turnLimit > 2 && turn === turnLimit - 1);
          let turnGuidance = pendingMetadata
            ? '제목과 요약 두 필드만 반환하세요. 편집과 상태는 변경할 수 없습니다.'
            : finalOutput
              ? '지금 최종 구조화 결과를 반환하세요. 근거가 부족하면 needs_human을 반환하고 reasonDetailCode를 선택하세요.'
              : `이번 요청을 포함해 남은 API 요청 횟수는 ${room}회입니다. 근거가 충분해지면 최종 구조화 결과를 반환하세요.`;
          const build = (hint = '') => {
            const outputSchema = boundaryReview && mode === 'review' ? boundarySchema : schema;
            const guidance = turnGuidance + hint;
            const messages = [...input];
            if (isCodex) {
              if (!messages.length) messages.push({ role: 'developer', content: instructions });
              if (nextMessage) messages.push({ role: 'user', content: nextMessage });
            } else {
              const note = [nextMessage, guidance].filter(Boolean).join('\n\n');
              const latest = messages.at(-1);
              if (latest?.role === 'user' && Array.isArray(latest.content))
                messages[messages.length - 1] = {
                  ...latest,
                  content: [...latest.content, { type: 'text', text: note }],
                };
              else messages.push({ role: 'user', content: note });
            }
            return isCodex
              ? {
                  model,
                  input: [...messages, { role: 'developer', content: guidance }],
                  store: false,
                  include: ['reasoning.encrypted_content'],
                  max_output_tokens: limits.outputTokens,
                  reasoning: { effort: limits.codexEffort },
                  text: {
                    format: {
                      type: 'json_schema',
                      name: mode,
                      schema: outputSchema,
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
                  messages,
                  max_tokens: limits.outputTokens,
                  output_config: { format: { type: 'json_schema', schema: outputSchema } },
                  ...(finalOutput ? { tool_choice: { type: 'none' } } : {}),
                  tools: Object.entries(tools).map(([name, { description, input }]) => ({
                    name,
                    description,
                    input_schema: input,
                    strict: true,
                  })),
                };
          };
          // Keep Claude's cached history unless previous optional hints alone prevent sending.
          let body = build();
          let remaining = limits.inputBytes - Buffer.byteLength(serializeRequest(body));
          if (!isCodex && remaining < 0) {
            input = input.map((message) => withoutHint.get(message) ?? message);
            body = build();
            remaining = limits.inputBytes - Buffer.byteLength(serializeRequest(body));
          }
          // Development keeps room for the final result and one correction. Review is left as is.
          if (reserve && remaining < reserve) {
            const freed = compactLookups(input, isCodex, reserve * 2 - remaining);
            if (freed.results) {
              input = freed.input;
              meter.compact(freed);
              compacted += freed.results;
              body = build();
              remaining = limits.inputBytes - Buffer.byteLength(serializeRequest(body));
            }
            // Stop exploring once lookups can no longer be traded for room.
            if (remaining < reserve && !finalOutput && explored(input)) {
              finalOutput = true;
              turnGuidance =
                '입력 여유가 최종 제출과 형식 교정에 필요한 공간보다 적습니다. 추가 조회 없이 지금 최종 구조화 결과를 반환하세요. 근거가 부족하면 needs_human을 반환하고 reasonDetailCode를 선택하세요.';
              body = build();
              remaining = limits.inputBytes - Buffer.byteLength(serializeRequest(body));
              // The notice must never block a request that fit before it. The short form with
              // tool_choice none is smaller than the ordinary turn guidance it replaces.
              if (remaining < 0) {
                turnGuidance = '지금 최종 구조화 결과를 반환하세요.';
                body = build();
                remaining = limits.inputBytes - Buffer.byteLength(serializeRequest(body));
              }
            }
          }
          const hint = ' (안내 추가 전 입력 여유 ' + remaining + 'B)';
          if (remaining >= Buffer.byteLength(hint)) {
            const original = body;
            body = build(hint);
            if (!isCodex) withoutHint.set(body.messages.at(-1), original.messages.at(-1));
          }
          const inputBudget = meter.snapshot(correcting);
          correcting = false;
          input = isCodex ? body.input.slice(0, -1) : body.messages;
          nextMessage = undefined;
          const data = await call(agent, body, mode, turn, inputBudget, step).catch((error) => {
            // A refused request also discards the submissions. Report what they covered.
            if (
              error instanceof Halt &&
              (error.code === 'input_limit' ||
                (Number.isFinite(available) && error.code === 'budget_exhausted')) &&
              mode === 'development'
            )
              Object.assign(error, { progress: progress() });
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
            if (error instanceof Halt && error.code === 'input_limit' && reserve)
              error.message += compacted
                ? ` 이전 조회 결과 ${compacted}건을 줄였지만 지침과 이슈, 최신 조회 결과, 모델 응답만으로 상한을 넘습니다.`
                : ' 줄일 수 있는 이전 조회 결과가 없습니다.';
            throw error;
          });
          if (!data || typeof data !== 'object')
            throw new FormatError('응답 본문의 구조가 올바르지 않습니다.', 'invalid_response');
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
            // A truncated response is never parsed, applied or counted as a submission.
            throw Object.assign(
              new Halt(
                'output_limit',
                `${agents[agent].name} 응답이 출력 토큰 한도에 도달했습니다.`,
              ),
              { outputLimitReached: true, limit: limits.outputTokens, progress: progress() },
            );
          let text;
          let remember;
          if (isCodex) {
            if (data.status !== 'completed')
              throw new FormatError('Codex 응답이 완료되지 않았습니다.', 'invalid_response');
            const output = responseBlocks(data.output);
            const calls = output.filter(({ type }) => type === 'function_call');
            if (calls.length) {
              if (finalOutput)
                throw new FormatError('최종 요청에서 도구를 호출했습니다.', 'invalid_response');
              meter.response(output);
              input.push(
                ...output,
                ...calls.map(({ name, arguments: args, call_id }) => ({
                  type: 'function_call_output',
                  call_id,
                  output: invokeTool(tools, meter, inspect, name, parseJSON(args), false),
                })),
              );
              continue;
            }
            text = output
              .flatMap(({ type, content }) => (type === 'message' ? content : []))
              .filter(({ type }) => type === 'output_text')
              .map(({ text }) => text)
              .join('');
            remember = () => {
              meter.response(output);
              input.push(...output);
            };
          } else {
            const output = responseBlocks(data.content);
            remember = () => {
              const content = claudeAssistantContent(output);
              meter.response(content);
              input.push({
                role: 'assistant',
                content,
              });
            };
            if (data.stop_reason === 'tool_use') {
              if (finalOutput)
                throw new FormatError('최종 요청에서 도구를 호출했습니다.', 'invalid_response');
              const calls = output.filter(({ type }) => type === 'tool_use');
              if (!calls.length)
                throw new FormatError(
                  'Claude 도구 호출 응답에 실행할 도구가 없습니다.',
                  'invalid_response',
                );
              remember();
              input.push({
                role: 'user',
                content: calls.map(({ name, input: args, id }) => ({
                  type: 'tool_result',
                  tool_use_id: id,
                  content: invokeTool(tools, meter, inspect, name, args, true),
                })),
              });
              continue;
            }
            if (data.stop_reason !== 'end_turn')
              throw new FormatError('Claude 응답이 완료되지 않았습니다.', 'invalid_response');
            text = output
              .filter(({ type }) => type === 'text')
              .map(({ text }) => text)
              .join('');
          }

          let value;
          try {
            value = parseJSON(text);
            if (pendingMetadata) {
              validate(value, metadataSchema, 'metadata');
              value = {
                ...pendingMetadata,
                title: normalizeTitle(value.title),
                summary: value.summary,
              };
            } else if (mode === 'development' && value?.status === 'completed') {
              // A malformed edit must always take the full correction path.
              const candidate = {
                ...value,
                title: normalizeTitle(value.title),
                summary: typeof value.summary === 'string' ? value.summary : '',
              };
              validateResult(candidate, developmentSchema, 'development');
              const edits = [...submitted, ...candidate.edits];
              requireChange(edits);
              value = candidate;
            }
            const result = verifyResult(value);
            if (
              (requiredStatus && result.status !== requiredStatus) ||
              originalBoundaries.some(
                (b) => !result.boundaries?.some((item) => isDeepStrictEqual(item, b)),
              ) ||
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
              throw new FormatError(
                '형식 교정에서 기존 중단 결정과 리뷰 지적을 보존해야 합니다.',
                'status_changed',
              );
            if (mode === 'development' && result.status !== 'needs_human') {
              const total = submitted.length + result.edits.length;
              if (total > limits.edits)
                throw new FormatError(
                  `누적 edits ${total}개 제출(이전 중간 제출 ${submitted.length}개 포함), 최대 ${limits.edits}개입니다. 이번 응답의 편집만 다시 제출하세요.`,
                  'edit_limit',
                );
            }
            if (mode === 'development' && result.status === 'completed') {
              const edits = [...submitted, ...result.edits];
              requireChange(edits);
              return { ...result, edits };
            }
            if (result.status !== 'in_progress') return result;
          } catch (error) {
            if (error instanceof Halt || !(error instanceof FormatError)) throw error;
            noteRejected(error.type, value);
            if (
              corrected ||
              finalTurn ||
              (mode === 'review' &&
                !['pass', 'changes_requested', 'needs_human'].includes(value?.status))
            )
              throw invalidResult(error);
            corrected = true;
            correcting = true;
            unresolved = error.type;
            if (value?.status === 'needs_human' || value?.status === 'changes_requested')
              requiredStatus = value.status;
            const findings = Array.isArray(value?.findings) ? value.findings : [];
            if (boundaryReview) originalBoundaries = value.boundaries;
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
            if (
              mode === 'development' &&
              value?.status === 'completed' &&
              ['invalid_title', 'empty_summary', 'summary_limit'].includes(error.type) &&
              submitted.length + value.edits.length <= limits.edits
            ) {
              pendingMetadata = value;
              schema = metadataSchema;
            }
            nextMessage = pendingMetadata
              ? '편집은 보존했습니다. 제목과 요약만 교정하세요. ' +
                error.message +
                ' 제목은 GitMoji 영역: 한국어 요약 형식의 100자 이내, 요약은 공백 외 1~1200자입니다.'
              : ['empty_edits', 'no_effective_change'].includes(error.type)
                ? `${error.message} 이 응답은 적용되지 않았습니다. previousCandidate가 있으면 이전 후보의 편집도 적용되지 않았습니다. 실제로 내용을 바꾸는 편집을 제출하세요. 변경이 필요 없다고 판단하거나 근거가 부족하면 needs_human을 반환하고 reasonDetailCode를 선택하세요.`
                : `출력 형식만 수정하세요. ${error.message}${correction} 기존 리뷰 지적은 모두 유지하세요.`;
            meter.correction(nextMessage);
            remember();
            continue;
          }
          // Only in_progress reaches here. A model's explicit needs_human stays distinct.
          // It passed validation, so running out of turns now is not a failed correction.
          unresolved = undefined;
          editDiagnostics.length = 0;
          if (finalTurn)
            throw Object.assign(
              new Halt(
                'budget_exhausted',
                '개발 에이전트가 호출 한도 안에 수정안을 완성하지 못했습니다.',
              ),
              { progress: progress() },
            );
          if (value.edits.length) {
            submitted.push(...value.edits);
            submissions++;
          }
          remember();
          nextMessage = submitted.length
            ? `같은 작업을 이어가세요. 지금까지 in_progress로 제출한 편집 ${submitted.length}개는 순서대로 누적됐습니다. 다시 보내지 말고 그 결과를 기준으로 남은 편집만 제출하세요. 누적 편집은 합쳐서 최대 ${limits.edits}개이며 completed를 제출할 때 한 번에 적용·검증됩니다.`
            : '같은 작업을 이어가세요. 아직 제출된 편집이 없습니다. 완성된 단위의 편집은 in_progress로 먼저 제출할 수 있고, 모두 끝나면 completed로 남은 편집을 제출하세요.';
        }
        throw Object.assign(
          new Halt(
            'budget_exhausted',
            'AI의 저장소 탐색 최대 횟수에 도달했습니다. Issue 범위를 좁힌 뒤 수동 재개하세요.',
          ),
          mode === 'development' ? { progress: progress() } : {},
        );
      } catch (error) {
        if (error instanceof FormatError) {
          noteRejected(error.type);
          error = invalidResult(error);
        }
        if (error instanceof Halt && error.code === 'output_limit') noteRejected(error.code);
        // A limit can stop the correction. Keep the limit code and say what was left uncorrected.
        if (
          unresolved &&
          error instanceof Halt &&
          ['budget_exhausted', 'input_limit', 'output_limit'].includes(error.code)
        )
          error.resultError = unresolved;
        if (
          editDiagnostics.length &&
          error instanceof Halt &&
          (error.resultError || error.code === 'output_limit')
        )
          error.editDiagnostics = editDiagnostics;
        throw error;
      }
    },
  };
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new FormatError('AI가 유효한 JSON을 반환하지 않았습니다.', 'invalid_json');
  }
}

function invokeTool(tools, meter, inspect, name, input, claude) {
  if (!Object.hasOwn(tools, name)) return '알 수 없는 도구입니다.';
  let result,
    valid = false;
  try {
    const schema = tools[name].input;
    if (schema.properties.count) {
      input = { count: null, ...input };
      if (
        input.count !== null &&
        (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > 150)
      )
        throw new RangeError();
    }
    validate(input, schema, 'tool');
    result = inspect(name, input);
    valid = true;
  } catch {
    result = '인자가 올바르지 않거나 요청한 자료를 가져올 수 없습니다.';
  }
  const content = claude && !result ? '일치하는 줄이 없습니다.' : result;
  meter.tool(name, input, result, content, valid);
  return content;
}
