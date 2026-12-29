import { boundaryReason } from './boundary-reasons.ts';
import { formatRun, type FormatRun } from './format-proof.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  existingOnly,
  requireEditable,
  allowed,
  Halt,
  isSha,
  requireThat,
  safePath,
  type Policy,
  type Stage,
} from './policy.ts';

export type Edit = { path: string; before: string | null; after: string | null };
export type Changes = Map<string, string | null>;
const files = (d: string) =>
  fs
    .readdirSync(d, { recursive: true, withFileTypes: true })
    .filter((x) => !x.isDirectory())
    .map((x) => {
      requireThat(x.isFile(), 'unsafe_file', '일반 파일만 검사할 수 있습니다.');
      return join(x.parentPath, x.name).slice(d.length + 1);
    });
const read = (d: string, p: string) =>
  new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(join(d, p)));
// Text for a lookup only. Binary or undecodable content is withheld instead of failing the turn.
function plain(d: string, p: string) {
  try {
    const text = read(d, p);
    if (!text.includes('\0')) return text;
  } catch {}
}
export function edit(d: string, edits: Edit[], c: Policy): Changes {
  const result: Changes = new Map(),
    errors: string[] = [];
  requireThat(
    edits.length > 0 && edits.length <= c.limits.edits,
    'edit_count',
    '편집 개수를 확인하세요.',
  );
  const blocked = new Set<string>();
  for (const [i, { path: p, before, after }] of edits.entries()) {
    requireEditable(p, c);
    requireThat(
      !existingOnly(p, c) || (before !== null && after !== null),
      'existing_only',
      '기존 파일 내용만 수정할 수 있습니다.',
    );
    if (blocked.has(p)) continue;
    const path = join(d, p);
    let current;
    try {
      for (let a = path; a !== d; a = dirname(a)) {
        const attr = fs.lstatSync(a, { throwIfNoEntry: false });
        requireThat(
          !attr || (!attr.isSymbolicLink() && (a === path ? attr.isFile() : attr.isDirectory())),
          'unsafe_file',
          '경로 형식을 확인하세요.',
        );
      }
      current = result.has(p) ? result.get(p) : fs.existsSync(path) ? read(d, p) : null;
    } catch {
      throw new Halt('unsafe_file', 'UTF-8 일반 파일과 안전한 경로만 편집할 수 있습니다.');
    }
    requireThat(
      !after?.includes('\0') && !current?.includes('\0'),
      'binary',
      '바이너리 편집은 지원하지 않습니다.',
    );
    if (before === null && current === null && after !== null) result.set(p, after);
    else if (
      before &&
      current != null &&
      current.indexOf(before) >= 0 &&
      current.indexOf(before) === current.lastIndexOf(before) &&
      (after !== null || before === current)
    )
      result.set(p, after === null ? null : current.replace(before, () => after));
    else {
      blocked.add(p);
      errors.push(p + ' 편집 ' + (i + 1) + ' 원문 누락·중복 또는 부분 삭제');
    }
  }
  if (errors.length) throw new Halt('anchor', errors.join('\n'));
  return result;
}

