import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/pipeline.ts';
import { project } from './fixtures.mjs';
import { parsePolicy } from '../src/policy.ts';

for (const format of ['sha1', 'sha256']) {
  test(format + ' · 두 승인 중 Codex 우선, 별도 머지 승인 없이 종료', async (t) => {
    const { local, rt, hooks } = project(t, 'automatic', format);
    local.issue.labels.unshift({ name: 'ai:develop:claude' });
    hooks.runner = () => ({ ok: true });
    const s = await run(rt, 'develop', hooks);
    assert.equal(s.developer, 'codex');
    assert.equal(s.head.length, format === 'sha1' ? 40 : 64);
    assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
    assert.equal(local.closeCount, 1);
  });
}
test('Claude 단독 승인과 실행 중 승인 교체', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  local.issue.labels = [{ name: 'ai:develop:claude' }];
  rt.triggerLabel = 'ai:develop:claude';
  hooks.runner = () => ({ ok: true });
  const s = await run(rt, 'develop', hooks);
  assert.equal(s.developer, 'claude');
  assert.equal(s.status, 'waiting_merge');
  local.issue.labels.push({ name: 'ai:develop' });
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'scope_changed');
  assert.equal(local.mergeCount, 0);
});
test('이전 설정을 자동 머지로 승격하지 않는다', (t) => {
  const { rt } = project(t, 'automatic');
  assert.throws(() => parsePolicy(JSON.stringify({ ...rt.config, version: 1 })));
});

test('프리뷰 제공, 권한 확인, 독립적인 수동 보류와 재개', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  local.issue.labels.push({ name: 'preview' }, { name: 'ai:manual-merge' });
  const start = await run(rt, 'develop', hooks);
  const list = rt.repo.list;
  const events = await list('/issues/7/events');
  const artifact = {
    id: 31,
    name: 'preview',
    expired: false,
    expires_at: '2099-01-01',
    workflow_run: { head_sha: start.head, id: 91 },
  };
  rt.repo.ciRun = async () => ({ id: 91, conclusion: 'success' });
  rt.repo.list = async (path) =>
    path.endsWith('/artifacts') ? [artifact] : path.endsWith('/events') ? events : list(path);
  const complete = () => run(rt, 'complete', hooks);
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  assert.match(local.comment.body, /actions\/runs\/91\/artifacts\/31/);
  const remove = (name, login) => {
    local.issue.labels = local.issue.labels.filter((l) => l.name !== name);
    events.push({
      event: 'unlabeled',
      id: events.length + 1,
      label: { name },
      actor: { login },
      created_at: '2090-01-01',
    });
  };
  remove('preview', 'reader');
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  events.at(-1).actor.login = 'maintainer';
  assert.equal((await complete()).reasonCode, 'manual_merge');
  remove('ai:manual-merge', 'maintainer');
  artifact.expired = true;
  assert.equal((await complete()).reasonCode, 'building_preview');
  artifact.expired = false;
  artifact.id++;
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  assert.equal(local.mergeCount, 0);
  assert.equal(local.modelCalls, 2);
});
test('배포 주소는 현재 커밋과 허용 호스트만 표시한다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  hooks.runner = () => ({ ok: true });
  local.issue.labels.push({ name: 'preview' });
  const s = await run(rt, 'develop', hooks);
  const list = rt.repo.list;
  let sha = 'f'.repeat(40),
    url = 'https://build-17.preview.example.com';
  rt.repo.list = async (path) =>
    path.startsWith('/deployments?')
      ? [{ id: 3, environment: 'Preview', sha }]
      : path.endsWith('/statuses')
        ? [{ state: 'success', environment_url: url }]
        : list(path);
  const complete = () => run(rt, 'complete', hooks);
  assert.equal((await complete()).reasonCode, 'building_preview');
  sha = s.head;
  assert.equal((await complete()).preview.url, url + '/');
  url = 'https://other-preview.example.com';
  assert.equal((await complete()).reasonCode, 'preview_host');
  assert.equal(local.mergeCount, 0);
});

