import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { observe, witness } from '../src/workspace.ts';
import { boundaryGuideFor, exercise, verifyBoundaries } from '../src/boundary.ts';
import { parsePolicy } from '../src/policy.ts';
const summary = process.env.GITHUB_STEP_SUMMARY;
delete process.env.GITHUB_STEP_SUMMARY;
after(() => {
  if (summary !== undefined) process.env.GITHUB_STEP_SUMMARY = summary;
});
const docker = { skip: process.env.TEST_DOCKER !== '1' };
const modules = '/opt/deps/node_modules';
// A stand-in for an approved runner such as tsx: it resolves an alias and extensionless imports.
const packages = {
  'alias-loader/package.json': '{"name":"alias-loader","type":"module","exports":"./index.mjs"}',
  'alias-loader/index.mjs': `import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const paths = JSON.parse(readFileSync(root + '/tsconfig.json', 'utf8')).compilerOptions.paths;
registerHooks({
  resolve(specifier, context, next) {
    for (const [from, [to]] of Object.entries(paths)) {
      const prefix = from.replace(/\\*$/, '');
      if (!specifier.startsWith(prefix)) continue;
      const file = root + '/' + to.replace(/\\*$/, '') + specifier.slice(prefix.length);
      for (const end of ['', '.ts', '.js'])
        if (existsSync(file + end)) return next(pathToFileURL(file + end).href, context);
    }
    return next(specifier, context);
  },
});
`,
  'left-lib/package.json': '{"name":"left-lib","type":"module","exports":"./index.js"}',
  'left-lib/index.js': 'export const pad = (text, width) => String(text).padStart(width, "0");\n',
};
const sources = {
  'src/helper.ts': 'export const double = (n: number): number => n * 2;\n',
  'src/plain.ts': 'export const triple = (n: number): number => n * 3;\n',
  'src/aliased.ts': `import { double } from '@app/helper';
import { pad } from 'left-lib';
export const label = (n: number): string => pad(double(n), 4);
export const wrong = (n: number): string => pad(n, 4);
`,
  'src/absent.ts': "import { x } from 'not-installed';\nexport const use = (): unknown => x;\n",
  'src/dom.ts': 'export const title = (): string => document.title;\n',
  'src/net.ts': `export const reach = async (): Promise<string> => {
  try { await fetch('https://example.com'); return 'reached'; } catch { return 'blocked'; }
};
`,
  'src/secret.ts': `import { readdirSync } from 'node:fs';
export const env = (): string[] => Object.keys(process.env).filter((k) => /TOKEN|KEY|SECRET/i.test(k));
export const candidate = (): boolean => readdirSync('/').includes('candidate');
`,
  'tsconfig.json': '{"compilerOptions":{"paths":{"@app/*":["src/*"]}}}',
};
let image;
function approvedImage(base) {
  if (image) return image;
  const context = fs.mkdtempSync(join(tmpdir(), 'probe-image-'));
  try {
    for (const [path, text] of Object.entries(packages)) {
      fs.mkdirSync(join(context, 'node_modules', path, '..'), { recursive: true });
      fs.writeFileSync(join(context, 'node_modules', path), text);
    }
    // The image keeps these modes. Set them so a restrictive umask cannot hide the packages.
    for (const x of fs.readdirSync(context, { recursive: true, withFileTypes: true }))
      fs.chmodSync(join(x.parentPath, x.name), x.isDirectory() ? 0o755 : 0o644);
    fs.chmodSync(context, 0o755);
    fs.writeFileSync(
      join(context, 'Dockerfile'),
      'FROM ' + base + '\nCOPY node_modules ' + modules + '\n',
    );
    // Only local files are added. The build needs no network beyond the pinned base image.
    execFileSync(
      'docker',
      ['build', '--network', 'none', '-q', '-t', 'ai-probe-runtime:test', context],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return (image = 'ai-probe-runtime:test');
  } finally {
    fs.rmSync(context, { recursive: true, force: true });
  }
}
function project(t) {
  const d = fs.mkdtempSync(join(tmpdir(), 'probe-runtime-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  fs.mkdirSync(join(d, 'src'));
  for (const [path, text] of Object.entries(sources)) fs.writeFileSync(join(d, path), text);
  return d;
}
function config(t, runtime = { modules, import: 'alias-loader', files: ['tsconfig.json'] }) {
  const c = fixture(t).rt.config;
  c.protect = [...c.protect, 'tsconfig.json'];
  if (runtime) c.boundaryRuntime = runtime;
  return c;
}
test('경계 호출과 기존 단언 확인은 환경마다 가장 짧은 프로젝트 검사 제한을 따른다', (t) => {
  const dir = project(t);
  const c = config(t);
  const check = c.checks[0];
  const source = {
    path: 'test/helper.test.ts',
    specifier: '../src/helper.ts',
    module: 'src/helper.ts',
  };
  fs.mkdirSync(join(dir, 'test'));
  fs.writeFileSync(join(dir, source.path), 'export {};');
  for (const [limits, expected] of [
    [[60], 60],
    [[90, 37, 75], 37],
    [[7, 30], 7],
  ]) {
    c.checks = limits.map((timeoutSeconds, i) => ({ ...check, name: 'check' + i, timeoutSeconds }));
    const seen = [];
    const run = (_dir, _image, stage) => {
      seen.push([stage.name, stage.timeoutSeconds]);
      if (!stage.name.endsWith('-project')) return { ok: true, refused: 'module_not_found' };
      return { ok: true, observed: stage.name === 'boundary-project' ? 4 : { pass: 1, fail: 0 } };
    };
    assert.equal(observe(dir, c, source.module, 'double', [2], run), 4);
    witness(dir, c, source, undefined, run);
    witness(dir, c, source, { text: 'export {};', sentinel: 'x', actual: 4 }, run);
    const stages = [
      'boundary',
      'boundary-project',
      'evidence',
      'evidence-project',
      'evidence',
      'evidence-project',
    ];
    assert.deepEqual(
      seen,
      stages.map((name) => [name, expected]),
    );
  }
});

test('끝나지 않는 경계 호출은 validation_timeout으로 중단하고 컨테이너를 제거한다', docker, (t) => {
  const dir = project(t);
  const c = config(t);
  c.checks = [{ ...c.checks[0], timeoutSeconds: 3 }];
  const id = crypto.randomUUID();
  const uuid = t.mock.method(crypto, 'randomUUID', () => id);
  fs.writeFileSync(join(dir, 'src/wait.mjs'), 'export function wait() { while (true) {} }');
  assert.throws(() => observe(dir, c, 'src/wait.mjs', 'wait', []), { code: 'validation_timeout' });
  assert.equal(uuid.mock.callCount(), 1);
  const containers = execFileSync('docker', ['ps', '-aq', '--filter', 'name=ai-check-' + id], {
    encoding: 'utf8',
  });
  assert.equal(containers.trim(), '');
});

test(
  'Docker에서 기본 Node가 불러오지 못한 모듈을 승인된 프로젝트 환경으로 확인한다',
  docker,
  (t) => {
    const d = project(t),
      c = config(t);
    const plain = config(t, null);
    c.image = approvedImage(c.image);
    const trace = {};
    // The default Node is enough, so the project environment is not used.
    assert.equal(observe(d, c, 'src/plain.ts', 'triple', [2], undefined, trace), 6);
    assert.equal(trace.environment, 'node');
    assert.throws(() => observe(d, plain, 'src/aliased.ts', 'label', [21]), {
      code: 'validation_unavailable',
      detail: 'module_not_found',
      environment: 'node',
    });
    assert.equal(observe(d, c, 'src/aliased.ts', 'label', [21], undefined, trace), '0042');
    assert.equal(trace.environment, 'project');
    // A wrong result is still observed there, so the caller can compare it.
    assert.equal(observe(d, c, 'src/aliased.ts', 'wrong', [21]), '0021');
    // Neither environment can run these, and neither reports a defect.
    assert.throws(() => observe(d, c, 'src/absent.ts', 'use', []), {
      code: 'validation_unavailable',
      detail: 'module_not_found',
      environment: 'project',
    });
    assert.throws(() => observe(d, c, 'src/dom.ts', 'title', []), {
      code: 'validation_unavailable',
      detail: 'entry_threw',
      environment: 'node',
    });
  },
);
test('Docker의 프로젝트 환경에서도 외부 통신과 인증정보, 후보 원본 접근이 없다', docker, (t) => {
  const d = project(t),
    c = config(t);
  c.image = approvedImage(c.image);
  process.env.AI_TEST_SECRET_TOKEN = 'not-public';
  t.after(() => delete process.env.AI_TEST_SECRET_TOKEN);
  // Force the project environment: the default Node cannot resolve the alias these import.
  for (const name of ['net', 'secret'])
    fs.writeFileSync(
      join(d, 'src', name + '.ts'),
      "import '@app/helper';\n" + sources['src/' + name + '.ts'],
    );
  const trace = {};
  assert.equal(observe(d, c, 'src/net.ts', 'reach', [], undefined, trace), 'blocked');
  assert.equal(trace.environment, 'project');
  assert.deepEqual(observe(d, c, 'src/secret.ts', 'env', []), []);
  assert.equal(observe(d, c, 'src/secret.ts', 'candidate', []), true);
});
test(
  'Docker에서 승인된 실행기나 의존성 경로가 이미지에 없으면 실행 환경 실패로 구분한다',
  docker,
  (t) => {
    const d = project(t);
    for (const runtime of [
      { modules, import: 'absent-loader', files: ['tsconfig.json'] },
      { modules: '/opt/none/node_modules', import: 'alias-loader', files: ['tsconfig.json'] },
      // Without a preloaded package the link alone would succeed and look like a missing package.
      { modules: '/opt/none/node_modules' },
    ]) {
      const c = config(t, runtime);
      c.image = approvedImage(c.image);
      assert.throws(() => observe(d, c, 'src/aliased.ts', 'label', [21]), {
        code: 'validation_unavailable',
        detail: 'environment_failed',
        environment: 'project',
      });
    }
    // Without the tsconfig the loader cannot resolve the alias: that file is part of the approval.
    const c = config(t, { modules, import: 'alias-loader' });
    c.image = approvedImage(c.image);
    assert.throws(() => observe(d, c, 'src/aliased.ts', 'label', [21]), {
      code: 'validation_unavailable',
      environment: 'project',
    });
  },
);
test('실행기와 의존성 경로는 승인된 정책에서만 정하고 고정 명령으로 실행한다', (t) => {
  const d = project(t),
    c = config(t);
  const stages = [];
  const runner = (dir, image, stage) => {
    stages.push([stage.name, stage.command, fs.existsSync(join(dir, 'tsconfig.json'))]);
    const { path, entry } = JSON.parse(fs.readFileSync(join(dir, '.probe.json'), 'utf8'));
    assert.equal(path + '#' + entry, 'src/aliased.ts#label; rm -rf /');
    return stage.name === 'boundary'
      ? { ok: true, refused: 'module_not_found' }
      : { ok: true, observed: '0042' };
  };
  const s = { counts: {} };
  const probe = {
    path: 'src/aliased.ts',
    line: 1,
    entry: 'label; rm -rf /',
    args: [21],
    expected: '0042',
  };
  assert.equal(exercise(d, c, s, probe, runner), true);
  // Text from the model reaches the container only as JSON data in a file.
  assert.deepEqual(stages, [
    ['boundary', 'node --permission --allow-fs-read=/tmp/project .probe.mjs', false],
    [
      'boundary-project',
      'test -d /opt/deps/node_modules/. && test -r /opt/deps/node_modules && test -x /opt/deps/node_modules && ln -s /opt/deps/node_modules node_modules && exec node --import alias-loader .probe.mjs',
      true,
    ],
  ]);
  assert.equal(s.counts.boundary_checks, 1);
  assert.equal(s.counts.boundary_project, 1);
  assert.equal(s.counts.boundary_failures, undefined);
  // A dependency directory in the candidate is never copied, even if the allowed paths name it.
  fs.mkdirSync(join(d, 'node_modules'));
  fs.writeFileSync(join(d, 'node_modules', 'x.js'), '');
  const open = { ...c, allow: [...c.allow, 'node_modules/'] };
  const seen = [];
  observe(d, open, 'src/plain.ts', 'triple', [2], (dir) => {
    seen.push(fs.existsSync(join(dir, 'node_modules')));
    return { ok: true, observed: 6 };
  });
  assert.deepEqual(seen, [false]);
});
// The candidate must not choose which implementation the approved runner loads.
const alt = { 'src/alt/helper.ts': 'export const double = (n: number): number => n * 3;\n' };
function editableConfig(t, runtime, extra = {}) {
  const d = project(t);
  fs.mkdirSync(join(d, 'src/alt'));
  for (const [path, text] of Object.entries({ ...alt, ...extra }))
    fs.writeFileSync(join(d, path), text);
  const c = fixture(t).rt.config;
  c.boundaryRuntime = runtime;
  return { d, c };
}
const held = {
  code: 'validation_unavailable',
  detail: 'config_unprotected',
  environment: 'project',
};
test('편집 가능한 설정이 있으면 프로젝트 환경을 쓰지 않고 보류한다', (t) => {
  const calls = [];
  const runner = (dir, _image, stage) => {
    calls.push(stage.name);
    return stage.name === 'boundary'
      ? { ok: true, refused: 'module_not_found' }
      : { ok: true, observed: '0063' };
  };
  const run = (d, c) => observe(d, c, 'src/aliased.ts', 'label', [21], runner);
  // files omitted: the root configuration is editable and would be discovered by the loader.
  let { d, c } = editableConfig(t, { modules, import: 'alias-loader' });
  c.allow = [...c.allow, 'tsconfig.json'];
  assert.doesNotThrow(() => parsePolicy(JSON.stringify(c)));
  assert.throws(() => run(d, c), held);
  // Changing the alias in that file changes nothing: the check never reaches the runner.
  fs.writeFileSync(
    join(d, 'tsconfig.json'),
    '{"compilerOptions":{"paths":{"@app/*":["src/alt/*"]}}}',
  );
  assert.throws(() => run(d, c), held);
  assert.deepEqual(calls, ['boundary', 'boundary']);
  // The root file is approved, but the candidate added a nested one and other discovered names.
  for (const added of [
    'src/tsconfig.json',
    'src/alt/tsconfig.build.json',
    'src/jsconfig.json',
    'src/package.json',
    'src/.swcrc',
    'src/loader.config.ts',
  ]) {
    ({ d, c } = editableConfig(
      t,
      { modules, import: 'alias-loader', files: ['tsconfig.json'] },
      { [added]: '{}' },
    ));
    c.protect = [...c.protect, 'tsconfig.json'];
    assert.throws(() => run(d, c), held, added);
  }
  // Only code modules the model may edit are copied there. Other editable files stay out.
  ({ d, c } = editableConfig(
    t,
    { modules, import: 'alias-loader', files: ['tsconfig.json'] },
    { 'src/aliases.json': '{}', 'src/notes.md': '' },
  ));
  c.protect = [...c.protect, 'tsconfig.json'];
  const seen = {};
  observe(d, c, 'src/aliased.ts', 'label', [21], (dir, _image, stage) => {
    seen[stage.name] = [
      'src/aliases.json',
      'src/notes.md',
      'src/alt/helper.ts',
      'tsconfig.json',
    ].map((p) => fs.existsSync(join(dir, p)));
    return stage.name === 'boundary'
      ? { ok: true, refused: 'module_not_found' }
      : { ok: true, observed: '0042' };
  });
  assert.deepEqual(seen, {
    boundary: [true, true, true, false],
    'boundary-project': [false, false, true, true],
  });
});
test('Docker에서 편집 가능한 별칭 설정으로는 불러올 구현을 바꿀 수 없다', docker, (t) => {
  const { d, c } = editableConfig(t, { modules, import: 'alias-loader' });
  c.allow = [...c.allow, 'tsconfig.json'];
  c.image = approvedImage(c.image);
  for (const to of ['src/*', 'src/alt/*']) {
    fs.writeFileSync(
      join(d, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@app/*': [to] } } }),
    );
    assert.throws(() => observe(d, c, 'src/aliased.ts', 'label', [21]), held, to);
  }
  // With the same file protected and approved, the result is fixed by that file.
  c.allow = c.allow.filter((p) => p !== 'tsconfig.json');
  c.protect = [...c.protect, 'tsconfig.json'];
  c.boundaryRuntime = { modules, import: 'alias-loader', files: ['tsconfig.json'] };
  fs.writeFileSync(join(d, 'tsconfig.json'), sources['tsconfig.json']);
  assert.equal(observe(d, c, 'src/aliased.ts', 'label', [21]), '0042');
});
test('리뷰 안내는 승인된 환경마다 하나이고 지원 범위가 서로 어긋나지 않는다', () => {
  const none = boundaryGuideFor({});
  const packages = boundaryGuideFor({ boundaryRuntime: { modules } });
  const runner = boundaryGuideFor({ boundaryRuntime: { modules, import: 'tsx' } });
  for (const guide of [none, packages, runner]) {
    assert.equal(guide.split('kind=probe').length, 2);
    assert(guide.includes('.js·.mjs·.cjs·.ts·.mts·.cts'));
    assert(guide.endsWith('\n'));
  }
  assert(none.includes('외부 의존성 없는 함수'));
  assert(none.includes('경로 별칭·TSX는 unclear'));
  assert(!none.includes('.tsx'));
  // Packages alone do not transform anything, so the type-stripping limits remain.
  assert(packages.includes('미리 설치된 패키지를 import하는 모듈도 가능'));
  assert(packages.includes('경로 별칭·TSX는 unclear'));
  assert(!packages.includes('외부 의존성 없는 함수'));
  assert(!packages.includes('.tsx'));
  // With a runner nothing is called both unsupported and allowed.
  assert(runner.includes('.cts·.tsx·.jsx'));
  assert(runner.includes('경로 별칭, 확장자 없는 import'));
  assert(!runner.includes('TSX는 unclear'));
  assert(!runner.includes('외부 의존성 없는 함수'));
});
test('설정 생략 시 기존과 같고 다시 실행하지 않는 실패는 기본 환경에서 끝난다', (t) => {
  const d = project(t);
  for (const [runtime, refused, calls] of [
    [false, 'module_not_found', 1],
    [true, 'entry_threw', 1],
    [true, 'entry_missing', 1],
    [true, 'unsupported_syntax', 2],
    [true, 'runtime_unsupported', 2],
  ]) {
    const c = config(t, runtime ? undefined : null);
    let n = 0;
    assert.throws(
      () => observe(d, c, 'src/plain.ts', 'triple', [2], () => (n++, { ok: true, refused })),
      { code: 'validation_unavailable', detail: refused },
    );
    assert.equal(n, calls, refused);
  }
});
test('boundaryRuntime은 고정된 형식의 경로와 패키지, 편집할 수 없는 파일만 허용한다', () => {
  const parse = (runtime, change = {}) => {
    const c = JSON.parse(readConfig('automatic'));
    c.protect = [...c.protect, 'tsconfig.json', 'config/'];
    return parsePolicy(JSON.stringify({ ...c, ...change, boundaryRuntime: runtime }));
  };
  const ok = { modules, import: 'tsx', files: ['tsconfig.json', 'config/base.json'] };
  assert.deepEqual(parse(ok).boundaryRuntime, ok);
  assert.deepEqual(parse({ modules }).boundaryRuntime, { modules });
  assert.equal(
    parse({ modules, import: '@scope/loader/register' }).boundaryRuntime.import,
    '@scope/loader/register',
  );
  for (const bad of [
    null,
    [],
    {},
    { modules: 'node_modules' },
    { modules: '/opt/deps' },
    { modules: '/opt/../etc/node_modules' },
    { modules: '/opt/deps/node_modules; curl x' },
    { modules: '/opt/$HOME/node_modules' },
    { modules, import: './loader.mjs' },
    { modules, import: '/abs/loader.mjs' },
    { modules, import: 'tsx --inspect' },
    { modules, import: 'tsx;id' },
    { modules, import: '../x' },
    { modules, command: 'node x' },
    { modules, files: 'tsconfig.json' },
    { modules, files: ['../tsconfig.json'] },
    { modules, files: ['src/loader.ts'] },
    { modules, files: ['.env'] },
    { modules, files: ['node_modules/x/index.js'] },
    { modules, files: ['.probe.mjs'] },
    { modules, files: ['*.json'] },
  ])
    assert.throws(() => parse(bad), { code: 'boundary_runtime' }, JSON.stringify(bad));
});
test('TSX는 승인된 실행기가 있을 때만 격리 검사 대상이다', (t) => {
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  const d = project(t);
  const run = (c, path) => {
    const item = {
      kind: 'probe',
      path,
      line: 1,
      requirement: '합계',
      entry: 'f',
      args: '[]',
      expected: '1',
      check: '',
    };
    const r = { status: 'pass', verdict: 'approve', findings: [], boundaries: [item] };
    return verifyBoundaries(
      r,
      { base, head, counts: {} },
      c,
      { dir: d, reviewText: (ref) => (ref === base ? 'old' : 'new') },
      '합계',
      () => ({ ok: true, observed: 1 }),
    );
  };
  assert.deepEqual(run(config(t), 'src/view.tsx'), []);
  assert.throws(() => run(config(t, { modules }), 'src/view.tsx'), { code: 'boundary_unverified' });
  assert.throws(() => run(config(t, null), 'src/view.tsx'), { code: 'boundary_unverified' });
  assert.throws(() => run(config(t), 'src/view.d.ts'), { code: 'boundary_unverified' });
});

test(
  'Docker에서 함수 안에서 찾은 패키지가 없었던 호출은 기본 환경의 결과로 확정하지 않는다',
  docker,
  (t) => {
    const d = project(t),
      c = config(t);
    const plain = config(t, null);
    c.image = approvedImage(c.image);
    fs.writeFileSync(
      join(d, 'src/inner.ts'),
      `export async function good(n: number): Promise<string> {
  const { pad } = await import('left-lib');
  return pad(n, 4);
}
export async function guarded(n: number): Promise<string> {
  try {
    const { pad } = await import('left-lib');
    return pad(n, 4);
  } catch {
    return String(n);
  }
}
// Wrong only where the package exists. Without it the built-in path gives the expected text.
export async function wrong(n: number): Promise<string> {
  try {
    const { pad } = await import('left-lib');
    return pad(n, 5);
  } catch {
    return String(n).padStart(4, '0');
  }
}
export async function optional(n: number): Promise<string> {
  try {
    await import('not-installed-anywhere');
    return 'present';
  } catch {
    return 'absent' + n;
  }
}
export function broken(): never {
  throw new Error('plain failure');
}
`,
    );
    const trace = {};
    const seen = (entry) => [
      observe(d, c, 'src/inner.ts', entry, [42], undefined, trace),
      trace.environment,
    ];
    assert.deepEqual(seen('good'), ['0042', 'project']);
    assert.deepEqual(seen('guarded'), ['0042', 'project']);
    // The default Node would have returned 0042 and hidden the defect.
    assert.deepEqual(seen('wrong'), ['00042', 'project']);
    // The approved environment is authoritative: a package absent there too is the project's own.
    assert.deepEqual(seen('optional'), ['absent42', 'project']);
    // Without an approved environment such a result is no evidence either way.
    for (const entry of ['good', 'guarded', 'wrong', 'optional'])
      assert.throws(() => observe(d, plain, 'src/inner.ts', entry, [42]), {
        code: 'validation_unavailable',
        detail: 'module_not_found',
        environment: 'node',
      });
    // An ordinary exception is still not retried elsewhere.
    assert.throws(() => observe(d, c, 'src/inner.ts', 'broken', []), {
      code: 'validation_unavailable',
      detail: 'entry_threw',
      environment: 'node',
    });
  },
);

test('지정한 보호 파일이 없으면 실행기의 기본 설정으로 대체하지 않고 보류한다', (t) => {
  const d = project(t),
    c = config(t);
  const calls = [];
  const runner = (dir, _image, stage) => {
    calls.push(stage.name);
    return stage.name === 'boundary'
      ? { ok: true, refused: 'module_not_found' }
      : { ok: true, observed: '0042' };
  };
  assert.equal(observe(d, c, 'src/aliased.ts', 'label', [21], runner), '0042');
  fs.rmSync(join(d, 'tsconfig.json'));
  calls.length = 0;
  assert.throws(() => observe(d, c, 'src/aliased.ts', 'label', [21], runner), {
    code: 'validation_unavailable',
    detail: 'config_missing',
    environment: 'project',
  });
  assert.deepEqual(calls, ['boundary']);
});
