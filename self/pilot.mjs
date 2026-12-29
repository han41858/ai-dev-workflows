// This disposable run never dispatches a workflow or uses a provider.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configuration, packageName } from './config.mjs';

const engine = resolve(process.argv[2]);
const image = process.argv[3];
const root = process.cwd();
const { fixture } = await import(pathToFileURL(join(engine, 'test/v3-fixture.mjs')));
const { docker } = await import(pathToFileURL(join(engine, 'src/workspace.ts')));
const sandbox = mkdtempSync(join(tmpdir(), 'self-pilot-'));
const cleanup = [];
const path = 'test/self-pilot-sum.test.mjs';
try {
  const sample = join(sandbox, 'examples/self');
  mkdirSync(sample, { recursive: true });
  const policy = configuration(packageName + '@sha256:' + '1'.repeat(64));
  let raw = JSON.stringify(policy);
  if (image) {
    const { format, resolveConfig } = await import('prettier');
    raw = await format(raw, { ...(await resolveConfig('self/policy.json')), parser: 'json' });
  }
  writeFileSync(join(sample, 'ai-development.json'), raw);
  process.chdir(sandbox);
  const f = fixture({ after: (fn) => cleanup.push(fn) }, 'self');
  process.chdir(root);
  const { git, dir } = f.local;
  // The fixture's default repository is SHA-1. Recreate only this scratch repo as SHA-256.
  renameSync(join(dir, '.git'), join(sandbox, 'fixture.git'));
  renameSync(join(dir, 'ai-development.json'), join(sandbox, 'policy.json'));
  if (image) {
    assert.match(image, /^sha256:[0-9a-f]{64}$/);
    execFileSync('git', ['checkout-index', '--all', '--prefix=' + dir + '/']);
  }
  mkdirSync(join(dir, '.github'), { recursive: true });
  cpSync(join(sandbox, 'policy.json'), join(dir, '.github/ai-development.json'));
  git('init', '-q', '--object-format=sha256', '-b', 'main');
  git('config', 'user.name', 'Pilot');
  git('config', 'user.email', 'pilot@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const base = git('rev-parse', 'HEAD');
  assert.equal(base.length, 64);
  const stages = new Set();
  const models = [];
  const request = f.hooks.request;
  f.hooks.request = async (url, opts) => {
    models.push(JSON.parse(opts.body).model);
    return request(url, opts);
  };
  if (image)
    f.hooks.runner = (candidate, ref, step, ...rest) => {
      assert.equal(ref, policy.image);
      stages.add(step.name);
      const result = docker(candidate, image, step, ...rest);
      assert(result.ok, result.diagnosis);
      return result;
    };
  f.local.issue.title = '✅ 덧셈: 음수 입력 회귀 검사';
  f.local.issue.body = '기존 덧셈 동작을 유지하고 음수 입력 검사를 추가합니다.';
  f.local.respond = (dev, result) => {
    if (dev) {
      result.title = f.local.issue.title;
      result.summary = f.local.issue.body;
      result.edits = [
        {
          path,
          before: null,
          after: `import assert from 'node:assert/strict';
import test from 'node:test';
import { sum } from '../examples/automatic/src/sum.mjs';
test('negative input', () => assert.equal(sum(-1, 1), 0));
`,
        },
      ];
    }
    return result;
  };
  // Deliberately omit ai:manual-merge. Even an explicit merge turn must not write.
  const outcome = await f.run();
  assert.equal(
    outcome.reason,
    'manual_merge',
    '자기 개발은 라벨 없이도 수동 머지 대기여야 합니다. 실제 판정 ' + outcome.reason,
  );
  const state = await f.read();
  assert.equal(state.approval.models.profile, 'adaptive');
  assert.ok(state.evidence.reviewed);
  assert(models[0] && models[1] && models[0] !== models[1]);
  if (image) assert.deepEqual(stages, new Set(['format', 'check']));
  await f.run('merge');
  assert.equal(f.local.mergeCount, 0);
  const { pr } = f.local;
  assert.equal(git('diff', '--name-only', base, pr.head.sha), path);
  git('merge', '--squash', pr.head.sha);
  git('commit', '-qm', 'manual');
  Object.assign(pr, {
    merged: true,
    merged_at: new Date().toISOString(),
    merge_commit_sha: git('rev-parse', 'HEAD'),
    state: 'closed',
  });
  await f.run('followup');
  await f.run('followup');
  assert.equal((await f.read()).execution.status, 'completed');
  assert.deepEqual(
    [f.local.modelCalls, f.local.prCount, f.local.mergeCount, f.local.closeCount],
    [2, 1, 0, 1],
  );
  console.log(
    'SHA-256 모의 개발, 독립 리뷰, 자동 머지 차단, 수동 머지 후 종료 통과',
    models,
    image ? [...stages] : '모의 검사',
  );
} finally {
  process.chdir(root);
  for (const close of cleanup) close();
  rmSync(sandbox, { recursive: true, force: true });
}
