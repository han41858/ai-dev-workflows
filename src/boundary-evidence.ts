import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';

// The engine has no parser at run time. This scanner only separates code from comments and
// string contents, which is enough to reject an assertion that is not an executable statement.
// Whether the statement really ran is decided by the isolated coverage run, not here.
type Kind = 'code' | 'comment' | 'string';
function classify(text: string): Kind[] | undefined {
  const kinds: Kind[] = new Array(text.length).fill('code');
  // Template literals may nest code. Each entry is the brace depth at which `${` was opened.
  const templates: number[] = [];
  let depth = 0;
  let previous = '';
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') kinds[i++] = 'comment';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return;
      for (; i < end + 2; i++) kinds[i] = 'comment';
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) {
        if (text[j] === '\n') return;
        j += text[j] === '\\' ? 2 : 1;
      }
      if (j >= text.length) return;
      for (let k = i + 1; k < j; k++) kinds[k] = 'string';
      i = j + 1;
      previous = ch;
      continue;
    }
    if (ch === '`' || (ch === '}' && templates.at(-1) === depth)) {
      if (ch === '}') templates.pop();
      let j = i + 1;
      for (;;) {
        if (j >= text.length) return;
        if (text[j] === '\\') j += 2;
        else if (text[j] === '`') break;
        else if (text[j] === '$' && text[j + 1] === '{') {
          templates.push(depth);
          j++;
          break;
        } else j++;
      }
      for (let k = i + 1; k < j; k++) kinds[k] = 'string';
      i = j + 1;
      previous = '`';
      continue;
    }
    // A slash after an operator or an opening bracket starts a regular expression.
    if (ch === '/' && (!previous || /[(,=:[!&|?{};+\-*%<>~^]/.test(previous))) {
      let j = i + 1;
      let set = false;
      while (j < text.length && (set || text[j] !== '/')) {
        if (text[j] === '\n') return;
        if (text[j] === '[') set = true;
        else if (text[j] === ']') set = false;
        j += text[j] === '\\' ? 2 : 1;
      }
      if (j >= text.length) return;
      for (let k = i + 1; k < j; k++) kinds[k] = 'string';
      i = j + 1;
      previous = '/';
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (!/\s/.test(ch)) previous = ch;
    i++;
  }
  return templates.length ? undefined : kinds;
}

// A JavaScript literal made only of JSON values. Anything else, such as an identifier, is refused.
function literal(source: string): { value: unknown } | undefined {
  let i = 0;
  const space = () => {
    while (/\s/.test(source[i] ?? '')) i++;
  };
  function string() {
    const quote = source[i];
    let j = i + 1;
    while (j < source.length && source[j] !== quote) j += source[j] === '\\' ? 2 : 1;
    if (j >= source.length) throw Error();
    const raw = source.slice(i + 1, j);
    i = j + 1;
    // Only escapes that mean the same in JSON are accepted.
    if (/\\(?![\\/bfnrt"']|u[0-9a-fA-F]{4})/.test(raw) || /[\n\r]/.test(raw)) throw Error();
    return JSON.parse(
      '"' + raw.replace(/\\'/g, "'").replace(/(?<!\\)((?:\\\\)*)"/g, '$1\\"') + '"',
    );
  }
  function value(): unknown {
    space();
    const ch = source[i];
    if (ch === "'" || ch === '"') return string();
    if (ch === '[') {
      i++;
      const items: unknown[] = [];
      for (;;) {
        space();
        if (source[i] === ']') return (i++, items);
        items.push(value());
        space();
        if (source[i] === ',') i++;
        else if (source[i] !== ']') throw Error();
      }
    }
    if (ch === '{') {
      i++;
      const object: Record<string, unknown> = {};
      for (;;) {
        space();
        if (source[i] === '}') return (i++, object);
        let key: string;
        if (source[i] === "'" || source[i] === '"') key = string();
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
          if (!m) throw Error();
          key = m[0];
          i += key.length;
        }
        space();
        if (source[i++] !== ':' || key === '__proto__') throw Error();
        object[key] = value();
        space();
        if (source[i] === ',') i++;
        else if (source[i] !== '}') throw Error();
      }
    }
    const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w$.])/.exec(
      source.slice(i),
    );
    if (!m) throw Error();
    i += m[0].length;
    return JSON.parse(m[0]);
  }
  try {
    const result = value();
    space();
    return i === source.length ? { value: result } : undefined;
  } catch {
    return;
  }
}

// expected is the character range of the expected value, which the engine replaces in a copy.
export type Assertion = { start: number; end: number; expected: [number, number] };
// Returns the line range of an assertion on the given line that compares entry(args) with
// expected. Whether that assertion runs and decides its test is not judged from the text.
export function assertion(
  text: string,
  line: number,
  entry: string,
  args: unknown[],
  expected: unknown,
): Assertion | undefined {
  if (text.length > 512 * 1024) return;
  const kinds = classify(text);
  if (!kinds) return;
  let at = 0;
  for (let n = 1; n < line; n++) {
    at = text.indexOf('\n', at) + 1;
    if (!at) return;
  }
  const begin = at;
  const stop = text.indexOf('\n', begin);
  const code = (i: number) => kinds[i] === 'code';
  let i = at;
  const skip = () => {
    while (i < text.length && (kinds[i] === 'comment' || (code(i) && /\s/.test(text[i])))) i++;
  };
  // Reads a keyword or a member name made of code characters only.
  const word = (expected: string) => {
    skip();
    if (!text.startsWith(expected, i)) return false;
    for (let k = i; k < i + expected.length; k++) if (!code(k)) return false;
    if (/[\w$]/.test(expected.at(-1)!) && /[\w$]/.test(text[i + expected.length] ?? ''))
      return false;
    i += expected.length;
    return true;
  };
  // Splits a parenthesised argument list at its top-level commas.
  const list = () => {
    if (!word('(')) return;
    const parts: { text: string; from: number; to: number }[] = [];
    let depth = 0;
    let from = i;
    for (; i < text.length; i++) {
      if (i - at > 4096) return;
      if (!code(i)) continue;
      const ch = text[i];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (!depth) {
          if (ch !== ')') return;
          const last = strip(from, i);
          if (last || parts.length) parts.push({ text: last, from, to: i });
          i++;
          // A trailing comma leaves an empty last part.
          if (parts.length > 1 && !parts.at(-1)!.text) parts.pop();
          return parts.some((p) => !p.text) ? undefined : parts;
        }
        depth--;
      } else if (ch === ',' && !depth) {
        parts.push({ text: strip(from, i), from, to: i });
        from = i + 1;
      }
    }
  };
  const strip = (from: number, to: number) => {
    let out = '';
    for (let k = from; k < to; k++) if (kinds[k] !== 'comment') out += text[k];
    return out.trim();
  };
  // entry(args), optionally awaited when allowed.
  const call = (source: string, awaited: boolean) => {
    const m = /^(await\s+)?([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)$/.exec(source);
    if (!m || m[2] !== entry || (m[1] && !awaited)) return false;
    const inner = literal('[' + m[3] + ']');
    return !!inner && isDeepStrictEqual(inner.value, args);
  };
  const same = (source: string, identity: boolean) => {
    const got = literal(source);
    if (!got || !isDeepStrictEqual(got.value, expected)) return false;
    // strictEqual and toBe compare identity, which only holds for primitive values.
    return !identity || got.value === null || typeof got.value !== 'object';
  };
  const done = (value: { from: number; to: number }): Assertion | undefined => {
    return {
      start: line,
      end: line + text.slice(at, i).split('\n').length - 1,
      expected: [value.from, value.to],
    };
  };
  const parse = (): Assertion | undefined => {
    const awaited = word('await');
    if (word('assert')) {
      if (awaited || !word('.')) return;
      const names = ['deepStrictEqual', 'strictEqual', 'deepEqual', 'equal'];
      const name = names.find((x) => word(x));
      if (!name) return;
      // Without the strict module, equal and deepEqual compare loosely.
      if (!name.includes('trict') && !strictAssert(text, kinds)) return;
      const parts = list();
      if (!parts || parts.length !== 2) return;
      if (!call(parts[0].text, true) || !same(parts[1].text, !name.toLowerCase().includes('deep')))
        return;
      return done(parts[1]);
    }
    if (word('expect')) {
      const subject = list();
      if (!subject || subject.length !== 1 || !word('.')) return;
      const resolves = word('resolves');
      if (resolves && (!awaited || !word('.'))) return;
      if (!resolves && awaited) return;
      const names = ['toStrictEqual', 'toEqual', 'toBe'];
      const name = names.find((x) => word(x));
      if (!name) return;
      const parts = list();
      if (!parts || parts.length !== 1) return;
      if (!call(subject[0].text, !resolves) || !same(parts[0].text, name === 'toBe')) return;
      return done(parts[0]);
    }
  };
  // The assertion may follow a test declaration on the same line.
  const row = text.slice(begin, stop < 0 ? text.length : stop);
  for (const m of row.matchAll(/(?<![\w$.])(?:await\s+expect|assert|expect)(?![\w$])/g)) {
    at = i = begin + m.index;
    if (!code(at)) continue;
    const found = parse();
    if (found) return found;
  }
}
function codeOnly(text: string, kinds: Kind[], strings = true) {
  let out = '';
  for (let i = 0; i < text.length; i++)
    out += kinds[i] === 'comment' || (!strings && kinds[i] === 'string') ? ' ' : text[i];
  return out;
}
function strictAssert(text: string, kinds: Kind[]) {
  const code = codeOnly(text, kinds);
  return (
    /\bimport\s+assert\s+from\s*['"](?:node:)?assert\/strict['"]/.test(code) ||
    /\bimport\s*\{\s*strict\s+as\s+assert\s*\}\s*from\s*['"](?:node:)?assert['"]/.test(code) ||
    /\bconst\s+assert\s*=\s*require\(\s*['"](?:node:)?assert\/strict['"]\s*\)/.test(code) ||
    /\bconst\s+assert\s*=\s*require\(\s*['"](?:node:)?assert['"]\s*\)\.strict\b/.test(code)
  );
}

// The module a test imports the entry from, as written. Only a relative named import is followed.
export function imported(
  text: string,
  entry: string,
): { specifier: string; name: string } | undefined {
  const kinds = classify(text);
  if (!kinds) return;
  const code = codeOnly(text, kinds);
  const found: { specifier: string; name: string; from: number; to: number }[] = [];
  const patterns = [
    /\bimport\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])(\.{1,2}\/[^'"\n]+)\2/g,
    /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*(['"])(\.{1,2}\/[^'"\n]+)\2\s*\)/g,
  ];
  for (const [index, pattern] of patterns.entries())
    for (const m of code.matchAll(pattern))
      for (const item of m[1].split(',')) {
        const part = new RegExp(
          '^\\s*(?:type\\s+)?([A-Za-z_$][\\w$]*)(?:\\s*' +
            (index ? ':' : '\\bas\\b') +
            '\\s*([A-Za-z_$][\\w$]*))?\\s*$',
        ).exec(item);
        if (part && (part[2] ?? part[1]) === entry && !/^\s*type\s/.test(item))
          found.push({
            specifier: m[3],
            name: part[1],
            from: m.index,
            to: m.index + m[0].length,
          });
      }
  // Two sources for one name would make the target ambiguous.
  if (found.length !== 1) return;
  // Outside the import the name may only be called. A parameter, a declaration or an
  // assignment with the same name would make the assertion call something else.
  const bare = codeOnly(text, kinds, false);
  const name = entry.replace(/[$]/g, '\\$&');
  for (const m of bare.matchAll(new RegExp('(?<![\\w$.])' + name + '(?![\\w$])', 'g'))) {
    if (m.index >= found[0].from && m.index < found[0].to) continue;
    if (
      !/^\s*\(/.test(bare.slice(m.index + entry.length)) ||
      /\bfunction\s*\*?\s*$/.test(bare.slice(0, m.index))
    )
      return;
  }
  return { specifier: found[0].specifier, name: found[0].name };
}
export function candidates(test: string, specifier: string, jsx: boolean) {
  const target = posix.normalize(posix.join(posix.dirname(test), specifier));
  if (target.startsWith('..')) return [];
  const ends = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', ...(jsx ? ['.tsx', '.jsx'] : [])];
  const out = [target];
  // TypeScript sources are commonly imported with the extension of their output.
  const swap = /^(.*)\.([cm]?)js$/.exec(target);
  if (swap) out.push(swap[1] + '.' + swap[2] + 'ts');
  if (jsx && /\.jsx?$/.test(target)) out.push(target.replace(/\.jsx?$/, '.tsx'));
  for (const end of ends) out.push(target + end);
  for (const end of ends) out.push(target + '/index' + end);
  return out;
}
