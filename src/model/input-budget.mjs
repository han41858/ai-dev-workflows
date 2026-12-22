const bytes = Buffer.byteLength;
const jsonBytes = (value) => bytes(JSON.stringify(value));

// Only the counters leave this run. Keys and line numbers stay in memory.
export function inputMeter(context, runSequence) {
  const seen = new Set(),
    ranges = new Map();
  const totals = {
    runSequence,
    initialBytes: bytes(context),
    responseBytes: 0,
    correctionBytes: 0,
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
      const read = name === 'read_file' || name === 'read_diff';
      const key = JSON.stringify(
        read ? [name, args.path, args.line, args.count ?? 150] : [name, args.query, args.offset],
      );
      if (seen.has(key)) {
        t.repeatCalls++;
        t.repeatBytes += bytes(result);
        return;
      }
      seen.add(key);
      if (!read) return;
      const source = JSON.stringify([name, args.path]);
      const lines = ranges.get(source) ?? new Map();
      ranges.set(source, lines);
      let overlap = 0;
      // Numbered rows are prefixes even when the character cap cuts the last row.
      for (const row of result.split('\n')) {
        const match = /^(\d+) /.exec(row);
        if (!match) continue;
        const size = bytes(row),
          known = lines.get(match[1]) ?? 0;
        overlap += Math.min(known, size);
        lines.set(match[1], Math.max(known, size));
      }
      if (overlap) {
        t.overlapCalls++;
        t.overlapBytes += overlap;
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
