import { readFileSync, statSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, basename } from 'node:path';
import { allowed, hash, safePath, type Policy } from './policy.ts';

// Only literal invocations are described. Never run config code or echo arbitrary shell text.
function command(s: string) {
  const m =
    /^(?:\.\/node_modules\/\.bin\/)?prettier ((?:--(?:write|check|print-width(?:=| )[1-9]\d{0,4}|config(?:=| )[a-zA-Z0-9._/-]+) )+)"\$@"$/.exec(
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
type Entry = { id: string; printWidth: number | null; source: 'command' | 'json' | 'unknown' };
export type FormatRun = { total: number; files: Entry[] };
export function formatRun(
  dir: string,
  paths: string[],
  all: ReadonlyMap<string, unknown>,
  c: Policy,
): FormatRun {
  const cmd = command(c.format.command);
  const cache = new Map<string, unknown>();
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
          .filter((p) => all.has(p));
        if (candidates.length) {
          if (candidates.length !== 1) return;
          path = candidates[0];
          break;
        }
        if (d === '.') return;
      }
    }
    if (
      !safePath(path) ||
      !all.has(path) ||
      (!allowed(path, c) && !c.reviewReadOnly?.includes(path)) ||
      (!['.prettierrc', 'package.json'].includes(basename(path)) && !path.endsWith('.json'))
    )
      return;
    const rel = relative(dirname(path), file);
    if (rel.startsWith('../')) return;
    if (!cache.has(path)) {
      const name = join(dir, path);
      if (statSync(name).size > 32768) return;
      const data = JSON.parse(readFileSync(name, 'utf8'));
      cache.set(path, basename(path) === 'package.json' && !cmd.config ? data.prettier : data);
    }
    const printWidth = widthFor(cache.get(path), rel);
    if (printWidth) return { printWidth, source: 'json' as const };
  }
  return {
    total: paths.length,
    files: paths.slice(0, 32).map((path) => {
      const id = hash(path);
      try {
        const width = resolve(path);
        if (width) return { id, ...width };
      } catch {
        /* Unknown settings cannot decide a review. */
      }
      return { id, printWidth: null, source: 'unknown' };
    }),
  };
}
export const formatGuide =
  'candidateValidation.format은 해당 base와 head 검증에서 실행한 포맷 단계입니다. files의 경로만 이번 실행의 대상이며 printWidth는 권장 폭입니다. 미확인 설정은 80자 등 임의의 기본값으로 가정하지 마세요. 서식 차단에는 실제 적용 규칙과 위반 근거가 필요합니다. 선호는 권고로 남기고 기능 결함과 별도 명시 규칙 위반은 독립적으로 검사하세요.';
export function describeFormat(c: Policy, run: FormatRun | undefined, paths: string[]) {
  const names = new Map(paths.map((p) => [hash(p), p]));
  const files =
    run?.files.flatMap(({ id, ...info }) =>
      names.has(id) ? [{ path: names.get(id), ...info }] : [],
    ) ?? [];
  return {
    name: c.format.name,
    command: command(c.format.command)?.tool ?? null,
    result: !run ? 'unknown' : run.total ? 'passed' : 'skipped',
    files,
    omitted: run ? run.total - files.length : undefined,
  };
}
