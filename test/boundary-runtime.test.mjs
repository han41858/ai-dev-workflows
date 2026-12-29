import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fixture } from './v3-fixture.mjs';
import { readConfig } from './fixtures.mjs';
import { observe } from '../src/workspace.ts';
import { exercise, verifyBoundaries } from '../src/boundary.ts';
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
      'ln -s /opt/deps/node_modules node_modules && exec node --import alias-loader .probe.mjs',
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