function apply(dir: string, changes: Changes) {
  for (const [path, value] of changes) {
    const full = join(dir, path);
    if (value === null) fs.rmSync(full, { force: true });
    else {
      fs.mkdirSync(dirname(full), { recursive: true });
      fs.writeFileSync(full, value);
    }
  }
}
function segment(s: string, n: number, count?: number | null) {
  const length = count ?? 150;
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(length) || length < 1 || length > 150)
    throw new RangeError('조회 범위를 확인하세요.');
  const lines = s.split('\n'),
    offset = n < 0 ? Math.max(0, lines.length + n) : Math.max(0, n - 1);
  return lines
    .slice(offset, offset + length)
    .map((x, i) => String(i + offset + 1) + ' ' + x)
    .join('\n')
    .slice(0, 24000);
}
export function explorer(
  dir: string,
  policy: Policy,
  diff: string,
  review?: { work: Snapshot; head: string; revisionDiff?: string },
  development = false,
) {
  // A filename allowlist for writes must not hide dependencies from the reviewer.
  // The development-only registration must not shrink what a reviewer already browses.
  const readPolicy = {
    ...policy,
    developmentReadOnly: undefined,
    edits: { ...policy.edits, patterns: undefined },
  };
  const all = files(dir);
  const browse = all.filter((p) => allowed(p, readPolicy) || p === 'AGENTS.md');
  // files() admits regular files only, so a registered path is never a link or reached through one.
  const readOnly = development
    ? all.filter((p) => policy.developmentReadOnly?.includes(p) && !browse.includes(p))
    : [];
  const paths = [...browse, ...readOnly].sort();
  return (
    name: string,
    {
      path,
      line,
      query,
      offset,
      count,
    }: { count?: number | null; path: string; line: number; query: string; offset: number },
  ) => {
    if (name === 'read_diff') return segment(diff, line, count);
    if (name === 'read_revision_diff')
      return review?.revisionDiff === undefined
        ? '조회할 수 없습니다.'
        : segment(review.revisionDiff, line, count);
    if (name === 'read_file') {
      if (readOnly.includes(path)) {
        const text = plain(dir, path);
        return text === undefined ? '조회할 수 없습니다.' : segment(text, line, count);
      }
      if (paths.includes(path)) return segment(read(dir, path), line, count);
      if (review && policy.reviewReadOnly?.includes(path)) {
        const text = review.work.reviewText(review.head, path);
        if (text !== undefined) return segment(text, line, count);
      }
      return '조회할 수 없습니다.';
    }
    const hits: string[] = [];
    for (const p of paths) {
      if (name === 'list_files') {
        if (
          p.toLowerCase().includes(query.toLowerCase()) &&
          (!readOnly.includes(p) || plain(dir, p) !== undefined)
        )
          hits.push(p);
      } else {
        try {
          const source = read(dir, p);
          if (source.includes('\0')) continue;
          for (const [i, row] of source.split('\n').entries()) {
            if (row.includes(query)) hits.push(p + ':' + (i + 1) + ' ' + row.slice(0, 300));
            if (hits.length >= offset + 80) break;
          }
        } catch {
          continue;
        }
      }
      if (hits.length >= offset + 80) break;
    }
    return hits
      .slice(offset, offset + 80)
      .join('\n')
      .slice(0, 24000);
  };
}

function pullPrivateGhcr(image: string, token: string) {
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 10000 });
    return;
  } catch {}
  const config = fs.mkdtempSync(join(tmpdir(), 'ai-ghcr-'));
  try {
    const auth = Buffer.from('x-access-token:' + token).toString('base64');
    fs.writeFileSync(
      join(config, 'config.json'),
      JSON.stringify({ auths: { 'ghcr.io': { auth } } }),
      {
        mode: 0o600,
      },
    );
    execFileSync('docker', ['--config', config, 'pull', image], {
      stdio: 'ignore',
      timeout: 180000,
    });
  } catch {
    throw new Halt('validation_unavailable', 'GHCR 검사 이미지와 읽기 권한을 확인하세요.');
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
}

const diagnosticToken =
  /\b(?:TS\d{4,5}|E\d{4}|ERR_[A-Z0-9_]{2,50}|(?:Assertion|Syntax|Type|Reference|Range)Error)\b/;
const diagnosticTokens =
  /\b(?:TS\d{4,5}|E\d{4}|ERR_[A-Z0-9_]{2,50}|(?:Assertion|Syntax|Type|Reference|Range)Error)\b/g;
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

