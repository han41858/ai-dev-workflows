import { readFileSync, statSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, basename } from 'node:path';
import { allowed, hash, safePath, type Policy } from './policy.ts';

// Only literal invocations are described. Never run config code or echo arbitrary shell text.
function prettierCommand(s: string) {
  const m =
    /^(?:npx |\.\/node_modules\/\.bin\/)?prettier ((?:--(?:write|check|print-width(?:=| )[1-9]\d{0,4}|config(?:=| )[a-zA-Z0-9._/-]+) )+)"\$@"$/.exec(
      s,
    );
  if (!m) return;
  const flags = m[1].trim().replaceAll('=', ' ').split(' ');
  const options = flags.filter((x) => x.startsWith('--'));
  if (
    new Set(options).size !== options.length ||
    flags.includes('--write') === flags.includes('--check')
  )
    return;
  const arg = (name: string) => (flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined);
  return {
    tool: flags.includes('--write') ? 'prettier --write' : 'prettier --check',
    width: Number(arg('--print-width')),
    config: arg('--config'),
  };
}
const valid = (v: unknown): v is number =>
  Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= 99999;

function widthFor(config: any, file: string) {
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    config.plugins ||
    config.parser
  )
    return;
  let width = config.printWidth;
  if (config.overrides !== undefined) {
    if (!Array.isArray(config.overrides) || config.overrides.length > 32) return;
    for (const rule of config.overrides) {
      if (
        typeof rule?.files !== 'string' ||
        rule.excludeFiles !== undefined ||
        !rule.options ||
        typeof rule.options !== 'object' ||
        rule.options.plugins ||
        rule.options.parser
      )
        return;
      const glob = rule.files;
      if (
        !/^(?:\*\*\/)?(?:[\w-]+\/)*(?:\*|[\w-]+)\.[\w-]+$/.test(glob) ||
        file.split('/').some((v) => v.startsWith('.'))
      )
        return;
      if (
        matchesGlob(glob.includes('/') ? file : basename(file), glob) &&
        Object.hasOwn(rule.options, 'printWidth')
      )
        width = rule.options.printWidth;
    }
  }
  return valid(width) ? width : undefined;
}
type Entry = {
  id: string;
  targeted?: boolean;
  printWidth: number | null;
  source: 'command' | 'json' | 'unknown';
};
export type FormatRun = { total: number; skipped?: boolean; files: Entry[] };
export function formatRun(
  dir: string,
  paths: string[],
  all: ReadonlyMap<string, unknown>,
  c: Policy,
  previous: string[] = [],
): FormatRun {
  const cmd = prettierCommand(c.format.command);
  const cache = new Map<string, unknown>();
  function configAt(path: string) {
    if (!safePath(path) || !all.has(path)) return;
    if (!allowed(path, c) && !c.reviewReadOnly?.includes(path)) return;
    if (!cache.has(path)) {
      const name = join(dir, path);
      if (statSync(name).size > 32768) return;
      cache.set(path, JSON.parse(readFileSync(name, 'utf8')));
    }
    return cache.get(path);
  }
  function resolve(file: string) {
    if (!cmd) return;
    if (valid(cmd.width)) return { printWidth: cmd.width, source: 'command' as const };
    let path = cmd.config;
    if (!path) {
      for (let d = dirname(file); ; d = dirname(d)) {
        const candidates = [
          'package.json',
          'package.yaml',
          '.prettierrc',
          '.prettierrc.json',
          '.prettierrc.yaml',
          '.prettierrc.yml',
          '.prettierrc.json5',
          '.prettierrc.toml',
          ...['js', 'ts', 'cjs', 'mjs', 'cts', 'mts'].flatMap((ext) => [
            '.prettierrc.' + ext,
            'prettier.config.' + ext,
          ]),
        ]
          .map((p) => join(d, p))
          .filter((p) => {
            if (!all.has(p)) return false;
            if (basename(p) !== 'package.json') return true;
            const pkg = configAt(p);
            if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return true;
            return Object.hasOwn(pkg, 'prettier');
          });
        if (candidates.length) {
          if (candidates.length !== 1) return;
          path = candidates[0];
          break;
        }
        if (d === '.') return;
      }
    }
    const name = basename(path);
    if (!['.prettierrc', 'package.json'].includes(name) && !path.endsWith('.json')) return;
    const rel = relative(dirname(path), file);
    if (rel.startsWith('../')) return;
    const data = configAt(path);
    const pkg = name === 'package.json' && !cmd.config;
    if (pkg) {
      if (!data || typeof data !== 'object' || !('prettier' in data)) return;
      return fromJson(data.prettier, rel);
    }
    return fromJson(data, rel);
  }
  function fromJson(config: unknown, rel: string) {
    const printWidth = widthFor(config, rel);
    if (printWidth) return { printWidth, source: 'json' as const };
  }
  const targets = new Set(paths);
  const current = [...new Set([...paths, ...previous])].filter((path) => all.has(path));
  return {
    total: current.length,
    skipped: paths.length === 0,
    files: current.slice(0, 32).map((path) => {
      const entry = { id: hash(path), targeted: targets.has(path) };
      try {
        const width = resolve(path);
        if (width) return { ...entry, ...width };
      } catch {
        /* Unknown settings cannot decide a review. */
      }
      return { ...entry, printWidth: null, source: 'unknown' };
    }),
  };
}
export const formatGuide =
  'candidateValidation.format은 해당 base와 head 검증에서 실행한 포맷 단계입니다. targeted는 이번 명령에 전달한 경로인지 표시하며 개별 파일 처리 성공을 보증하지 않습니다. command는 정책에 등록된 정형 명령을 식별한 값입니다. 프로젝트 스크립트의 내부 도구와 ESLint·rustfmt의 적용 규칙은 이 정보로 판단하지 마세요. printWidth는 설정상 권장 폭이며 ignored가 null이면 파일 제외 여부와 실제 적용은 미확인입니다. 미확인 설정은 80자 등 임의의 기본값으로 가정하지 마세요. 서식 차단에는 실제 적용 규칙과 위반 근거가 필요합니다. 선호는 권고로 남기고 기능 결함과 별도 명시 규칙 위반은 독립적으로 검사하세요.';
