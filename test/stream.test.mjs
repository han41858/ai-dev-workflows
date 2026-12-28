import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callProvider } from '../src/model/transport.mjs';
import { createModelUsageTracker } from '../src/model/model-usage.mjs';

const text = '한글 응답 🧪 끝';
const usage = { input_tokens: 20, output_tokens: 7 };
const event = (value) => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const claudeEvents = [
  { type: 'message_start', message: { model: 'synthetic', usage: { input_tokens: 20 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '한글 응답 ' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '🧪 끝' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];
const response = {
  status: 'completed',
  model: 'synthetic',
  usage,
  output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
};
const responsesEvents = [
  { type: 'response.created', response: { status: 'in_progress', model: 'synthetic' } },
  { type: 'response.output_text.delta', delta: text },
  { type: 'response.completed', response },
];
const cases = {
  anthropic: {
    source: ': 합성 주석\n\n' + claudeEvents.map(event).join(''),
    expected: {
      model: 'synthetic',
      usage,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
    },
  },
  openai: { source: responsesEvents.map(event).join(''), expected: response },
};
const mixed = ['\r', '\n', '\r\n', '\r\n', '\r', '\r', '\n', '\n', '\r\n'];
const endings = {
  LF: () => '\n',
  CRLF: () => '\r\n',
  CR: () => '\r',
  // LF directly after CR would be one newline, so that pair falls back to CRLF.
  혼합: (index, previous) => {
    const next = mixed[index % mixed.length];
    return previous === '\r' && next === '\n' ? '\r\n' : next;
  },
};
function render(source, ending) {
  let index = 0;
  let previous;
  return Buffer.from(source.replaceAll('\n', () => (previous = ending(index++, previous))));
}

// Sends the chunks through the real call path and returns the result with its usage row.
async function receive(provider, chunks, { hold = false, cancel, limits = {} } = {}) {
  const rows = [];
  const tracker = createModelUsageTracker({ log: () => {} });
  let requests = 0;
  const outcome = await callProvider({
    provider,
    key: 'dummy-key',
    agent: provider === 'anthropic' ? 'claude' : 'codex',
    name: '합성',
    body: { model: 'synthetic' },
    mode: 'review',
    turn: 1,
    stage: '시험',
    limits: { inputBytes: 1000, idleTimeout: 5000, requestTimeout: 5000, ...limits },
    beforeCall: () => {},
    afterCall: (row) => rows.push(row),
    usageTracker: tracker,
    sleep: async () => {},
    request: async () => {
      requests++;
      const pending = chunks[Symbol.iterator]();
      return new Response(
        new ReadableStream({
          pull(controller) {
            const { done, value } = pending.next();
            if (!done) controller.enqueue(value);
            else if (!hold) controller.close();
          },
          cancel,
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  }).then(
    (data) => ({ data }),
    (error) => ({ error }),
  );
  assert.equal(requests, 1);
  assert.equal(rows.length, 1);
  return { ...outcome, row: rows[0], summary: tracker.summary() };
}
function assertInterrupted({ data, error, row }) {
  assert.equal(data, undefined);
  assert.equal(error.code, 'provider_transport');
  assert.doesNotMatch(error.message, /한글|🧪/);
  assert.equal(row.complete, false);
}

for (const [provider, { source, expected }] of Object.entries(cases))
  for (const [name, ending] of Object.entries(endings))
    test(`${provider} ${name}: 모든 바이트 위치에서 나누어도 같은 응답을 복원한다`, async () => {
      const bytes = render(source, ending);
      const splits = [[bytes], Array.from(bytes, (_, i) => bytes.subarray(i, i + 1))];
      for (let at = 1; at < bytes.length; at++)
        splits.push([bytes.subarray(0, at), bytes.subarray(at)]);
      for (const chunks of splits) {
        const { data, error, row } = await receive(provider, chunks);
        assert.ifError(error);
        assert.deepEqual(data, expected);
        assert.equal(row.complete, true);
      }
    });

test('줄바꿈 종류와 관계없이 종료 이벤트 직후 연결을 기다리지 않고 완료한다', async () => {
  for (const [provider, { source, expected }] of Object.entries(cases))
    for (const ending of ['\n', '\r\n', '\r']) {
      let cancelled = 0;
      const { data, error } = await receive(provider, [render(source, () => ending)], {
        hold: true,
        cancel: () => cancelled++,
        limits: { idleTimeout: 200 },
      });
      assert.ifError(error);
      assert.deepEqual(data, expected);
      assert.equal(cancelled, 1);
    }
});

test('CR과 LF 사이의 빈 청크를 빈 줄로 처리하지 않는다', async () => {
  const [first, ...rest] = JSON.stringify({ type: 'response.completed', response }).split(',');
  const chunks = [`data: ${first},\r`, '', '\n', `data: ${rest.join(',')}\r`, '', '\n', '\r\n'];
  const { data, error } = await receive(
    'openai',
    chunks.map((chunk) => Buffer.from(chunk)),
  );
  assert.ifError(error);
  assert.deepEqual(data, response);
});

test('BOM, 주석, 빈 필드, 추가 공백과 여러 data 줄을 허용한다', async () => {
  const [first, ...rest] = JSON.stringify({ type: 'response.completed', response }).split(',');
  const source =
    '\uFEFFdata:  [DONE]\n\n: 주석\ndata\n\nid: 1\ndata:\n\n' +
    `data:${first},\ndata\nretry: 1\ndata:   ${rest.join(',')}\n\n`;
  for (const ending of ['\n', '\r\n', '\r']) {
    const bytes = render(source, () => ending);
    for (const chunks of [[bytes], Array.from(bytes, (_, i) => bytes.subarray(i, i + 1))]) {
      const { data, error } = await receive('openai', chunks);
      assert.ifError(error);
      assert.deepEqual(data, response);
    }
  }
});

test('종료 이벤트의 빈 줄까지 받지 못한 응답은 어느 바이트에서 끊겨도 완료가 아니다', async () => {
  for (const [provider, { source }] of Object.entries(cases))
    for (const ending of ['\n', '\r\n', '\r']) {
      const bytes = render(source, () => ending);
      // The final CR already ends the blank line, so only its LF may be missing.
      const end = bytes.length - (ending === '\r\n' ? 1 : 0);
      for (let length = 0; length < end; length++)
        assertInterrupted(await receive(provider, [bytes.subarray(0, length)]));
    }
});

test('중간에 끊긴 Claude 응답의 사용량은 잠정으로 남긴다', async () => {
  const partial = claudeEvents.slice(0, -1).map(event).join('');
  const result = await receive('anthropic', [Buffer.from(partial)]);
  assertInterrupted(result);
  assert.match(result.error.message, /완료 이벤트 없이 스트림 종료/);
  assert.equal(result.row.usage.output_tokens, 7);
  assert.match(result.summary, /\| 7 \(잠정\)/);
});

test('정상 종료라고 표시했지만 콘텐츠 블록이 닫히지 않은 Claude 응답은 완료가 아니다', async () => {
  const tool = { type: 'tool_use', id: 'a', name: 'read_diff', input: {} };
  const delta = { type: 'input_json_delta', partial_json: '{"line":' };
  for (const opened of [
    claudeEvents.slice(1, 4),
    [
      { type: 'content_block_start', index: 0, content_block: tool },
      { type: 'content_block_delta', index: 0, delta },
    ],
  ]) {
    const end = (stop_reason) => {
      const last = { ...claudeEvents.at(-2), delta: { stop_reason } };
      const events = [claudeEvents[0], ...opened, last, claudeEvents.at(-1)];
      return receive('anthropic', [Buffer.from(events.map(event).join(''))]);
    };
    for (const reason of ['end_turn', 'tool_use']) assertInterrupted(await end(reason));
    // An open block is allowed here, and the caller must still see why the output ended.
    for (const reason of ['max_tokens', 'refusal']) {
      const { data, row } = await end(reason);
      assert.equal(data.stop_reason, reason);
      assert.equal(row.complete, true);
    }
  }
});

test('다시 시작하거나 이미 닫힌 콘텐츠 블록의 데이터가 섞인 Claude 응답은 완료가 아니다', async () => {
  const [start, open, delta, , stop, , end] = claudeEvents;
  for (const blocks of [
    [open, delta, stop, delta],
    [open, delta, stop, stop],
    [open, delta, stop, open, delta, stop],
    [open, delta, open, stop],
    [delta],
  ]) {
    const finish = (stop_reason) => {
      const last = { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 7 } };
      const source = [start, ...blocks, last, end].map(event).join('');
      return receive('anthropic', [Buffer.from(source)]);
    };
    for (const reason of ['end_turn', 'tool_use']) assertInterrupted(await finish(reason));
    // The reason the output ended stays visible. Its content is never used.
    for (const reason of ['max_tokens', 'refusal']) {
      const { data, row } = await finish(reason);
      assert.equal(data.stop_reason, reason);
      assert.equal(row.complete, true);
    }
  }
});

test('출력 한도와 실패 종료 이벤트는 수신이 끝난 응답으로 유지한다', async () => {
  for (const status of ['incomplete', 'failed']) {
    const value = { type: `response.${status}`, response: { ...response, status } };
    const { data, row } = await receive('openai', [Buffer.from(event(value))]);
    assert.equal(data.status, status);
    assert.equal(row.complete, true);
  }
  const events = claudeEvents.map((value) =>
    value.type === 'message_delta' ? { ...value, delta: { stop_reason: 'max_tokens' } } : value,
  );
  const { data, row } = await receive('anthropic', [Buffer.from(events.map(event).join(''))]);
  assert.equal(data.stop_reason, 'max_tokens');
  assert.equal(row.complete, true);
});

test('무응답과 수신 크기 상한은 본문을 취소하고 재전송하지 않는다', async () => {
  let cancelled = 0;
  const cancel = () => cancelled++;
  const idle = await receive('openai', [Buffer.from('data: {"type"')], {
    hold: true,
    cancel,
    limits: { idleTimeout: 30 },
  });
  assert.equal(idle.error.code, 'provider_timeout');
  assert.equal(idle.row.complete, false);
  const chunk = Buffer.alloc(1024 * 1024, 'x');
  assertInterrupted(await receive('openai', Array(33).fill(chunk), { hold: true, cancel }));
  assert.equal(cancelled, 2);
});
