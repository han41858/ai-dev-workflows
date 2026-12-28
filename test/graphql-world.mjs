import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GitHub } from '../src/github/client.ts';
import { HttpCounts } from '../src/github/http-counts.ts';
import { CheckpointJournal } from '../src/github/checkpoint.ts';
import { reconcileV3 } from '../src/reconcile.ts';
import { current } from '../src/v3/live.ts';
import { profileFor } from '../src/model/profile.ts';
import { scope } from '../src/dependencies.ts';
import { hash, parsePolicy, proof } from '../src/policy.ts';

const sha = (x) => createHash('sha1').update(String(x)).digest('hex');
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();

// Six finished predecessors, ten recently finished issues, four PRs whose CI ended together
// and two issues waiting for every predecessor. Both transports read the same rows.
export async function world(t) {
  process.env.AI_CODEX_MODEL = 'test-codex';
  process.env.AI_CLAUDE_MODEL = 'test-claude';
  t.mock.method(console, 'error', () => {});
  const raw = JSON.stringify({
    ...JSON.parse(readFileSync('examples/automatic/ai-development.json', 'utf8')),
    dependencies: { body: true, githubCompletion: true },
    preview: undefined,
  });
  const config = parsePolicy(raw),
    key = 'k'.repeat(48),
    policy = hash(raw),
    R = config.repository,
    root = 'https://api.github.com/repos/' + R;
  const repo = { full_name: R };
  // Same tip as every record, so finished CI leads to a merge turn instead of a base refresh.
  const tip = sha('tip'),
    base = tip;
  const issues = new Map(),
    comments = new Map(),
    pulls = new Map(),
    closing = new Map(),
    runs = [];
  const w = { config, key, issues, comments, pulls, closing, runs, dispatched: [], rest: [] };
  Object.assign(w, { queries: 0, remaining: 1000, writer: 'write', reset: Date.now() + 3000000 });
  let ids = 8143793720;
  const labels = [{ name: 'ai:develop' }];
  const add = (n, extra) => {
    issues.set(n, {
      id: n,
      number: n,
      node_id: 'I' + n,
      title: '작업 ' + n,
      body: '본문\r\n둘째 줄',
      state: 'open',
      state_reason: null,
      labels: structuredClone(labels),
      repository_url: root,
      updated_at: ago(30),
      deps: [],
      ...extra,
    });
    comments.set(n, []);
  };
  const post = (n, body) => {
    const row = {
      id: ++ids,
      body,
      user: { login: 'github-actions[bot]', type: 'Bot' },
      created_at: ago(5),
      updated_at: new Date().toISOString(),
    };
    comments.get(n).push(row);
    return row;
  };
  const candidate = (n, extra) => {
    pulls.set(n + 1000, {
      number: n + 1000,
      state: 'open',
      draft: false,
      merged: false,
      merge_commit_sha: null,
      merged_at: null,
      created_at: ago(300),
      body: '<!-- ai-dev-workflows ' + R + ' issue ' + n + ' -->',
      head: { ref: 'ai/issue-' + n, sha: sha('h' + n), repo },
      base: { ref: config.base, sha: base, repo },
      ...extra,
    });
    runs.push({
      id: 7000 + n,
      event: 'pull_request',
      status: 'completed',
      conclusion: 'success',
      run_attempt: 1,
      head_sha: sha('h' + n),
      path: '.github/workflows/' + config.ci.workflow,
      head_repository: repo,
      pull_requests: [{ number: n + 1000, head: { sha: sha('h' + n) } }],
    });
  };
  w.record = async (n, extra) => {
    let body;
    const api = {
      repo: R,
      list: async () => [],
      call: async (_, method, data) => {
        ({ body } = data);
        return { id: 1, user: { login: 'github-actions[bot]' }, body };
      },
    };
    const checked = proof(base, sha('h' + n));
    await new CheckpointJournal(api, n, key).save({
      version: 1,
      repo: R,
      issue: n,
      approval: n * 10,
      developer: 'codex',
      models: profileFor(config, 'codex'),
      scope: scope(issues.get(n)),
      policy,
      updatedAt: ago(40),
      counts: { requests: 2 },
      runId: 12,
      attempt: 1,
      base,
      head: sha('h' + n),
      pullNumber: n + 1000,
      validated: checked,
      reviewed: checked,
      ...extra,
    });
    return body;
  };
  const finish = async (n, signed = true) => {
    add(n, { state: 'closed', state_reason: 'completed', ...(signed ? {} : { labels: [] }) });
    candidate(n, {
      state: 'closed',
      merged: true,
      merged_at: ago(90),
      merge_commit_sha: sha('m' + n),
    });
    closing.set(n, [n + 1000]);
    if (signed)
      post(
        n,
        await w.record(n, { status: 'completed', phase: 'completion', mergedSha: sha('m' + n) }),
      );
  };
  for (const n of [101, 102, 103]) await finish(n);
  for (const n of [104, 105, 106]) await finish(n, false);
  for (let n = 201; n <= 207; n++) await finish(n);

  const row = ({ deps, kids = [], ...item }) => ({
    ...item,
    comments: comments.get(item.number).length,
    sub_issues_summary: { total: kids.length },
    issue_dependencies_summary: {
      blocked_by: deps.filter((n) => issues.get(n).state === 'open').length,
      total_blocked_by: deps.length,
    },
  });
  function rest(path, query, method, body) {
    const n = Number(/\/(\d+)/.exec(path)?.[1]);
    if (/^\/issues\/\d+$/.test(path)) {
      if (method === 'PATCH') Object.assign(issues.get(n), body);
      return row(issues.get(n));
    }
    if (path === '/issues') {
      const [label, state] = [query.get('labels'), query.get('state')];
      return [...issues.values()]
        .filter((i) => i.state === state && (!label || i.labels.some((l) => l.name === label)))
        .map(row);
    }
    if (path.endsWith('/comments')) {
      return method === 'POST' ? post(n, body.body) : comments.get(n);
    }
    if (path.endsWith('/events'))
      return (
        issues.get(n).events ??
        issues.get(n).labels.map((label) => ({
          id: n * 10,
          event: 'labeled',
          label,
          actor: { login: 'maintainer' },
          created_at: ago(800),
        }))
      );
    if (path.endsWith('/sub_issues'))
      return (issues.get(n).kids ?? []).map((k) => row(issues.get(k)));
    if (path.endsWith('/blocked_by')) return issues.get(n).deps.map((d) => row(issues.get(d)));
    if (path.startsWith('/pulls/')) return pulls.get(n);
    if (path === '/pulls') return [];
    if (path.startsWith('/branches/'))
      return { name: config.base, protected: true, commit: { sha: tip } };
    if (path.startsWith('/git/ref/')) return { object: { sha: tip } };
    if (path.startsWith('/contents/'))
      return { type: 'file', content: Buffer.from(raw).toString('base64') };
    if (path.startsWith('/collaborators/')) return { permission: w.writer };
    if (path.startsWith('/compare/'))
      return { status: 'ahead', merge_base_commit: { sha: path.slice(9, 49) } };
    if (path.startsWith('/rules/'))
      return [
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: config.ci.jobs.map((context) => ({ context })),
          },
        },
      ];
    if (path.endsWith('/jobs')) {
      const run = runs.find((r) => r.id === n);
      const jobs = config.ci.jobs.map((name, i) => ({
        id: n * 10 + i,
        name,
        head_sha: run.head_sha,
        run_attempt: 1,
        conclusion: 'success',
      }));
      return { total_count: jobs.length, jobs };
    }
    if (path.endsWith('/dispatches')) {
      w.dispatched.push(Number(body.inputs.issue));
      return null;
    }
    if (path.endsWith('/runs')) {
      const rows = runs.filter((r) => r.head_sha === query.get('head_sha'));
      return { total_count: rows.length, workflow_runs: rows };
    }
  }
  const page = (nodes) => ({
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false },
    nodes,
  });
  const issueNode = (i) => ({
    __typename: 'Issue',
    id: i.node_id,
    number: i.number,
    title: i.title,
    state: i.state.toUpperCase(),
    stateReason: i.state_reason?.toUpperCase() ?? null,
    updatedAt: i.updated_at,
    lastEditedAt: null,
    repository: { nameWithOwner: R },
    labels: page(i.labels.map(({ name }) => ({ name }))),
    parent: null,
    subIssues: { totalCount: i.kids?.length ?? 0 },
    blockedBy: { totalCount: i.deps.length },
    comments: page(
      comments.get(i.number).map((c) => ({
        fullDatabaseId: String(c.id),
        createdAt: c.created_at,
        updatedAt: c.updated_at,
        author: { __typename: c.user.type, login: c.user.login.replace('[bot]', '') },
        body: c.body,
      })),
    ),
    closedByPullRequestsReferences: page(
      (closing.get(i.number) ?? []).map((number) => ({ number, repository: { nameWithOwner: R } })),
    ),
  });
  const pullNode = (p) => ({
    __typename: 'PullRequest',
    number: p.number,
    state: p.merged ? 'MERGED' : p.state.toUpperCase(),
    merged: p.merged,
    isDraft: p.draft,
    body: p.body,
    createdAt: p.created_at,
    mergedAt: p.merged_at,
    repository: { nameWithOwner: R },
    headRefName: p.head.ref,
    headRefOid: p.head.sha,
    headRepository: { nameWithOwner: R },
    baseRefName: p.base.ref,
    baseRefOid: p.base.sha,
    baseRepository: { nameWithOwner: R },
    mergeCommit: p.merge_commit_sha && { oid: p.merge_commit_sha },
    mergedBy: { __typename: 'User', login: 'maintainer' },
  });
  function graph({ query, variables }) {
    const data = { rateLimit: { cost: 1 } };
    if (variables.ids)
      data.nodes = variables.ids.map((id) => {
        const node = issueNode([...issues.values()].find((i) => i.node_id === id));
        return w.issueNode ? w.issueNode(node) : node;
      });
    else if (variables.owner) {
      data.repository = {};
      for (const [, n] of query.matchAll(/pullRequest\(number:(\d+)\)/g)) {
        const node = pullNode(pulls.get(Number(n)));
        data.repository['p' + n] = w.pullNode ? w.pullNode(node) : node;
      }
    } else {
      const item = [...issues.values()].find((i) => i.node_id === variables.id);
      data.node = { lastEditedAt: null, ...issueNode(item) };
    }
    return {
      data,
      ...(w.errors && (variables.ids || variables.owner)
        ? { errors: [{ message: 'partial' }] }
        : {}),
    };
  }
  const reply = (value, status = 200) =>
    new Response(status === 204 ? null : JSON.stringify(value), {
      status,
      headers: w.unknown
        ? {}
        : {
            'x-ratelimit-remaining': String(w.remaining),
            'x-ratelimit-reset': String(Math.floor(w.reset / 1000)),
          },
    });
  w.client = () => {
    const api = new GitHub(
      R,
      'fixture',
      async (url, options) => {
        const { pathname, searchParams } = new URL(url);
        const body = options.body && JSON.parse(options.body);
        if (pathname === '/graphql') {
          w.queries++;
          const res = reply(graph(body));
          if (w.graphRemaining !== undefined)
            res.headers.set('x-ratelimit-remaining', String(w.graphRemaining));
          return res;
        }
        const path = decodeURIComponent(pathname.slice(('/repos/' + R).length));
        w.rest.push(options.method + ' ' + path);
        w.onRest?.(path);
        if (w.remaining < 1) return reply({ message: 'API rate limit exceeded' }, 403);
        w.remaining--;
        const value = rest(path, searchParams, options.method, body);
        if (w.etags && options.method === 'GET' && value !== undefined) {
          const tag = '"' + sha(JSON.stringify(value)) + '"';
          if (new Headers(options.headers).get('if-none-match') === tag) {
            w.remaining++;
            w.notModified++;
            return new Response(null, { status: 304, headers: reply(null).headers });
          }
          const response = reply(value);
          response.headers.set('etag', tag);
          return response;
        }
        return value === undefined ? reply({}, 404) : reply(value, value === null ? 204 : 200);
      },
      new HttpCounts(),
    );
    return api;
  };
  w.observe = (issue, record, reader) =>
    current(
      { repo: reader ?? w.client(), issue, key, config, policySHA: policy, attempt: 1 },
      record,
      false,
    );
  const active = [301, 302, 303, 304],
    waiting = [401, 402];
  for (const n of [...active, ...waiting]) {
    add(n, { deps: waiting.includes(n) || n === 301 ? [101, 102, 103, 104, 105, 106] : [] });
    if (active.includes(n)) candidate(n);
    const first = await current(
      {
        repo: w.client(),
        issue: n,
        key,
        config,
        policySHA: policy,
        attempt: 1,
        triggerLabel: 'ai:develop',
      },
      null,
      false,
    );
    const { plan } = first.decision.target;
    post(
      n,
      await w.record(n, {
        plan,
        ...(active.includes(n)
          ? { status: 'waiting_ci', phase: 'ci', reasonCode: 'ci_running' }
          : {
              status: 'waiting_dependency',
              phase: 'preflight',
              reasonCode: 'predecessor',
              counts: {},
              base: undefined,
              head: undefined,
              pullNumber: undefined,
              validated: undefined,
              reviewed: undefined,
            }),
      }),
    );
  }
  w.parent = (n, kids) => add(n, { kids, labels: [] });
  w.reads = (part) => w.rest.filter((x) => x.startsWith('GET ') && x.includes(part));
  w.clear = () => {
    w.rest.length = 0;
    w.queries = 0;
    w.notModified = 0;
    w.remaining = 1000;
  };
  w.scan = async (now = Date.now()) => {
    const lines = [];
    const result = await reconcileV3(w.client(), config, key, policy, (x) => lines.push(x), now, {
      automatic: true,
    }).catch((error) => error);
    return { result, text: lines.join('\n') };
  };
  w.clear();
  return w;
}