// Identify the outer command only. A wrapper's implementation or tool rules are unknown.
function formatCommand(command: string) {
  const prettier = prettierCommand(command);
  if (prettier) return prettier.tool;
  const linter = /^(?:npx |\.\/node_modules\/\.bin\/)?eslint( --fix)? "\$@"$/.exec(command);
  if (linter) return linter[1] ? 'eslint --fix' : 'eslint';
  const rust = /^rustfmt( --check)? "\$@"$/.exec(command);
  if (rust) return rust[1] ? 'rustfmt --check' : 'rustfmt';
  const script = /^npm run ((?:fmt|format)(?:[:_-][a-z0-9_-]{1,24})?) -- "\$@"$/.exec(command);
  if (script) return 'npm run ' + script[1];
  if (/^node (?:\.\/)?(?:scripts\/)?(?:format|fmt)\.(?:mjs|cjs|js|ts) "\$@"$/.test(command))
    return 'node project format script';
  return null;
}
export function describeFormat(c: Policy, run: FormatRun | undefined, paths: string[]) {
  const names = new Map(paths.map((p) => [hash(p), p]));
  const files =
    run?.files.flatMap(({ id, ...info }) =>
      names.has(id) ? [{ path: names.get(id), ...info, ignored: null }] : [],
    ) ?? [];
  return {
    name: c.format.name,
    command: formatCommand(c.format.command),
    result: !run ? 'unknown' : run.skipped || !run.total ? 'skipped' : 'passed',
    files,
    omitted: run ? paths.length - files.length : undefined,
  };
}
