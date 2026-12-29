import { createHash } from 'node:crypto';

// Sanitizing is separate from collection. A caller hands over the text it collected (a local
// check today, a CI log segment later) and the repository paths it may name. Nothing else of the
// text leaves this module: no messages, test titles, rule names, stack frames, values of strings
// or unknown paths. Free-form text is only ever hashed.
export type CheckFailureKind = 'code_defect' | 'environment' | 'checker_error' | 'unknown';
export type CheckTool =
  | 'tsc'
  | 'rustc'
  | 'cargo-test'
  | 'node-test'
  | 'vitest'
  | 'playwright'
  | 'eslint'
  | 'vite'
  | 'generic';
export type CheckFinding = {
  tool: CheckTool;
  path?: string;
  line?: number;
  column?: number;
  code?: string;
  // A title or a lint rule can carry any sentence. Only its hash leaves this module.
  testId?: string;
  ruleId?: string;
  expected?: string;
  actual?: string;
};
export type CheckDiagnosis = {
  stage: string;
  exit?: number;
  kind: CheckFailureKind;
  findings: CheckFinding[];
  omitted: number;
  truncated: boolean;
  // Present only for a code defect that a location or a test tells apart. Durations, absolute
  // path prefixes, columns, compared values, exit status and output order do not change it.
  id?: string;
  text: string;
};
export type CheckOutput = { stage: string; exit?: number; output: string; paths: string[] };
export const checkDiagnosisLimits = {
  input: 384 * 1024,
  lines: 8000,
  line: 1000,
  paths: 4000,
  findings: 8,
  text: 700,
};

const tokenSource =
  '\\b(?:TS\\d{4,5}|E\\d{4}|ERR_[A-Z0-9_]{2,50}|(?:Assertion|Syntax|Type|Reference|Range)Error)\\b';
const diagnosticToken = new RegExp(tokenSource);
const diagnosticTokens = new RegExp(tokenSource, 'g');
const exactToken = new RegExp('^' + tokenSource + '$');
// Keep file names out of the diagnostic identity. They can contain code-like strings.
export function diagnosticCodes(lines: string, changed: string[]) {
  if (!diagnosticToken.test(lines)) return [];
  for (const path of changed) {
    if (/TS\d|E\d|ERR_|(?:Assertion|Syntax|Type|Reference|Range)Error/.test(path))
      lines = lines.replaceAll(path, ' ');
  }
  return [...new Set(lines.match(diagnosticTokens) ?? [])].slice(0, 6);
}
export function diagnosticLocations(lines: string, changed: string[]) {
  const out: string[] = [];
  for (const path of changed) {
    if (!lines.includes(path)) continue;
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = lines.match(
      new RegExp(
        escaped + '(?::([1-9]\\d{0,5})|\\(([1-9]\\d{0,5}),\\d{1,5}\\)|", line ([1-9]\\d{0,5})\\b)',
      ),
    );
    const line = match?.[1] ?? match?.[2] ?? match?.[3];
    const item = line ? path + ':' + line : path;
    if (!out.includes(item)) out.push(item);
    if (out.length >= 6) break;
  }
  return out;
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const position = (value?: string) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n < 1e6 ? n : undefined;
};
const code = (value?: string) => (value && exactToken.test(value) ? value : undefined);
// A lint rule comes from outside a fixed list and hyphens can spell a sentence. It is hashed.
const rule = (value?: string) =>
  value && value.length <= 64 && /^(?:@[a-z\d-]+\/)?[a-z\d-]+(?:\/[a-z\d-]+)?$/.test(value)
    ? digest(value)
    : undefined;
