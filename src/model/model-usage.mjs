function count(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

// Only retain numeric usage fields; never copy response content into telemetry.
export function modelUsageFields(usage = {}) {
  const numericEntries = (object) => {
    return Object.entries(object).filter(([, value]) => {
      return count(value) !== undefined;
    });
  };
  const result = Object.fromEntries(numericEntries(usage ?? {}));
  for (const key of ['input_tokens_details', 'output_tokens_details', 'cache_creation']) {
    if (usage?.[key] && typeof usage[key] === 'object') {
      result[key] = Object.fromEntries(numericEntries(usage[key]));
    }
  }
  const writeDetails = usage?.input_tokens_details?.cache_write_tokens_details;
  if (writeDetails && typeof writeDetails === 'object') {
    const details = numericEntries(writeDetails);
    result.input_tokens_details ??= {};
    result.input_tokens_details.cache_write_tokens_details = Object.fromEntries(
      details.filter(([key]) => key === 'ttl_30m_tokens' || key === 'ttl_12h_tokens'),
    );
  }
  return result;
}

function sum(...values) {
  if (values.some((value) => value === undefined)) return undefined;
  return values.reduce((total, value) => total + value, 0);
}

export function normalizeUsage(agent, usage = {}) {
  const openai = agent === 'codex' || agent === 'openai';
  const responses = openai || agent === 'xai';
  const input = count(usage.input_tokens);
  const read = count(
    responses ? usage.input_tokens_details?.cached_tokens : usage.cache_read_input_tokens,
  );
  const write = count(
    responses ? usage.input_tokens_details?.cache_write_tokens : usage.cache_creation_input_tokens,
  );
  const totalInput = responses ? input : sum(input, read, write);
  const output = count(usage.output_tokens);
  const derivedTotal = sum(totalInput, output);
  let total = derivedTotal;
  if (openai) total = count(usage.total_tokens) ?? derivedTotal;
  if (agent === 'xai') total = count(usage.total_tokens);
  return {
    input: totalInput,
    general: responses ? undefined : input,
    read,
    write,
    output,
    reasoning: count(usage.output_tokens_details?.reasoning_tokens),
    total,
    cacheMismatch:
      agent === 'xai'
        ? read > input
        : openai && sum(read, write) !== undefined && input !== undefined && read + write > input,
  };
}

const fields = ['input', 'general', 'read', 'write', 'output', 'reasoning', 'total'];

function safeModel(value) {
  if (typeof value !== 'string') return '미확인';
  if (!/^[A-Za-z0-9_.:/-]{1,150}$/.test(value)) return '미확인';
  return value;
}

function aggregate(rows) {
  const observed = rows.filter((row) => row.hasUsage);
  const values = Object.fromEntries(
    fields.map((key) => {
      const known = observed.filter((row) => row.normalized[key] !== undefined);
      return [
        key,
        {
          value: known.reduce((total, row) => total + row.normalized[key], 0),
          known: known.length,
          provisional: known.some((row) => !row.complete),
        },
      ];
    }),
  );
  return {
    attempts: rows.length,
    responses: observed.length,
    unknown: rows.length - observed.length,
    partial: observed.filter((row) => !row.complete).length,
    mismatch: rows.filter((row) => row.normalized.cacheMismatch).length,
    values,
  };
}

function display(value, responses) {
  if (!value.known) return '미확인';
  return (
    value.value.toLocaleString('en-US') +
    (value.known < responses ? ' (부분)' : '') +
    (value.provisional ? ' (잠정)' : '')
  );
}

function summaryRow(label, rows) {
  const { attempts, responses, unknown, partial, mismatch, values } = aggregate(rows);
  let rate = '미확인';
  if (
    partial === 0 &&
    mismatch === 0 &&
    values.input.known === responses &&
    values.read.known === responses &&
    values.input.value > 0 &&
    values.read.value <= values.input.value
  ) {
    const percentage = (values.read.value / values.input.value) * 100;
    rate = percentage.toFixed(1) + '%';
  }
  return [
    label,
    attempts,
    responses,
    unknown,
    partial,
    ...fields.map((key) => display(values[key], responses)),
    rate,
    mismatch,
  ].join(' | ');
}

const seconds = (rows) =>
  rows.some((row) => row.elapsedMs === undefined)
    ? '미확인'
    : (rows.reduce((total, row) => total + row.elapsedMs, 0) / 1000).toFixed(1);
function costCell(rows) {
  const known = rows.filter((row) => row.cost !== undefined);
  if (!known.length) return '미확인';
  const total = known.reduce((sum, row) => sum + row.cost, 0);
  return (
    '$' +
    total.toFixed(6) +
    (known.length < rows.length ? ` (${known.length}/${rows.length}건만 확인)` : '')
  );
}
function stepRow(label, rows) {
  const ok = rows.filter((row) => row.complete).length;
  const unknownWithOpenaiCacheWrite = rows.filter(
    (row) =>
      row.cost === undefined &&
      (row.agent === 'codex' || row.agent === 'openai') &&
      row.normalized.write > 0,
  ).length;
  return (
    '| ' +
    [
      label,
      rows.length,
      rows.filter((row) => row.attempt > 1).length,
      ok,
      rows.length - ok,
      seconds(rows),
      costCell(rows),
      unknownWithOpenaiCacheWrite,
    ].join(' | ') +
    ' |'
  );
}

// Providers may answer with a dated snapshot of the requested name.
export const undated = (model) => model?.replace(/-\d{4}-\d{2}-\d{2}$/, '');

/**
 * Callers that assign steps also pass their labels and a price function for known models.
 * @param {{
 *   log?: (line: string) => void,
 *   stepLabels?: Record<string, string>,
 *   price?: (row: any) => number | undefined,
 * }} [options]
 */
export function createModelUsageTracker({ log = console.log, stepLabels = {}, price } = {}) {
  const rows = [];
  return {
    blocked({ agent, mode, turn, inputBudget }) {
      log(JSON.stringify({ event: 'model_input_blocked', agent, mode, turn, inputBudget }));
    },
    record({
      inputBudget,
      agent,
      mode,
      requestedModel,
      responseModel,
      usage,
      complete,
      httpStatus,
      turn,
      requireResult,
      attempt,
      step,
      elapsedMs,
    }) {
      const raw = modelUsageFields(usage);
      const normalized = normalizeUsage(agent, raw);
      const hasUsage = Object.values(normalized).some((value) => {
        return typeof value === 'number';
      });
      const row = {
        ...(inputBudget && { inputBudget }),
        agent,
        mode,
        ...(step && { step }),
        requestedModel: safeModel(requestedModel),
        responseModel: responseModel ? safeModel(responseModel) : undefined,
        raw,
        normalized,
        hasUsage,
        complete,
        httpStatus,
        turn,
        requireResult,
        attempt,
        ...(elapsedMs !== undefined && { elapsedMs }),
      };
      const cost = price?.(row);
      if (cost !== undefined) row.cost = cost;
      rows.push(row);
      log(
        JSON.stringify({
          event: 'model_usage_attempt',
          requestSequence: rows.length,
          ...row,
        }),
      );
    },
    summary() {
      const heading = '\n## AI 모델 사용량 (이 Job)\n\n';
      if (!rows.length) return heading + '모델 호출 없음.\n';
      const groups = new Map();
      for (const row of rows) {
        const provider =
          row.agent === 'xai'
            ? 'xAI'
            : row.agent === 'codex' || row.agent === 'openai'
              ? 'OpenAI'
              : 'Anthropic';
        const model = row.responseModel ?? row.requestedModel;
        const source = row.responseModel ? '응답' : '요청';
        const role =
          stepLabels[row.step] ??
          (row.mode === 'structured' ? '구조화 요청' : row.mode === 'review' ? '리뷰' : '개발');
        const label = `${provider} · ${role} · ${model} (${source})`;
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(row);
      }
      const groupRows = Array.from(groups, ([label, group]) => {
        return '| ' + summaryRow(label, group) + ' |';
      });
      const stepped = Object.entries(stepLabels).flatMap(([step, label]) => {
        const models = new Map();
        for (const row of rows.filter((row) => row.step === step)) {
          const name = `${label} · 요청 ${row.requestedModel} · 응답 ${row.responseModel ?? '미확인'}`;
          models.set(name, [...(models.get(name) ?? []), row]);
        }
        return Array.from(models, ([name, group]) => stepRow(name, group));
      });
      return [
        heading.trimEnd(),
        '',
        '| 공급자 · 역할 · 모델 | 요청 시도 | 사용량 확인 | 사용량 미확인 | 잠정 시도 | 전체 입력 | 일반 입력 | 캐시 읽기 | 캐시 쓰기 | 출력 | 추론 | 총 토큰 | 관측 적중률 | 캐시 불일치 |',
        '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
        ...groupRows,
        ...(rows.some((row) => row.agent === 'xai')
          ? ['', 'xAI 출력과 추론은 별도 열로 표시하며 총량은 공급자 보고값만 사용합니다.']
          : []),
        '| ' + summaryRow('**전체**', rows) + ' |',
        '',
        '합계와 관측 적중률은 사용량이 확인된 시도만 대상으로 합니다. 사용량 미확인 시도는 별도 건수로 표시하며 실제 총 사용량·적중률은 다를 수 있습니다. 강제 종료 시 기록이 누락될 수 있습니다.',
        'OpenAI 일반 입력은 산식 검증 전 미확인입니다. 추론 토큰은 출력에 중복 합산하지 않습니다. 부분 합계는 사용량 확인 시도 중 필드 누락, 잠정 합계는 미완료 응답의 사용량 포함을 의미합니다. 잠정 시도 또는 적중률 계산 필드 누락 시 관측 적중률은 미확인입니다.',
        ...(stepped.length
          ? [
              '',
              '### 단계별 결과',
              '',
              '| 단계 · 모델 | 요청 시도 | 재시도 | 응답 완료 | 실패 | 소요 시간(초) | 추정 비용 | OpenAI 캐시 쓰기 관측·비용 미확인 |',
              '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
              ...stepped,
              '',
              '위 표와 같은 요청을 단계별로 다시 묶은 값이므로 더하지 않습니다. 응답 완료는 수신 여부이며 결과 채택을 뜻하지 않습니다. 추정 비용은 공식 단가와 사용량을 모두 확인한 요청만 더한 값이며 실제 청구액이 아닙니다.',
            ]
          : []),
        '',
      ].join('\n');
    },
  };
}
