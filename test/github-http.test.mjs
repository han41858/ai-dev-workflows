import { spawnSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { HttpCounts } from '../src/github/http-counts.ts';
import { GitHub } from '../src/github/client.ts';

test('HTTP 전송 횟수는 페이지·재시도·GraphQL과 실패를 포함하고 원본 값은 제외한다', async (t) => {
  let sent = 0;
  const server = createServer((req, res) => {
    sent++;
    if (sent === 1) return req.socket.destroy();
    if (sent === 5) res.statusCode = 403;
    res.end(
      JSON.stringify(
        sent === 2
          ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))
          : sent === 4
            ? { data: { node: { lastEditedAt: null } } }
            : [],
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const counts = new HttpCounts();
  const send = async (url, options) =>
    fetch('http://127.0.0.1:' + server.address().port + new URL(url).pathname, options);
  const api = new GitHub('private/project', 'credential', send, counts);
  counts.stage = 'v3-reconcile';
  await api.list('/issues/777/events?key=secret');
  counts.stage = 'v3-issue';
  await api.lastEdit('hidden');
  await assert.rejects(
    new GitHub('private/project', 'pat', send, counts).call('/issues/777/comments', 'POST', {
      body: 'sensitive',
    }),
  );
  const result = counts.summary();
  assert.equal(sent, 5);
  assert.equal(result.total, sent);
  assert.deepEqual(result.requests, [
    { stage: 'v3-reconcile', method: 'GET', route: '/issues/:id/events', count: 3, retries: 1 },
    { stage: 'v3-issue', method: 'POST', route: '/graphql', count: 1, retries: 0 },
    { stage: 'v3-issue', method: 'POST', route: '/issues/:id/comments', count: 1, retries: 0 },
  ]);
  counts.stage = 'private';
  counts.record('/branches/secret?token=pat', 'SECRET');
  counts.record('/unlisted/secret', 'GET');
  assert.doesNotMatch(
    JSON.stringify(counts.summary()),
    /777|private|project|secret|hidden|sensitive|pat|credential|unlisted/i,
  );
});

test('CLI가 설정 확인 중 중단돼도 전송 요약을 한 번 남긴다', () => {
  const result = spawnSync(process.execPath, ['src/cli.ts'], { env: {}, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), { event: 'github_http', total: 0, requests: [] });
});