// Only the private staging copy is writable. No host environment variables are forwarded.
export function docker(
  dir: string,
  image: string,
  step: Stage,
  changed: string[],
  format = false,
  probe = false,
) {
  const token = process.env.AI_PRIVATE_GHCR_TOKEN;
  const privateGhcr = Boolean(token && image.startsWith('ghcr.io/'));
  if (token && privateGhcr) pullPrivateGhcr(image, token);
  const name = 'ai-check-' + crypto.randomUUID();
  const start = Date.now();
  try {
    const output = execFileSync(
      'docker',
      [
        'run',
        ...(privateGhcr ? ['--pull=never'] : []),
        '--rm',
        '--name',
        name,
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit',
        '384',
        '--cpus',
        '2',
        '--memory',
        '3g',
        '--user',
        String(process.getuid!()) + ':' + String(process.getgid!()),
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,size=1g',
        '-e',
        'HOME=/tmp',
        '-e',
        'CI=true',
        '--mount',
        'type=bind,source=' + dir + ',target=/candidate' + (format ? '' : ',readonly'),
        '--workdir',
        '/candidate',
        '--entrypoint',
        '/bin/sh',
        image,
        '-ec',
        (format ? '' : 'cp -R . /tmp/project && cd /tmp/project\n') + step.command,
        'ai-validation',
        ...changed,
      ],
      {
        timeout: step.timeoutSeconds * 1000,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    const probed: { observed?: unknown; refused?: ProbeRefusal } = probe
      ? parseObservation(output)
      : {};
    return { ok: true, ms: Date.now() - start, diagnosis: '', bytes: output.length, ...probed };
  } catch (error) {
    const fail = error as {
      status?: number | null;
      stderr?: Buffer;
      stdout?: Buffer;
      code?: string;
    };
    // Docker may exit with a numeric status after Node sends SIGTERM on timeout.
    const timedOut = fail.code === 'ETIMEDOUT';
    if (timedOut || !fail.status)
      try {
        execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 10000 });
      } catch {}
    if (timedOut || !fail.status || [125, 126, 127].includes(fail.status))
      throw new Halt(
        timedOut ? 'validation_timeout' : 'validation_unavailable',
        step.name + ' 검사 환경 또는 제한 시간을 확인하세요.',
      );
    const lines = String(fail.stdout) + '\n' + String(fail.stderr);
    // Never publish raw runner output. Only include changed paths and known diagnostic codes.
    const codes = diagnosticCodes(lines, changed);
    const locations = diagnosticLocations(lines, changed);
    return {
      ok: false,
      ms: Date.now() - start,
      hasDiagnosticCode: codes.length > 0,
      diagnosis: [
        step.name,
        fail.status ? 'exit ' + fail.status : 'timeout/runner',
        ...locations,
        ...codes,
      ].join(' '),
    };
  }
}
function fingerprint(path: string) {
  const a = fs.lstatSync(path);
  return createHash('sha256').update(fs.readFileSync(path)).update(String(a.mode)).digest('hex');
}
export type Runner = typeof docker;