test('프리뷰 승인 후 기준 갱신으로 HEAD가 달라지면 재확인하고 모델 호출 없이 완료한다', async (t) => {
  const { local, rt, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  local.issue.labels.push({ name: 'preview' });
  let head = (await run(rt, 'develop', hooks)).head;
  const list = rt.repo.list;
  const events = await list('/issues/7/events');
  rt.repo.ciRun = async () => ({ id: 91, conclusion: 'success' });
  rt.repo.list = async (path) =>
    path.endsWith('/artifacts')
      ? [
          {
            name: 'preview',
            id: 30,
            expires_at: '2099-01-01',
            expired: false,
            workflow_run: { head_sha: head, id: 91 },
          },
        ]
      : path.endsWith('/events')
        ? events
        : list(path);
  const complete = () => run(rt, 'complete', hooks);
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  const release = () => {
    local.issue.labels.pop();
    events.push({
      event: 'unlabeled',
      label: { name: 'preview' },
      id: events.length + 1,
      actor: { login: 'maintainer' },
      created_at: '2090-01-01',
    });
  };
  release();
  local.advance();
  head = (await complete()).head;
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  local.issue.labels.push({ name: 'preview' });
  events.push({ event: 'labeled', label: { name: 'preview' }, id: events.length + 1 });
  assert.equal((await complete()).reasonCode, 'waiting_preview');
  release();
  const calls = local.modelCalls;
  assert.equal((await complete()).status, 'completed');
  assert.equal(local.modelCalls, calls);
});

test('미승인 작업은 보류 해제로 시작하지 않고 수동 보류만 제거하면 기존 PR을 완료한다', async (t) => {
  const { local, rt, hooks } = project(t, 'manual');
  hooks.runner = () => ({ ok: true });
  rt.followUp = true;
  assert.equal(await run(rt, 'develop', hooks), undefined);
  assert.equal(local.modelCalls, 0);
  rt.followUp = false;
  await run(rt, 'develop', hooks);
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_merge');
  const list = rt.repo.list;
  const events = await list('/issues/7/events');
  events.push({
    event: 'unlabeled',
    label: local.issue.labels.pop(),
    actor: { login: 'maintainer' },
    id: 9,
  });
  rt.repo.list = (path) => (path.endsWith('/events') ? events : list(path));
  rt.followUp = true;
  await run(rt, 'develop', hooks);
  assert.equal((await run(rt, 'complete', hooks)).status, 'completed');
  assert.equal(local.modelCalls, 2);
});

test('상태 없는 기존 승인에는 수동 재개·재실행·다른 라벨로 개발을 시작하지 않는다', async (t) => {
  const { rt, local, hooks } = project(t, 'automatic');
  local.issue.labels.push({ name: 'ai:develop:claude' });
  for (const options of [
    { triggerLabel: undefined, resume: true },
    { triggerLabel: 'ai:develop', attempt: 2, resume: false },
    { triggerLabel: 'ai:develop:claude', attempt: 1 },
  ]) {
    assert.equal(await run({ ...rt, ...options }, 'develop', hooks), undefined);
  }
  assert.equal(local.modelCalls, 0);
  assert.equal(local.comment, undefined);
});
test('프리뷰 생성 조회는 실행이 달라져도 누적 상한에서 멈춘다', async (t) => {
  const { rt, local, hooks } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  rt.config.limits.attempts = 2;
  local.issue.labels.push({ name: 'preview' });
  await run(rt, 'develop', hooks);
  rt.repo.ciRun = async () => undefined;
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'building_preview');
  local.advance();
  rt.runId++;
  const s = await run(rt, 'complete', hooks);
  assert.equal(s.status, 'needs_human');
  assert.equal(s.reasonCode, 'preview_limit');
  assert.equal(await run(rt, 'develop', hooks), undefined);
  assert.equal(local.mergeCount, 0);
  assert.equal(local.modelCalls, 2);
});
test('수동 보류 해제 권한과 프리뷰 설정을 확인한다', async (t) => {
  const { rt, local, hooks } = project(t, 'manual');
  hooks.runner = () => ({ ok: true });
  await run(rt, 'develop', hooks);
  const list = rt.repo.list;
  const events = await list('/issues/7/events');
  events.push({
    event: 'unlabeled',
    label: local.issue.labels.pop(),
    actor: { login: 'reader' },
    id: 9,
  });
  rt.repo.list = (path) => (path.endsWith('/events') ? events : list(path));
  assert.equal((await run(rt, 'complete', hooks)).reasonCode, 'manual_release');
  assert.equal(local.mergeCount, 0);
  assert.throws(
    () =>
      parsePolicy(
        JSON.stringify({
          ...rt.config,
          preview: { environment: 'Preview', host: 'https://domain.test' },
        }),
      ),
    { code: 'preview_config' },
  );
});
