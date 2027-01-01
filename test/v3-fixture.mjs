import { createHmac } from 'node:crypto';
import { project } from './fixtures.mjs';
import { runV3 } from '../src/pipeline.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';

export function fixture(t, name = 'automatic', n = 7, raw) {
  const { rt, local, hooks } = project(t, name, undefined, raw);
  const api = rt.repo,
    call = api.call;
  rt.issue = local.issue.number = n;
  const map = (p) =>
    p
      .replace('/issues/' + (n + 1) + '/comments', '/issues/8/comments')
      .replace('/issues/' + n + '/', '/issues/7/')
      .replace('/pulls/' + (n + 1), '/pulls/8')
      .replace(new RegExp('^/issues/' + n + '$'), '/issues/7');
  if (n !== 7 || name !== 'automatic' || !t.name.startsWith('이슈에서 검증'))
    hooks.runner = () => ({ ok: true, ms: 1 });
  local.issue.repository_url = 'https://api.github.com/repos/' + api.repo;
  local.issue.node_id = 'issue7';
  const list = api.list;
  api.list = async (p, k) => (p.startsWith('/actions/') ? (await api.call(p))[k] : list(map(p)));
  const events = local.issue.labels.map((label, i) => ({
    id: i + 1,
    event: 'labeled',
    label,
    actor: { login: 'maintainer' },
    created_at: '2026-01-01T00:00:00Z',
  }));
  api.call = async (path, ...args) => {
    path = map(path);
    if (path.startsWith('/deployments?')) return [];
    if (path.startsWith('/branches/'))
      return {
        name: rt.config.base,
        protected: true,
        commit: { sha: await api.head(rt.config.base) },
      };
    if (path.startsWith('/issues/7/events')) return events;
    if (path.startsWith('/issues/7/dependencies/') || path.startsWith('/issues/7/sub_issues'))
      return [];
    if (path.startsWith('/actions/')) {
      const sha = await api.head('ai/issue-' + n);
      const run = {
        id: 91,
        head_sha: sha,
        head_repository: { full_name: api.repo },
        event: 'pull_request',
        path: '.github/workflows/' + rt.config.ci.workflow,
        run_attempt: 1,
        status: local.ci === 'pending' ? 'in_progress' : 'completed',
        conclusion: local.ci === 'pending' ? null : local.ci === 'pass' ? 'success' : 'failure',
        pull_requests: [{ number: n + 1, head: { sha } }],
      };
      if (path.includes('/artifacts'))
        return {
          total_count: local.artifact ? 1 : 0,
          artifacts: local.artifact
            ? [
                {
                  id: local.artifact,
                  name: rt.config.preview.artifact,
                  expired: false,
                  expires_at: '2099-01-01T00:00:00Z',
                },
              ]
            : [],
        };
      if (path.includes('/jobs'))
        return {
          total_count: 1,
          jobs: [
            {
              id: 22,
              name: rt.config.ci.jobs[0],
              head_sha: sha,
              run_attempt: 1,
              conclusion: 'success',
            },
          ],
        };
      return { total_count: 1, workflow_runs: [run] };
    }
    const value = await call(path, ...args);
    if (path === '/pulls' && args[0] === 'POST') local.pr.number = n + 1;
    return value;
  };
  const run = (stage = 'issue', extra = {}) => runV3({ ...rt, ...extra }, stage, hooks);
  const read = () => new CheckpointJournal(api, n, rt.key).load();
  return { rt, local, run, read, hooks, events };
}

// Update a signed fixture as an older engine would have left it.
export function updateCheckpoint(f, update) {
  const [head, rest] = f.local.comment.body.split('-ai-state:');
  const [raw, tail] = rest.split(' -->');
  const blob = JSON.parse(Buffer.from(raw, 'base64').toString());
  const result = update(blob.engine);
  blob.signature = createHmac('sha256', f.rt.key).update(JSON.stringify(blob.engine)).digest('hex');
  const next = Buffer.from(JSON.stringify(blob)).toString('base64');
  f.local.comment.body = head + '-ai-state:' + next + ' -->' + tail;
  return result;
}

export function resign(f, id) {
  return updateCheckpoint(f, ({ approval }) => {
    const old = approval.models.id;
    approval.models.id = id;
    return old;
  });
}