function checkFailure(name: string, result: ReturnType<Runner>) {
  return Object.assign(new Halt('check_' + name, result.diagnosis), {
    hasDiagnosticCode: result.hasDiagnosticCode === true,
  });
}
export function validate(
  dir: string,
  changes: Changes,
  c: Policy,
  runner: Runner = docker,
  baseDir = dir,
  onFormat?: (run: FormatRun) => void,
  previous: string[] = [],
  replay?: (candidate: string) => void,
) {
  for (const [path, value] of changes) {
    requireEditable(path, c);
    if (existingOnly(path, c))
      requireThat(
        value !== null && fs.lstatSync(join(baseDir, path), { throwIfNoEntry: false })?.isFile(),
        'existing_only',
        '기준 커밋의 일반 파일만 수정할 수 있습니다.',
      );
  }
  const candidate = fs.mkdtempSync(join(tmpdir(), 'ai-candidate-'));
  try {
    fs.cpSync(dir, candidate, { recursive: true });
    apply(candidate, changes);
    const changed = [...changes].filter(([, v]) => v !== null).map(([p]) => p);
    const fingerprints = new Map(files(candidate).map((p) => [p, fingerprint(join(candidate, p))]));
    const evidence = onFormat && formatRun(candidate, changed, fingerprints, c, previous);
    if (changed.length) {
      const check = runner(candidate, c.image, c.format, changed, true);
      if (!check.ok) throw checkFailure(c.format.name, check);
    }
    const paths = files(candidate);
    requireThat(
      paths.length === fingerprints.size &&
        paths.every(
          (p) =>
            fingerprints.has(p) &&
            (changed.includes(p) || fingerprint(join(candidate, p)) === fingerprints.get(p)),
        ),
      'format_scope',
      '포맷 결과가 변경 범위를 벗어났습니다.',
    );
    const final = new Map(changes);
    for (const p of changed) {
      if (existingOnly(p, c))
        requireThat(
          fs.statSync(join(candidate, p)).mode === fs.statSync(join(baseDir, p)).mode,
          'existing_only',
          '기존 파일 권한을 유지하세요.',
        );
      const data = read(candidate, p);
      requireThat(!data.includes('\0'), 'format_scope', '포맷 결과가 일반 텍스트가 아닙니다.');
      final.set(p, data);
    }
    for (const check of c.checks) {
      const result = runner(candidate, c.image, check, changed);
      if (result.ok) continue;
      const baseline = runner(baseDir, c.image, check, changed);
      if (!baseline.ok)
        throw new Halt('baseline_failed', check.name + ' 기준 검사도 실패했습니다.');
      throw checkFailure(check.name, result);
    }
    replay?.(candidate);
    if (evidence) onFormat!(evidence);
    return final;
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }
}

