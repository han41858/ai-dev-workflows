import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { parsePolicy } from '../src/policy.ts';
import { result, previewReady } from '../src/preview.ts';
import { readConfig } from './fixtures.mjs';

const config = JSON.parse(readConfig('manual'));
const publisher = { workflow: 'publish.yml', projectId: 'prj_123' };
const preview = {
  environment: 'app-preview',
  vercel: { project: 'sample-app', scope: 'demo-team', publisher },
};
const parse = (p) => parsePolicy(JSON.stringify({ ...config, preview: p }));
const bot = { id: 41898282, login: 'github-actions[bot]', type: 'Bot' };
const url = 'https://sample-app-a1b2c3d4e-demo-team.vercel.app';
const sha = 'a'.repeat(40);
const path = '/actions/runs/17';

function fixture() {
  const s = { repo: config.repository, head: sha, pullNumber: 8, issue: 7 };
  const d = {
    id: 21,
    creator: bot,
    sha,
    environment: preview.environment,
    production_environment: false,
  };
  const status = {
    id: 31,
    creator: bot,
    state: 'success',
    environment_url: url,
    environment: d.environment,
    log_url: 'https://github.com/' + s.repo + path,
  };
  const repository = { full_name: s.repo, id: 7 };
  const run = {
    id: 17,
    run_attempt: 1,
    repository,
    head_repository: repository,
    path: '.github/workflows/publish.yml',
    head_branch: 'dev',
    head_sha: 'c'.repeat(40),
    event: 'workflow_run',
    status: 'completed',
    conclusion: 'success',
  };
  const a = {
    id: 41,
    expired: false,
    expires_at: '2099-01-01T00:00:00Z',
    workflow_run: {
      id: 17,
      head_sha: run.head_sha,
      head_branch: 'dev',
      repository_id: 7,
      head_repository_id: 7,
    },
  };
  const artifacts = [a];
  const attest = (deployment = 'dpl_test') => {
    const record = [
      s.repo,
      s.pullNumber,
      s.head,
      d.environment,
      publisher.projectId,
      deployment,
      status.environment_url,
      d.id,
      status.id,
      run.id,
      run.run_attempt,
    ];
    a.name =
      'ai-preview-v1-' +
      deployment +
      '-' +
      createHash('sha256').update(JSON.stringify(record)).digest('hex');
  };
  attest();
  const repo = {
    async call(p) {
      assert.equal(p, path);
      return run;
    },
    async list(p, key) {
      if (p.endsWith('/events')) return [];
      if (p.startsWith('/deployments?')) return [d];
      if (p === '/deployments/' + d.id + '/statuses') return [status];
      assert.equal(p, path + '/artifacts');
      assert.equal(key, 'artifacts');
      return artifacts;
    },
  };
  const ctx = { repo, config: parse(preview), s };
  return { ctx, run, d, status, a, artifacts, s, attest, read: () => result(ctx) };
}

test('지정 워크플로의 검증 기록이 있는 경우에만 Actions 배포를 인정한다', async () => {
  const f = fixture();
  assert.equal(
    f.a.name,
    'ai-preview-v1-dpl_test-22b184a8ec81b63af4c005b0813ad685555853912c18175e560d143bdb7be46e',
  );
  assert.equal((await f.read()).url, url + '/');
  for (const event of ['issues', 'repository_dispatch']) {
    f.run.event = event;
    assert.ok(await f.read());
  }
  f.status.log_url = '';
  assert.equal(await f.read(), undefined);
});
test('다른 실행 출처, 실패, 재실행 전 기록과 만료·중복된 증거는 보류한다', async () => {
  for (const mutate of [
    (f) => (f.run.path = '.github/workflows/other.yml'),
    (f) => (f.run.head_branch = 'topic'),
    (f) => (f.run.event = 'pull_request'),
    (f) => (f.run.repository = { full_name: 'other/repo', id: 8 }),
    (f) => (f.run.head_repository = { full_name: 'other/repo', id: 8 }),
    (f) => (f.run.conclusion = 'failure'),
    (f) => f.run.run_attempt++,
    (f) => f.a.workflow_run.id++,
    (f) => (f.a.expired = true),
    (f) => f.artifacts.push({ ...f.a, id: 55 }),
    (f) => f.artifacts.pop(),
    (f) => (f.status.log_url = 'https://github.com/other/repo/actions/runs/17'),
    (f) => (f.d.creator = { ...bot, id: 1 }),
    (f) => (f.status.creator = { ...bot, id: 2 }),
    (f) => (f.status.state = 'failure'),
    (f) => (f.d.production_environment = true),
    (f) => (f.status.environment = 'Production'),
  ]) {
    const f = fixture();
    mutate(f);
    assert.equal(await f.read(), undefined, String(mutate));
  }
});
test('검증된 PR·SHA·프로젝트·배포·상태·URL이 달라지면 이전 증거를 사용하지 않는다', async () => {
  for (const mutate of [
    (f) => f.s.pullNumber++,
    (f) => (f.s.head = f.d.sha = 'b'.repeat(40)),
    (f) => (f.ctx.config.preview.vercel.publisher.projectId = 'prj_other'),
    (f) => f.d.id++,
    (f) => f.status.id++,
    (f) => (f.status.environment_url = url.replace('a1b2c3d4e', '123456789')),
    (f) => (f.a.name = f.a.name.replace('dpl_test', 'dpl_other')),
  ]) {
    const f = fixture();
    mutate(f);
    assert.equal(await f.read(), undefined, String(mutate));
  }
  const f = fixture();
  f.status.environment_url = 'https://sample-app-git-main-demo-team.vercel.app';
  f.attest();
  await assert.rejects(f.read(), { code: 'preview_host' });
});
test('같은 HEAD와 URL이라도 검증 대상 배포가 바뀌면 다시 확인한다', async () => {
  const f = fixture();
  const issue = { labels: [{ name: 'preview' }] };
  await previewReady(f.ctx, issue);
  const before = f.s.preview.identity;
  f.s.preview.confirmed = 11;
  f.attest('dpl_next');
  assert.equal(await previewReady(f.ctx, { labels: [] }), false);
  assert.notEqual(f.s.preview.identity, before);
  assert.equal(f.s.preview.confirmed, undefined);
});
test('불완전한 게시자 설정은 직접 게시 모드로 대체하지 않는다', () => {
  for (const value of [
    null,
    {},
    { workflow: 'publish.yml' },
    { ...publisher, workflow: '../publish.yml' },
    { ...publisher, projectId: '*' },
    { ...publisher, extra: true },
  ]) {
    assert.throws(() => parse({ ...preview, vercel: { ...preview.vercel, publisher: value } }), {
      code: 'preview_config',
    });
  }
});

test('직접 게시와 Actions 게시의 작성자를 서로 대체하지 않는다', async () => {
  const f = fixture();
  const direct = { login: 'vercel[bot]', id: 35613825, type: 'Bot' };
  f.status.creator = direct;
  assert.equal(await f.read(), undefined);
  f.d.creator = direct;
  assert.equal(await f.read(), undefined);
  delete f.ctx.config.preview.vercel.publisher;
  assert.ok(await f.read());
  f.d.creator = bot;
  f.status.creator = bot;
  assert.equal(await f.read(), undefined);
  assert.throws(() => parse({ environment: 'Preview', vercel: 'invalid' }), {
    code: 'preview_config',
  });
});