// A file that may not be named still tells two failures apart. Its hash stays inside the
// identifier. A relative path is stable; of an absolute one only the last segments are.
const origins = new WeakMap<CheckFinding, string>();
function origin(raw: string, line?: number) {
  let value = raw
    .replaceAll('\\', '/')
    .replace(/^file:\/\//, '')
    .replace(/^(?:\.\/)+/, '');
  if (/^(?:\/|[A-Za-z]:\/)/.test(value)) value = value.split('/').slice(-3).join('/');
  return digest(value + ':' + (line ?? 0));
}
const label = (value: string, max: number) =>
  value
    .replace(/[^\p{L}\p{N} _.,:()'-]/gu, ' ')
    .replace(/[A-Za-z\d_-]{24,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
const untimed = (title: string) =>
  title
    .replace(/\s*\(\d+(?:\.\d+)?\s?m?s\)\s*$/, '')
    .replace(/\s+\d+(?:\.\d+)?\s?m?s$/, '')
    .replace(/\s+/g, ' ')
    .trim();
// Compared values may hold anything the candidate printed. Only bare literals pass as they are.
function scalar(value: string) {
  value = value.trim();
  if (/^(?:-?\d[\d_.]{0,23}(?:e[+-]?\d{1,3})?n?|true|false|null|undefined|NaN)$/.test(value))
    return value;
  if (/^['"`]/.test(value)) return 'string(' + Math.max(0, value.length - 2) + ')';
  return value.startsWith('{') ? 'object' : value.startsWith('[') ? 'array' : 'value';
}

const environment = [
  /\b(?:ENOSPC|ENOMEM|EMFILE|ENFILE|EROFS|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/,
  /No space left on device|Read-only file system|JavaScript heap out of memory|Cannot allocate memory/,
  /^Killed$|^sh: \d+: [\w./-]+: not found$|: command not found$/,
  /^npm (?:ERR!|error) (?:network|code E(?:404|TARGET|INTEGRITY|NOENT|AI_AGAIN|NOTFOUND))\b/,
  /failed to download|failed to get `[^`]+` as a dependency|no matching package named|Could not resolve host|linker `[^`]+` not found/,
  /Executable doesn't exist at|browserType\.launch:|Host system is missing dependencies/,
];
const checker = [
  /Oops! Something went wrong|ESLint couldn't find|Could not find config file|No files matching the pattern|^Invalid option '/,
  /No test files found|Startup Error|failed to load config from|^Error: No tests found/,
  /^Could not find '|: bad option: |could not find `Cargo\.toml`|^error: no such command|internal compiler error/,
  /^npm (?:ERR!|error) [Mm]issing script/,
];
// Lines that carry a test title. A title naming an error is not a sign of that error.
const titled =
  /^(?:(?:not )?ok \d+\b|# Subtest: |[✔✖✗×✓✘√▶❯] |FAIL\s|\d+\) .*› |\[[^\]]{1,40}\] › |test \S.* \.\.\. |---- .+ ----$|thread ')/;
const skippedFailures = new Set(['subtestsFailed', 'cancelledByParent']);
type Pending = CheckFinding & {
  test?: string;
  raw?: string;
  rawLine?: number;
  failureType?: string;
  open?: boolean;
  located?: boolean;
};

function parse(output: string, paths: string[]) {
  const allowed = paths.filter((p) => p.length <= 200 && /^[\p{L}\p{N} _.@+()[\]/-]+$/u.test(p));
  const known = new Set(allowed);
  // Tools print absolute or prefixed paths. The longest allowed suffix names the file.
  const allow = (raw?: string) => {
    if (!raw) return;
    const value = raw.replaceAll('\\', '/').replace(/^(?:file:\/\/)?(?:\.\/)+/, '');
    if (known.has(value)) return value;
    let best: string | undefined;
    for (const p of allowed)
      if (value.endsWith('/' + p) && p.length > (best?.length ?? 0)) best = p;
    return best;
  };
  const findings: CheckFinding[] = [];
  const seen = new Set<string>();
  const push = (f: Pending) => {
    if (f.failureType && skippedFailures.has(f.failureType)) return;
    const item: CheckFinding = { tool: f.tool };
    if (f.path) item.path = f.path;
    if (f.path && f.line) item.line = f.line;
    if (item.line && f.column) item.column = f.column;
    if (f.code) item.code = f.code;
    if (f.ruleId) item.ruleId = f.ruleId;
    const title = f.test && untimed(f.test);
    if (title) item.testId = digest(title);
    const where = !f.path && f.raw ? origin(f.raw, f.rawLine) : undefined;
    if (f.expected !== undefined && f.actual !== undefined) {
      item.expected = scalar(f.expected);
      item.actual = scalar(f.actual);
    }
    if (!item.path && !item.code && !item.ruleId && !item.testId) return;
    const key = [item.tool, item.path, item.line, item.code, item.ruleId, item.testId, where].join(
      '|',
    );
    if (seen.has(key)) return;
    seen.add(key);
    if (where) origins.set(item, where);
    findings.push(item);
  };
  let pending: Pending | undefined;
  const flush = () => {
    if (pending) push(pending);
    pending = undefined;
  };
  const at = (f: Pending, m: RegExpMatchArray, i: number) => {
    f.path = allow(m[i]);
    f.raw = m[i];
    f.line = f.rawLine = position(m[i + 1]);
    f.column = position(m[i + 2]);
    f.located = true;
    return f;
  };
  let env = false,
    broken = false,
    lintFile: string | undefined,
    esbuild = false,
    received: 'expected' | 'actual' | undefined;
  for (const raw of output.split(/\r?\n|\r/).slice(0, checkDiagnosisLimits.lines)) {
    const line = raw.slice(0, checkDiagnosisLimits.line);
    const t = line.trim();
    if (!t) {
      lintFile = undefined;
      continue;
    }
    if (!titled.test(t)) {
      if (environment.some((r) => r.test(t))) env = true;
      if (checker.some((r) => r.test(t))) broken = true;
    }
    let m: RegExpMatchArray | null;

    // TypeScript: `path(8,3): error TS2322: …` and the pretty `path:8:3 - error TS2322: …`.
    if ((m = t.match(/^(\S.*?)(?:\((\d+),(\d+)\)|:(\d+):(\d+)) ?(?:-|:) error (TS\d{4,5}):/))) {
      flush();
      push({
        tool: 'tsc',
        path: allow(m[1]),
        raw: m[1],
        rawLine: position(m[2] ?? m[4]),
        line: position(m[2] ?? m[4]),
        column: position(m[3] ?? m[5]),
        code: code(m[6]),
      });
      continue;
    }
    // Without a file the compiler rejected its own options or inputs.
    if (/^error TS\d{4,5}:/.test(t)) {
      broken = true;
      continue;
    }

    // Rust: `error[E0308]: …` followed by ` --> path:4:18`.
    // The same prefix opens the message of a TAP failure, which belongs to that test.
    if (!pending?.open && (m = t.match(/^error(?:\[(E\d{4})\])?: /))) {
      flush();
      if (!/^error: (?:could not compile|aborting due to|test failed|process didn't exit)/.test(t))
        pending = { tool: 'rustc', code: code(m[1]) };
      continue;
    }
    if (/^warning(?:\[|:)/.test(t)) {
      flush();
      continue;
    }
    if ((m = t.match(/^--> (.+?):(\d+):(\d+)$/))) {
      if (pending?.tool === 'rustc' && !pending.located) at(pending, m, 1);
      continue;
    }
    if ((m = t.match(/^thread '(.+?)'(?: \(\d+\))? panicked at (.+?):(\d+):(\d+):?$/))) {
      flush();
      pending = at({ tool: 'cargo-test', test: m[1] }, m, 2);
      continue;
    }
    if (pending?.tool === 'cargo-test' && (m = t.match(/^(left|right): (.+)$/))) {
      pending[m[1] === 'left' ? 'actual' : 'expected'] ??= m[2];
      continue;
    }

    // Node.js test runner, TAP: `not ok 1 - title` with an indented YAML block.
    if ((m = t.match(/^not ok \d+ - (.*?)(?: # (?:TODO|SKIP)\b.*)?$/i))) {
      flush();
      if (!/ # (?:TODO|SKIP)\b/i.test(t)) pending = { tool: 'node-test', test: m[1], open: true };
      continue;
    }
    if (/^ok \d+ /.test(t) || t === '...') {
      if (pending?.tool === 'node-test') flush();
      continue;
    }
    // The spec reporter lists each failure as `test at path:5:1` and `✖ title (1.2ms)`.
    if ((m = t.match(/^test at (.+?):(\d+):(\d+)$/))) {
      flush();
      pending = at({ tool: 'node-test' }, m, 1);
      continue;
    }
    if (pending?.tool === 'node-test') {
      if (!pending.open && pending.test === undefined && (m = t.match(/^[✖✗×] (.+)$/))) {
        pending.test = m[1];
        continue;
      }
      if ((m = t.match(/^location: '(.+?):(\d+):(\d+)'$/))) {
        if (!pending.located) at(pending, m, 1);
        continue;
      }
      if ((m = t.match(/^failureType: '(\w+)'$/))) {
        pending.failureType = m[1];
        continue;
      }
      if ((m = t.match(/^code: '(\w+)',?$/))) {
        pending.code ??= code(m[1]);
        continue;
      }
      if ((m = t.match(/^(expected|actual): (.+?),?$/))) {
        pending[m[1] as 'expected' | 'actual'] ??= m[2];
        continue;
      }
    }

    // Vitest: ` FAIL  path > suite > title`, an error name and ` ❯ path:6:20`.
    if ((m = t.match(/^FAIL\s+(\S+)(?: > (.+?)| \[ .+ \])?$/))) {
      flush();
      const path = allow(m[1]);
      pending = { tool: 'vitest', path, raw: m[1], test: m[2] };
      received = undefined;
      continue;
    }
    if (pending?.tool === 'vitest') {
      if ((m = t.match(/^❯ (\S+?):(\d+):(\d+)$/))) {
        const path = allow(m[1]);
        if (path && !pending.located && (!pending.path || pending.path === path)) at(pending, m, 1);
        continue;
      }
      if ((m = t.match(/^(\w+Error): /))) {
        pending.code ??= code(m[1]);
        continue;
      }
      if (t === '- Expected' || t === '+ Received') {
        received = t === '- Expected' ? 'expected' : 'actual';
        continue;
      }
      // Only a one-line pair is a value. Indented rows belong to a structural difference.
      if (received && (m = line.match(/^([-+]) (\S.*)$/))) {
        pending[m[1] === '-' ? 'expected' : 'actual'] ??= m[2];
        continue;
      }
    }

    // Playwright: `1) [chromium] › path:3:5 › suite › title ───`.
    if ((m = t.match(/^\d+\) (?:\[[^\]]{1,40}\] › )?(\S+?):(\d+):(\d+) › (.+?)(?: ─+)?$/))) {
      flush();
      pending = at({ tool: 'playwright', test: m[4] }, m, 1);
      continue;
    }
    if (pending?.tool === 'playwright' && (m = t.match(/^(Expected|Received)(?: \w+)?: (.+)$/))) {
      pending[m[1] === 'Expected' ? 'expected' : 'actual'] ??= m[2];
      continue;
    }

    // ESLint stylish: a path on its own line, then `  3:7  error  message  rule-id`.
    if (line === t && !t.includes(' ') && /[\\/.]/.test(t) && !/[:()]/.test(t.slice(2))) {
      lintFile = t;
      continue;
    }
    if (
      lintFile !== undefined &&
      (m = line.match(/^\s+(\d+):(\d+)\s+error\s+.*?(?:\s{2,}(\S+))?$/))
    ) {
      flush();
      push({
        tool: 'eslint',
        path: allow(lintFile),
        raw: lintFile,
        rawLine: position(m[1]),
        line: position(m[1]),
        column: position(m[2]),
        ruleId: rule(m[3]),
      });
      continue;
    }
    if ((m = t.match(/^(\S.*?):(\d+):(\d+): .* \[Error\/([^\]\s]+)\]$/))) {
      flush();
      push({ ...at({ tool: 'eslint' }, m, 1), ruleId: rule(m[4]) });
      continue;
    }

    // Vite with Rolldown, Rollup or esbuild: `╭─[ path:1:18 ]`, `file: path:3:10`,
    // `path:3:10: ERROR: …`, and `✘ [ERROR]` followed by `path:3:10:`.
    if (/^✘ \[ERROR\]/.test(t)) {
      esbuild = true;
      continue;
    }
    if (
      (m = t.match(/^╭─\[ (.+?):(\d+):(\d+) \]$/)) ||
      (m = t.match(/^file: (.+?):(\d+):(\d+)$/)) ||
      (m = t.match(/^(\S.*?):(\d+):(\d+): ERROR: /)) ||
      (esbuild && (m = t.match(/^(\S+?):(\d+):(\d+):$/)))
    ) {
      flush();
      esbuild = false;
      const found = at({ tool: 'vite' }, m, 1);
      if (found.path) push(found);
    }
  }
  flush();
  return { findings, env, broken };
}

// Evidence that names a defect: a code, a rule, a test, or a line a supported tool reported.
const specific = (f: CheckFinding) =>
  !!f.code || !!f.ruleId || !!f.testId || (f.tool !== 'generic' && !!f.path && !!f.line);
// A bare code is the same in every file. Only a location or a test tells two failures apart.
const distinct = (f: CheckFinding) => !!f.path || !!f.testId || origins.has(f);
const identity = (f: CheckFinding) => [
  f.tool,
  f.path ?? '',
  f.line ?? 0,
  f.code ?? '',
  f.ruleId ?? '',
  f.testId ?? '',
  origins.get(f) ?? '',
];
const order = (f: CheckFinding) =>
  identity(f)
    .map((v) => (typeof v === 'number' ? String(v).padStart(7, '0') : v))
    .join('\0');
const hints: Partial<Record<CheckFailureKind, string>> = {
  environment:
    '검사 환경 문제로 보이는 신호가 있습니다. 후보 변경으로 해결할 수 없으면 needs_human으로 보류하세요.',
  checker_error:
    '검사 도구의 설정 또는 실행 오류로 보입니다. 후보 변경으로 해결할 수 없으면 needs_human으로 보류하세요.',
};
function render(d: Omit<CheckDiagnosis, 'text'>) {
  const head = [d.stage, d.exit ? 'exit ' + d.exit : 'timeout/runner'].join(' ');
  // A bare status keeps its earlier wording. It tells nothing about the defect.
  if (d.kind === 'unknown' && !d.findings.length) return head;
  let text = head + ' ' + d.kind;
  let shown = 0;
  for (const f of d.findings) {
    const where = f.path && [f.path, f.line, f.line && f.column].filter(Boolean).join(':');
    const item = [
      f.tool === 'generic' ? '' : f.tool,
      where,
      f.code,
      f.ruleId ? 'rule#' + f.ruleId.slice(0, 8) : '',
      f.testId ? 'test#' + f.testId.slice(0, 8) : '',
      f.expected !== undefined ? 'expected ' + f.expected + ' actual ' + f.actual : '',
    ]
      .filter(Boolean)
      .join(' ');
    const next = text + (shown ? '; ' : ': ') + item;
    if (next.length > checkDiagnosisLimits.text - 120) break;
    text = next;
    shown++;
  }
  const rest = d.findings.length - shown + d.omitted;
  if (rest) text += ' (+' + rest + ')';
  const hint = hints[d.kind];
  return hint ? text + ' · ' + hint : text;
}

export function diagnoseCheck(input: CheckOutput): CheckDiagnosis {
  const stage = label(String(input.stage), 60) || 'check';
  const exit =
    Number.isSafeInteger(input.exit) && input.exit! > 0 && input.exit! < 256
      ? input.exit
      : undefined;
  const { input: max } = checkDiagnosisLimits;
  const source = typeof input.output === 'string' ? input.output : '';
  const truncated = source.length > max;
  // Compilers report first and test runners summarize last. Keep both ends of a long output.
  const bounded = (truncated ? source.slice(0, max / 2) + '\n' + source.slice(-max / 2) : source)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const paths = Array.isArray(input.paths)
    ? input.paths.filter((p) => typeof p === 'string').slice(0, checkDiagnosisLimits.paths)
    : [];
  const parsed = parse(bounded, paths);
  let all = parsed.findings;
  // Formats without a parser keep the earlier evidence: known codes and changed-file locations.
  if (!all.some(specific)) {
    const located = new Set(all.map((f) => f.path));
    all = [
      ...all,
      ...diagnosticLocations(bounded, paths)
        .map((item) => {
          const m = item.match(/^(.*?)(?::(\d+))?$/)!;
          return { tool: 'generic' as const, path: m[1], line: position(m[2]) };
        })
        .filter((f) => !located.has(f.path)),
      ...diagnosticCodes(bounded, paths).map((value) => ({
        tool: 'generic' as const,
        code: value,
      })),
    ];
  }
  // A signal above 128 means the process was killed, which no edit explains on its own.
  const kind: CheckFailureKind =
    parsed.env || (exit !== undefined && exit > 128)
      ? 'environment'
      : parsed.findings.some(specific)
        ? 'code_defect'
        : parsed.broken
          ? 'checker_error'
          : all.some(specific)
            ? 'code_defect'
            : 'unknown';
  const sorted = [...all].sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
  const findings = sorted.slice(0, checkDiagnosisLimits.findings);
  const id =
    kind === 'code_defect' && findings.some(distinct)
      ? digest(JSON.stringify([stage, findings.map(identity), sorted.length]))
      : undefined;
  const base = { stage, exit, kind, findings, omitted: sorted.length - findings.length, truncated };
  return { ...base, id, text: render(base) };
}