export class Snapshot {
  root = fs.mkdtempSync(join(tmpdir(), 'ai-source-'));
  dir = join(this.root, 'files');
  gitDir = join(this.root, 'repo.git');
  remote: string;
  auth: string;
  constructor(remote: string, token: string) {
    this.remote = remote;
    this.auth = token
      ? 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64')
      : '';
    fs.mkdirSync(this.dir);
  }
  initialize(base: string) {
    requireThat(isSha(base), 'missing_base', '기준 커밋을 확인하세요.');
    execFileSync('git', [
      'init',
      '--quiet',
      '--bare',
      '--object-format=' + (base.length === 64 ? 'sha256' : 'sha1'),
      this.gitDir,
    ]);
  }
  git(args: string[], input?: string, network = false) {
    try {
      return execFileSync('git', ['--git-dir=' + this.gitDir, '--work-tree=' + this.dir, ...args], {
        cwd: this.dir,
        encoding: 'utf8',
        input,
        timeout: 120000,
        maxBuffer: 80 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          PATH: process.env.PATH,
          LANG: 'C.UTF-8',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_AUTHOR_NAME: 'AI development',
          GIT_AUTHOR_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
          GIT_COMMITTER_NAME: 'AI development',
          GIT_COMMITTER_EMAIL: '41898282+github-actions[bot]@users.noreply.github.com',
          GIT_TERMINAL_PROMPT: '0',
          ...(network && this.auth
            ? {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'http.extraHeader',
                GIT_CONFIG_VALUE_0: this.auth,
              }
            : {}),
        },
      });
    } catch {
      throw new Halt('git_failed', 'Git 작업 결과와 작업 브랜치를 확인하세요.');
    }
  }
  // Read the immutable blob, never an untracked file or a symlink in the checkout.
  reviewText(head: string, path: string) {
    if (!isSha(head) || !safePath(path)) return;
    const entry = this.git(['ls-tree', '-z', head, '--', ':(literal)' + path]);
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(entry);
    if (!match || match[2] !== path) return;
    const text = this.git(['cat-file', 'blob', match[1]]);
    if (!/[\0\uFFFD]/.test(text)) return text;
  }
  fetch(ref: string) {
    this.git(['fetch', '--quiet', '--no-tags', this.remote, 'refs/heads/' + ref], undefined, true);
    return this.git(['rev-parse', 'FETCH_HEAD']).trim();
  }
  withBaseline<T>(base: string, fn: (dir: string) => T) {
    const dir = fs.mkdtempSync(join(this.root, 'baseline-'));
    const prior = this.git(['write-tree']).trim();
    try {
      this.checkTree(base);
      this.git(['read-tree', base]);
      this.git(['checkout-index', '--prefix=' + dir + '/', '--all']);
      return fn(dir);
    } finally {
      this.git(['read-tree', prior]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  checkTree(tree: string) {
    requireThat(isSha(tree), 'unknown_tree', '소스 기준이 없습니다.');
    const index = this.git(['ls-tree', '-rz', tree]);
    for (const entry of index.split('\0').filter(Boolean)) {
      const p = entry.slice(entry.indexOf('\t') + 1);
      requireThat(
        /^100(?:644|755) blob /.test(entry) && safePath(p),
        'unsafe_tree',
        '일반 파일 이외의 트리가 포함됐습니다.',
      );
    }
  }
  checkout(tree: string) {
    this.checkTree(tree);
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir);
    this.git(['read-tree', tree]);
    this.git(['checkout-index', '--all', '--force']);
  }
  mergeTree(head: string, base: string) {
    try {
      return this.git(['merge-tree', '--write-tree', head, base]).trim();
    } catch {
      throw new Halt('base_conflict', '기준 변경 충돌을 확인하세요.');
    }
  }
  tree(changes: Changes) {
    for (const [p, data] of changes) {
      if (data === null) this.git(['update-index', '--force-remove', '--', p]);
      else {
        const id = this.git(['hash-object', '-w', '--stdin'], data).trim();
        const mode = this.git(['ls-files', '--stage', '--', p]).startsWith('100755')
          ? '100755'
          : '100644';
        this.git(['update-index', '--add', '--cacheinfo', mode, id, p]);
      }
    }
    return this.git(['write-tree']).trim();
  }
  diff(base: string, tree: string) {
    return this.git(['diff', '--no-ext-diff', '--no-textconv', base, tree, '--']);
  }
  commit(tree: string, parents: string[], message: string) {
    return this.git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p])], message).trim();
  }
  checkPush(branch: string, sha: string) {
    this.git(
      ['push', '--dry-run', '--porcelain', this.remote, sha + ':refs/heads/' + branch],
      undefined,
      true,
    );
  }
  push(branch: string, head: string) {
    this.git(['push', '--porcelain', this.remote, head + ':refs/heads/' + branch], undefined, true);
  }
  dispose() {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

// Only JSON values cross this interface. Keep the expected result outside the container.
// A module that cannot be loaded or called here is reported by a fixed code, never by its message:
// the image, the syntax or a dependency may be unsupported without the candidate being wrong.
// In the default environment no package is installed, so a call that looked for one says nothing
// about the project: the function may have caught the failure and taken a path the project never
// takes. Such a call is refused whatever it returned. The approved environment is authoritative.
const harness = `
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import * as nodeModule from 'node:module';
const {path,entry,args,strict}=JSON.parse(readFileSync('.probe.json','utf8'));
let missing=false;
const local=/^(?:[.]{0,2}[/]|file:|node:|data:|#)/;
if(typeof nodeModule.registerHooks==='function')nodeModule.registerHooks({resolve(spec,context,next){
 try{return next(spec,context)}catch(e){if(!local.test(spec))missing=true;throw e}
}});
const write=process.stdout.write.bind(process.stdout);
const nonce=randomUUID();
const stringify=JSON.stringify;
const has=Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const codes={
 ERR_UNKNOWN_FILE_EXTENSION:'runtime_unsupported',
 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX:'unsupported_syntax',
 ERR_INVALID_TYPESCRIPT_SYNTAX:'invalid_syntax',
 ERR_MODULE_NOT_FOUND:'module_not_found',
 MODULE_NOT_FOUND:'module_not_found',
 ERR_UNSUPPORTED_DIR_IMPORT:'module_not_found',
 ERR_PACKAGE_PATH_NOT_EXPORTED:'module_not_found',
};
const refuse=(code)=>{write(nonce+'!'+code+nonce);process.exit(0)};
write(nonce+'\\n');
let fn;
try{
 fn=(await import(pathToFileURL(path).href))[entry];
}catch(e){
 const code=e&&typeof e.code==='string'&&has(codes,e.code)?codes[e.code]:undefined;
 refuse(code??(e instanceof SyntaxError?'invalid_syntax':'load_failed'));
}
if(typeof fn!=='function')refuse('entry_missing');
let result,threw=false;
try{result=await fn(...args)}catch{threw=true}
if(strict&&missing)refuse('module_not_found');
if(threw)refuse('entry_threw');
write(nonce+stringify(result,(_,v)=>{
 if(v===undefined||typeof v==='function'||typeof v==='symbol'||(typeof v==='number'&&!Number.isFinite(v)))throw Error();
 return v;
})+nonce);
`;
// Runs one test file with the built-in runner and reports only counts. A file that cannot be
// loaded is refused by the same fixed codes, so another runner's tests are never counted.
const witnessHarness = `
import {readFileSync} from 'node:fs';
import {run} from 'node:test';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import * as nodeModule from 'node:module';
const {path,specifier,module,sentinel,actual}=JSON.parse(readFileSync('.probe.json','utf8'));
const write=process.stdout.write.bind(process.stdout);
const exit=process.exit.bind(process);
const nonce=randomUUID();
const stringify=JSON.stringify;
const parse=JSON.parse;
const same=isDeepStrictEqual;
const has=Function.prototype.call.bind(Object.prototype.hasOwnProperty);
const codes={
 ERR_UNKNOWN_FILE_EXTENSION:'runtime_unsupported',
 ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX:'unsupported_syntax',
 ERR_INVALID_TYPESCRIPT_SYNTAX:'invalid_syntax',
 ERR_MODULE_NOT_FOUND:'module_not_found',
 MODULE_NOT_FOUND:'module_not_found',
 ERR_UNSUPPORTED_DIR_IMPORT:'module_not_found',
 ERR_PACKAGE_PATH_NOT_EXPORTED:'module_not_found',
};
const from=pathToFileURL(path).href,wanted=pathToFileURL(module).href;
let loaded=false,other=false;
if(typeof nodeModule.registerHooks==='function')nodeModule.registerHooks({resolve(spec,context,next){
 const found=next(spec,context);
 if(context.parentURL===from&&spec===specifier){if(found.url===wanted)loaded=true;else other=true}
 return found;
}});
write(nonce+'\\n');
let pass=0,fail=0,hit=0,refused;
const stream=run({files:[path],isolation:'none',concurrency:1});
stream.on('test:pass',(e)=>{if(e.details?.type!=='suite'&&e.skip===undefined&&e.todo===undefined)pass++});
stream.on('test:fail',(e)=>{
 const error=e.details?.error,code=error?.code;
 if(e.todo===undefined)fail++;
 if(typeof code==='string'&&has(codes,code))refused??=codes[code];
 if(sentinel===undefined||e.todo!==undefined)return;
 try{
  const cause=error?.cause,seen=cause?.matcherResult??cause;
  if(seen?.expected===sentinel&&same(parse(stringify(seen.actual)),actual))hit++;
 }catch{}
});
stream.on('data',()=>{});
stream.on('end',()=>{
 write(refused?nonce+'!'+refused+nonce:nonce+stringify({pass,fail,hit,loaded:loaded&&!other})+nonce);
 exit(0);
});
`;
// Why an isolated call produced no value. None of these alone shows a defect in the candidate.
export const probeRefusals = [
  'runtime_unsupported',
  'unsupported_syntax',
  'invalid_syntax',
  'module_not_found',
  'load_failed',
  'entry_missing',
  'entry_threw',
] as const;
export type ProbeRefusal = (typeof probeRefusals)[number];
export function parseObservation(
  output: Buffer,
): { observed: unknown } | { refused: ProbeRefusal } {
  const text = output.toString();
  const nonce = /^([0-9a-f-]{36})\n/.exec(text)?.[1];
  // Logs may precede the result. Nothing may follow it: the result ends the output with the marker.
  if (output.length > 16384 || !nonce || !text.endsWith(nonce)) throw Error();
  const framed = text.slice(0, -36);
  const at = framed.lastIndexOf(nonce);
  if (at < 37) throw Error();
  const value = framed.slice(at + 36);
  // JSON never starts with this mark, so a refusal cannot be read as a result.
  if (value.startsWith('!')) {
    const refused = probeRefusals.find((code) => code === value.slice(1));
    if (!refused) throw Error();
    return { refused };
  }
  return { observed: JSON.parse(value) };
}
// Without a runtime of its own the default Node may be unable to load a module that the
// project's approved environment can. A thrown exception or a missing export is not such a case.
const retried: readonly ProbeRefusal[] = [
  'runtime_unsupported',
  'unsupported_syntax',
  'invalid_syntax',
  'module_not_found',
  'load_failed',
];
export type ProbeEnvironment = 'node' | 'project';
// The engine writes both commands. Nothing from the model or the candidate selects a runner.
type ProbeJob = {
  // The stage name tells a call of the function from a run of an existing test.
  stage: 'boundary' | 'evidence';
  harness: string;
  input: Record<string, unknown>;
  // Engine-written files beside the copied sources, such as a changed copy of a test.
  replaced?: Record<string, string>;
};
function probeStage(c: Policy, environment: ProbeEnvironment, stage: ProbeJob['stage']) {
  const runtime = c.boundaryRuntime;
  return {
    name: environment === 'node' ? stage : stage + '-project',
    command:
      environment === 'node' || !runtime
        ? 'node --permission --allow-fs-read=/tmp/project .probe.mjs'
        : // A missing dependency directory is an environment failure, not an unresolved package.
          'test -d ' +
          runtime.modules +
          '/. && test -r ' +
          runtime.modules +
          ' && test -x ' +
          runtime.modules +
          ' && ln -s ' +
          runtime.modules +
          ' node_modules && exec node' +
          (runtime.import ? ' --import ' + runtime.import : '') +
          ' .probe.mjs',
    timeoutSeconds: Math.min(15, ...c.checks.map((x) => x.timeoutSeconds)),
  };
}
// Names a loader or Node itself discovers without being told. The candidate may add one anywhere.
export function discoveredConfig(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return (
    name.startsWith('.') ||
    /^(package|[jt]sconfig(?:[.-][^/]*)?)[.]json[c5]?$/.test(name) ||
    /[.]config[.][^./]+$/.test(name)
  );
}
const moduleSource = /[.]([cm]?[jt]s|[jt]sx)$/;
function observeIn(
  environment: ProbeEnvironment,
  dir: string,
  c: Policy,
  job: ProbeJob,
  runner: Runner,
) {
  const temp = fs.mkdtempSync(join(tmpdir(), 'ai-boundary-'));
  try {
    const project = environment === 'project';
    const extra = project ? (c.boundaryRuntime?.files ?? []) : [];
    const editable = files(dir).filter((p) => allowed(p, c) && !extra.includes(p));
    // The approved runner must resolve modules from approved files alone. A configuration the
    // candidate can edit would let it choose which implementation the check loads.
    if (project && editable.some(discoveredConfig)) throw { refused: 'config_unprotected' };
    // Without a file the policy names, the runner would fall back to defaults of its own.
    const present = files(dir);
    if (extra.some((p) => !present.includes(p))) throw { refused: 'config_missing' };
    const copied = project ? editable.filter((p) => moduleSource.test(p)) : editable;
    for (const p of [...copied, ...extra]) {
      fs.mkdirSync(dirname(join(temp, p)), { recursive: true });
      fs.copyFileSync(join(dir, p), join(temp, p));
    }
    // The dependency directory comes from the image, never from the candidate.
    if (fs.lstatSync(join(temp, 'node_modules'), { throwIfNoEntry: false })) throw Error();
    fs.writeFileSync(join(temp, '.probe.mjs'), job.harness, { flag: 'wx' });
    fs.writeFileSync(
      join(temp, '.probe.json'),
      JSON.stringify({ ...job.input, strict: !project }),
      { flag: 'wx' },
    );
    // A replacement keeps its path, so the file finds its fixtures and snapshots as before.
    for (const [p, text] of Object.entries(job.replaced ?? {})) {
      if (!fs.lstatSync(join(temp, p), { throwIfNoEntry: false })?.isFile()) throw Error();
      fs.writeFileSync(join(temp, p), text);
    }
    const digest = () =>
      JSON.stringify(
        files(temp)
          .sort()
          .map((p) => [p, fingerprint(join(temp, p))]),
      );
    const before = digest();
    const r = runner(temp, c.image, probeStage(c, environment, job.stage), [], false, true);
    if (digest() !== before) throw Error();
    // The approved runner itself did not start, for instance because the image lacks it.
    if (!r.ok) throw environment === 'project' ? { refused: 'environment_failed' } : Error();
    if ('refused' in r && probeRefusals.includes(r.refused as ProbeRefusal))
      throw { refused: r.refused };
    if (!('observed' in r) || r.observed === undefined) throw Error();
    return r.observed;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
export function observe(
  dir: string,
  c: Policy,
  path: string,
  entry: string,
  args: unknown[],
  runner: Runner = docker,
  trace: { environment?: ProbeEnvironment } = {},
) {
  return isolated(
    dir,
    c,
    { stage: 'boundary', harness, input: { path, entry, args } },
    runner,
    trace,
  );
}
// Runs one existing test file with the built-in runner. Besides the counts it reports whether
// the file resolved the named import to the given module, and with a replacement whether a test
// failed in an assertion that expected the replaced value and saw the declared one.
export type Witnessed = { path: string; specifier: string; module: string };
export function witness(
  dir: string,
  c: Policy,
  test: Witnessed,
  replaced: { text: string; sentinel: string; actual: unknown } | undefined,
  runner: Runner = docker,
  trace: { environment?: ProbeEnvironment } = {},
): { pass: number; fail: number; hit: number; loaded: boolean } {
  const counts = isolated(
    dir,
    c,
    {
      stage: 'evidence',
      harness: witnessHarness,
      input: replaced ? { ...test, sentinel: replaced.sentinel, actual: replaced.actual } : test,
      replaced: replaced && { [test.path]: replaced.text },
    },
    runner,
    trace,
  ) as { pass?: unknown; fail?: unknown; hit?: unknown; loaded?: unknown };
  const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!counts || !valid(counts.pass) || !valid(counts.fail))
    throw new Halt('validation_unavailable', '격리 경계 검사를 완료할 수 없습니다.');
  return {
    pass: counts.pass,
    fail: counts.fail,
    hit: valid(counts.hit) ? counts.hit : 0,
    loaded: counts.loaded === true,
  };
}
function isolated(
  dir: string,
  c: Policy,
  job: ProbeJob,
  runner: Runner,
  trace: { environment?: ProbeEnvironment },
) {
  let environment: ProbeEnvironment = 'node';
  try {
    trace.environment = environment;
    try {
      return observeIn(environment, dir, c, job, runner);
    } catch (e) {
      const refused = (e as { refused?: ProbeRefusal }).refused;
      if (!c.boundaryRuntime || !refused || !retried.includes(refused)) throw e;
    }
    trace.environment = environment = 'project';
    return observeIn(environment, dir, c, job, runner);
  } catch (e) {
    if (e instanceof Halt && e.code === 'validation_timeout')
      throw new Halt('validation_timeout', '경계 검사 시간 초과');
    const detail = (
      e as {
        refused?: ProbeRefusal | 'environment_failed' | 'config_unprotected' | 'config_missing';
      }
    ).refused;
    throw Object.assign(
      new Halt(
        'validation_unavailable',
        boundaryReason(detail) ??
          '격리 경계 검사를 완료할 수 없습니다. 검사 환경을 확인한 뒤 다시 실행하세요.',
      ),
      detail ? { detail, environment } : {},
    );
  }
}
