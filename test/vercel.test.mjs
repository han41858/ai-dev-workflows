import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePolicy } from '../src/policy.ts';
import { result } from '../src/preview.ts';
import { readConfig } from './fixtures.mjs';

const vercel = { project: 'sample-app', scope: 'demo-team' };
const environment = 'Preview';
const policy = (preview) =>
  parsePolicy(JSON.stringify({ ...JSON.parse(readConfig('manual')), preview }));
const creator = { login: 'vercel[bot]', id: 35613825, type: 'Bot' };
const samples = [
  [101, 'a'.repeat(40), 'https://sample-app-a1b2c3d4e-demo-team.vercel.app'],
  [102, 'b'.repeat(40), 'https://sample-app-12abcdef3-demo-team.vercel.app'],
];

function fixture([id, sha, environment_url] = samples[0]) {
  const deployment = { id, sha, environment, creator };
  const deployments = [deployment];
  const statuses = [{ state: 'success', environment_url, creator }];
  const s = { head: sha, pullNumber: 8 };
  const repo = {
    async list(path) {
      if (path === '/deployments?sha=' + s.head + '&environment=Preview') return deployments;
      assert.equal(path, '/deployments/' + id + '/statuses');
      return statuses;
    },
  };
  return {
    deployment,
    deployments,
    statuses,
    s,
    read: () => result({ s, repo, config: policy({ environment, vercel }) }),
  };
}

test('같은 Vercel 설정에서 서로 다른 두 HEAD의 고유 배포 주소를 허용한다', async () => {
  for (const sample of samples)
    assert.deepEqual(await fixture(sample).read(), {
      identity: 'deployment:' + sample[0],
      url: sample[2] + '/',
    });
});

test('이전 SHA, 다른 환경, 실패한 최신 상태에 과거 성공 기록을 사용하지 않는다', async () => {
  const f = fixture();
  f.s.head = samples[1][1];
  assert.equal(await f.read(), undefined);
  f.s.head = samples[0][1];
  f.deployment.environment = 'Production';
  assert.equal(await f.read(), undefined);
  f.deployment.environment = environment;
  f.statuses.unshift({ ...f.statuses[0], state: 'failure' });
  assert.equal(await f.read(), undefined);
});

test('Deployment와 최신 Status 양쪽 모두 Vercel 봇이 작성해야 한다', async () => {
  for (const author of [
    undefined,
    { ...creator, id: 42 },
    { ...creator, login: 'other[bot]' },
    { ...creator, type: 'User' },
  ]) {
    const d = fixture();
    d.deployment.creator = author;
    assert.equal(await d.read(), undefined);
    const f = fixture();
    f.statuses.unshift({ ...f.statuses[0], creator: author });
    assert.equal(await f.read(), undefined);
  }
});

test('다른 프로젝트·소유자, 브랜치 별칭과 유사 도메인은 거부한다', async () => {
  for (const host of [
    'other-a1b2c3d4e-demo-team.vercel.app',
    'sample-app-a1b2c3d4e-other.vercel.app',
    'sample-app-git-main-demo-team.vercel.app',
    'sample-app-a1b2c3d4e-demo-team.vercel.app.example.com',
  ]) {
    const f = fixture();
    f.statuses[0].environment_url = 'https://' + host;
    await assert.rejects(f.read(), { code: 'preview_host' });
  }
});

test('공용 호스트, 혼합 설정, 와일드카드와 불완전한 범위를 거부한다', () => {
  for (const option of [
    { host: 'vercel.app' },
    { host: 'example.com', vercel },
    { vercel: { project: 'app' } },
    { vercel: { ...vercel, scope: '*' } },
    { vercel: { ...vercel, project: 'app.' } },
    { vercel: null },
  ]) {
    assert.throws(() => policy({ environment, ...option }), { code: 'preview_config' });
  }
});

test('같은 HEAD와 환경에서 최신 배포의 작성자가 다르면 이전 Vercel 성공을 사용하지 않는다', async () => {
  const f = fixture();
  assert.ok(await f.read());
  f.deployments.unshift({
    ...f.deployment,
    id: f.deployment.id + 1,
    creator: { ...creator, id: 42, login: 'other[bot]' },
  });
  assert.equal(await f.read(), undefined);
});

test('최신 상태가 inactive이면 과거 성공 주소를 다시 게시하지 않는다', async () => {
  const f = fixture();
  f.statuses.unshift({ ...f.statuses[0], state: 'inactive' });
  assert.equal(await f.read(), undefined);
});
