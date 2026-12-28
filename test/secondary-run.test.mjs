import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v3-fixture.mjs';
import { GitHub } from '../src/github/client.ts';

// Real clients over a simulated transport, split into reader and publisher as the CLI does.
function transport(t, same) {
  const f = fixture(t);
  const api = f.rt.repo;
  const base = '/repos/' + api.repo;
  const w = { sent: [], limited: false, exhausted: false, block: undefined };
  const reply = (body, status = 200, headers = {}) =>
    Response.json(body, { status, headers: { 'x-ratelimit-remaining': '5000', ...headers } });
  const comment = () => ({ ...structuredClone(f.local.comment), node_id: 'IC_1' });
  function graph({ query, variables }) {
    if (variables.ids || variables.owner) return { errors: [{}] };
    if (query.includes('markPullRequestReadyForReview')) {
      f.local.pr.draft = false;
      return { data: { markPullRequestReadyForReview: { pullRequest: { id: variables.id } } } };
    }
    if (variables.id !== 'IC_1') return { data: { node: { lastEditedAt: null } } };
    if (query.startsWith('mutation')) {
      f.local.comment.body = variables.body;
      const issueComment = { id: 'IC_1', body: variables.body };
      return { data: { updateIssueComment: { issueComment } } };
    }
    return {
      data: {
        node: {
          id: 'IC_1',
          fullDatabaseId: '1',
          body: f.local.comment.body,
          author: { __typename: 'Bot', login: 'github-actions' },
          issue: { number: 7 },
          repository: { nameWithOwner: api.repo },
        },
      },
    };
  }
  const client = (role, token) =>
    new GitHub(api.repo, token, async (url, options) => {
      const { pathname, search } = new URL(url);
      const { method } = options;
      const body = options.body && JSON.parse(options.body);
      const path = decodeURIComponent(pathname.slice(base.length));
      if (w.limited)
        w.sent.push([role, pathname === '/graphql' ? 'graphql' : method + ' ' + path].join(' '));
      if (!w.limited && w.block?.(role, path, f)) {
        w.limited = true;
        return reply({ message: '' }, 429, {
          'x-ratelimit-remaining': '10',
          'retry-after': '900',
        });
      }
      if (pathname === '/graphql') return reply(graph(body));
      if (w.limited && w.exhausted)
        return reply({ message: 'API rate limit exceeded' }, 403, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 300),
        });
      if (!path)
        return reply({
          full_name: api.repo,
          default_branch: f.rt.config.base,
          permissions: { push: true },
        });
      const ref = /^\/git\/ref\/heads\/(.+)$/.exec(path);
      if (ref) {
        const sha = await api.head(ref[1]);
        return sha ? reply({ object: { sha } }) : reply({}, 404);
      }
      if (path.startsWith('/collaborators/')) return reply({ permission: 'write' });
      const query = search.replace(/[?&]per_page=100&page=1$/, '');
      if (query !== search && !path.startsWith('/actions/')) {
        const rows = await api.list(path + query);
        return reply(path === '/issues/7/comments' && rows.length ? [comment()] : rows);
      }
      const value = await api.call(path + query, method, body);
      if (value === null) return reply({}, 404);
      return reply(value === f.local.comment || value?.id === 1 ? comment() : value);
    });
  const repo = client('reader', 'reader-token');
  const pub = client('publisher', same ? 'reader-token' : 'publisher-token');
  const run = (stage) => f.run(stage, { repo, pub });
  return { ...f, w, run };
}
const block = (role, path) => role === 'publisher' && path === '';
for (const name of ['개발 전 게시 권한', '머지 예약 뒤 게시 권한'])
  for (const [same, exhausted] of [
    [true, false],
    [true, true],
    [false, true],
    [false, false],
  ])
    test(
      [name, same ? '같은 토큰' : '다른 토큰', exhausted ? 'REST 소진' : 'REST 정상'].join(' · '),
      async (t) => {
        t.mock.method(console, 'error', () => {});
        const f = transport(t, same);
        const merge = name.startsWith('머지');
        const stage = merge ? 'merge' : 'issue';
        if (merge) assert.equal((await f.run('issue')).action, 'queue_merge');
        Object.assign(f.w, { exhausted, block });
        const start = Date.now();
        const { reason } = await f.run(stage);
        assert.equal(reason, 'github_rate_limit');
        assert.ok(f.w.limited);
        if (same) assert.deepEqual(f.w.sent, []);
        assert.ok(
          !f.w.sent.some((x) => x.includes('graphql') || x.startsWith('publisher')),
          f.w.sent,
        );
        assert.equal(f.local.mergeCount, 0);
        const { execution } = await f.read();
        if (!same && !exhausted) {
          // The reader has its own limit and records the wait over REST.
          assert.ok(execution.retryAt >= start + 900000);
          assert.equal(execution.reservation, undefined);
        } else {
          assert.equal(execution.retryAt, undefined);
          assert.equal(execution.reservation?.kind, merge ? 'merge' : undefined);
        }
        Object.assign(f.w, { limited: false, block: undefined });
        const now = Date.now;
        t.mock.method(Date, 'now', () => now() + 901000);
        if (same || exhausted) {
          // The wait could not be recorded, so the next run neither repeats nor assumes anything.
          if (merge) await assert.rejects(f.run('issue'), { code: 'uncertain' });
          else assert.equal((await f.run('issue')).reason, 'resume_required');
          assert.equal(f.local.mergeCount, 0);
          return;
        }
        assert.equal((await f.run('issue')).action, 'queue_merge');
        if (!merge) return;
        await f.run('merge');
        assert.equal(f.local.mergeCount, 1);
      },
    );
