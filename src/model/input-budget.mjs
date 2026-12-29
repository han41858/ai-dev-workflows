const bytes = Buffer.byteLength;
const jsonBytes = (value) => bytes(JSON.stringify(value));

// Bytes that two versions of one row share. Rows differ in length without a change only when
// the character cap cut one of them, so anything but an exact prefix is changed text.
function sharedBytes(a, b) {
  if (a === b) return bytes(a);
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  // The cap can split a surrogate pair. Half a character is not shared text.
  return long.startsWith(short) ? bytes(short.replace(/[\uD800-\uDBFF]$/, '')) : 0;
}

// Only the counters leave this run. Keys, results and rows stay in memory.
export function inputMeter(context, runSequence) {
  const seen = new Map(),
    ranges = new Map();
  const totals = {
    runSequence,
    initialBytes: bytes(context),
    responseBytes: 0,
    correctionBytes: 0,
    compactedResults: 0,
    compactedBytes: 0,
    tools: {},
  };
  let previous,
    toolBytes = 0,
    historyToolBytes = 0;
  return {
    response(value) {
      totals.responseBytes += jsonBytes(value);
    },
    correction(text) {
      totals.correctionBytes += bytes(text);
    },
    // Older lookup results replaced by a short notice to make room.
    compact({ results, bytes: saved }) {
      totals.compactedResults += results;
      totals.compactedBytes += saved;
    },
    tool(name, args, result, content, valid) {
      const t = (totals.tools[name] ??= {
        calls: 0,
        bytes: 0,
        jsonBytes: 0,
        repeatCalls: 0,
        repeatBytes: 0,
        overlapCalls: 0,
        overlapBytes: 0,
      });
      t.calls++;
      t.bytes += bytes(result);
      t.jsonBytes += jsonBytes(content);
      toolBytes += bytes(result);
      if (!valid) return;
      const read = name === 'read_file' || name === 'read_diff' || name === 'read_revision_diff';
      const key = JSON.stringify(
        read ? [name, args.path, args.line, args.count ?? 150] : [name, args.query, args.offset],
      );
      const results = seen.get(key);
      const identical = results?.has(result);
      if (results) results.add(result);
      else seen.set(key, new Set([result]));
      // Bytes of this result that an earlier call returned. Each row counts once.
      let duplicate = identical ? bytes(result) : 0;
      if (read && !identical) {
        const source = JSON.stringify([name, args.path]);
        const lines = ranges.get(source) ?? new Map();
        ranges.set(source, lines);
        const rows = result.split('\n').flatMap((row) => {
          const number = /^\d+(?= )/.exec(row)?.[0];
          return number ? [{ number, row }] : [];
        });
        for (const { number, row } of rows)
          duplicate += Math.max(
            0,
            ...(lines.get(number) ?? []).map((old) => sharedBytes(old, row)),
          );
        // Remember rows only after counting, so a result never duplicates itself.
        for (const { number, row } of rows) {
          const versions = lines.get(number) ?? [];
          if (!versions.includes(row)) lines.set(number, [...versions, row]);
        }
      }
      if (results) {
        t.repeatCalls++;
        t.repeatBytes += duplicate;
      } else if (duplicate) {
        t.overlapCalls++;
        t.overlapBytes += duplicate;
      }
    },
    snapshot(correction) {
      const priorTurn = previous;
      return (size, limit) => {
        const growth = priorTurn === undefined ? 0 : size - priorTurn;
        const row = {
          size,
          limit,
          remaining: limit - size,
          growth,
          correction,
          newToolBytes: toolBytes - historyToolBytes,
          historyToolBytes,
          ...structuredClone(totals),
        };
        historyToolBytes = toolBytes;
        previous = size;
        return row;
      };
    },
  };
}

// Room kept for the final structured result that joins the history and one format correction.
export const inputReserve = (limits) =>
  Math.min(Math.floor(limits.inputBytes / 4), limits.outputTokens * 4 + 4096);

export const omittedLookup =
  '[이전 조회 결과 생략: 입력 한도에 맞추려고 줄였습니다. 필요하면 다시 조회하세요.]';

// Shrink old lookup results only. Instructions, the issue context, the model's own
// responses, the latest lookup round and every call/result pair stay in place.
export function compactLookups(input, isCodex, need) {
  const entries = [];
  if (isCodex) {
    const last = input.findLastIndex((item) => item?.type === 'function_call_output');
    let first = last;
    while (first > 0 && input[first - 1]?.type === 'function_call_output') first--;
    input.forEach((item, i) => {
      if (i < first && item?.type === 'function_call_output' && typeof item.output === 'string')
        entries.push({ i, text: item.output });
    });
    if (last >= 0)
      for (let i = first; i <= last; i++)
        if (typeof input[i].output === 'string')
          entries.push({ i, text: input[i].output, keep: true });
  } else {
    const results = (message) =>
      message?.role === 'user' && Array.isArray(message.content)
        ? message.content.flatMap((block, j) =>
            block?.type === 'tool_result' && typeof block.content === 'string'
              ? [{ j, text: block.content }]
              : [],
          )
        : [];
    const last = input.findLastIndex((message) => results(message).length);
    input.forEach((message, i) => {
      for (const { j, text } of results(message)) entries.push({ i, j, text, keep: i === last });
    });
  }
  const floor = jsonBytes(omittedLookup);
  const latest = new Map(entries.map((entry, order) => [entry.text, order]));
  const reducible = entries
    .map((entry, order) => ({ ...entry, order, saved: jsonBytes(entry.text) - floor }))
    .filter((entry) => !entry.keep && entry.saved > 0);
  // A result repeated later carries nothing new, so it goes first. Then the oldest.
  const repeated = (entry) => (latest.get(entry.text) > entry.order ? 0 : 1);
  reducible.sort((a, b) => repeated(a) - repeated(b) || a.order - b.order);
  const output = [...input];
  let results = 0,
    saved = 0;
  for (const entry of reducible) {
    if (saved >= need) break;
    const item = output[entry.i];
    output[entry.i] = isCodex
      ? { ...item, output: omittedLookup }
      : {
          ...item,
          content: item.content.map((block, j) =>
            j === entry.j ? { ...block, content: omittedLookup } : block,
          ),
        };
    results++;
    saved += entry.saved;
  }
  return { input: output, results, bytes: saved };
}
