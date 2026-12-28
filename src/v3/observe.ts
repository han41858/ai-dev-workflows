import { RateLimitError } from '../github/rate-limit.ts';
import { references } from '../dependencies.ts';
import { GitHub, has, type Json } from '../github/client.ts';
import { Halt, isSha, positive, requireThat, type Policy } from '../policy.ts';

type Source = Pick<GitHub, 'repo' | 'call'>;
function complete(condition: unknown): asserts condition {
  requireThat(condition, 'api_contract', '불완전한 GitHub 응답입니다.');
}

// A cache belongs to exactly one observation, never to a workflow or write.
function reader(api: Source) {
  const reads = new Map<string, Promise<Json | null>>();
  function call(path: string, method = 'GET', body?: unknown, optional = false) {
    complete(method === 'GET' && body === undefined);
    const id = optional ? 'optional:' + path : path;
    let pending = reads.get(id);
    if (!pending) {
      pending = api.call(path, 'GET', undefined, optional);
      reads.set(id, pending);
    }
    return pending;
  }
  async function list(path: string, key?: string): Promise<Json[]> {
    let total: number | undefined;
    // Reuse the GitHub client's pagination and check totals for Actions envelopes.
    const pages = {
      call: async (page: string) => {
        const value = await call(page);
        complete(value);
        if (key) {
          complete(Number.isSafeInteger(value.total_count) && value.total_count >= 0);
          complete(total === undefined || total === value.total_count);
          total = value.total_count;
        }
        return value;
      },
    };
    const rows = await GitHub.prototype.list.call(pages, path, key);
    complete(rows.every((v) => v && typeof v === 'object'));
    if (key)
      complete(
        total === rows.length &&
          rows.every((r) => positive(r.id)) &&
          new Set(rows.map((r) => r.id)).size === rows.length,
      );
    if (key === 'workflow_runs')
      complete(
        rows.every(
          (r) =>
            isSha(r.head_sha) &&
            r.head_repository?.full_name &&
            r.path &&
            r.event &&
            positive(r.run_attempt) &&
            r.status &&
            (r.status !== 'completed' || r.conclusion) &&
            Array.isArray(r.pull_requests) &&
            r.pull_requests.every((p: Json) => positive(p?.number) && isSha(p.head?.sha)),
        ),
      );
    return rows;
  }
  return { repo: api.repo, call, list };
}
type Reader = ReturnType<typeof reader>;
const sorted = (numbers: Set<number>) => [...numbers].sort((a, b) => a - b);

function issueRecord(repo: string, item: Json | null, n?: number): asserts item is Json {
  requireThat(
    !item?.pull_request &&
      (!item?.repository_url || item.repository_url === 'https://api.github.com/repos/' + repo),
    'dependency',
    '같은 저장소의 이슈만 참조하세요.',
  );
  complete(
    item &&
      positive(item.number) &&
      (n === undefined || item.number === n) &&
      typeof item.repository_url === 'string' &&
      item.repository_url === 'https://api.github.com/repos/' + repo &&
      Array.isArray(item.labels) &&
      item.labels.every((l: Json) => l?.name) &&
      ['open', 'closed'].includes(item.state) &&
      typeof item.title === 'string' &&
      (item.body === null || typeof item.body === 'string'),
  );
}
async function issue(r: Reader, n: number) {
  const value = await r.call('/issues/' + n);
  issueRecord(r.repo, value, n);
  return value;
}
async function pull(r: Reader, n: number) {
  const value = await r.call('/pulls/' + n);
  complete(
    value &&
      value.number === n &&
      isSha(value.head?.sha) &&
      isSha(value.base?.sha) &&
      value.head?.ref &&
      value.base?.ref &&
      value.head.repo?.full_name &&
      value.base.repo?.full_name &&
      typeof value.merged === 'boolean' &&
      ['open', 'closed'].includes(value.state),
  );
  return value;
}
async function dependency<T>(read: Promise<T>) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof Halt && error.code === 'github_404')
      throw new Halt('dependency_not_found', '선행 대상의 번호와 접근 권한을 확인하세요.');
    throw error;
  }
}
const guardedLabels = new Set([
  'ai:develop',
  'ai:develop:claude',
  'ai:sequential',
  'ai:stop',
  'preview',
  'ai:manual-merge',
]);
async function events(r: Reader, n: number) {
  const rows = await r.list('/issues/' + n + '/events');
  complete(
    rows.every(
      (v) =>
        positive(v.id) &&
        v.event &&
        (!['labeled', 'unlabeled'].includes(v.event) ||
          (v.label?.name &&
            (!guardedLabels.has(v.label.name) ||
              (typeof v.actor?.login === 'string' && v.actor.login.length > 0)))),
    ),
  );
  return rows;
}

type Prefetch = (rows: Json[]) => Promise<unknown>;
async function graph(r: Reader, root: Json, body: boolean, prefetch?: Prefetch) {
  const path = '/issues/' + root.number;
  const children = await r.list(path + '/sub_issues');
  if (root.sub_issues_summary)
    complete(root.sub_issues_summary.total === new Set(children.map((child) => child.number)).size);
  requireThat(!children.length && !has(root, 'ai:sequential'), 'parent', '상위 이슈입니다.');
  const parent = await r.call(path + '/parent', 'GET', undefined, true);
  if (parent === null) complete(!root.parent_issue_url);
  let order: number[] = [];
  if (parent !== null) {
    issueRecord(r.repo, parent);
    if (has(parent, 'ai:sequential')) {
      const siblings = await r.list('/issues/' + parent.number + '/sub_issues');
      for (const sibling of siblings) {
        issueRecord(r.repo, sibling);
        complete(Number.isSafeInteger(sibling.sub_issues_summary?.total));
        requireThat(
          sibling.sub_issues_summary.total === 0 && !has(sibling, 'ai:sequential'),
          'nested',
          '중첩된 하위 이슈입니다.',
        );
      }
      if (parent.sub_issues_summary) complete(parent.sub_issues_summary.total === siblings.length);
      order = siblings.map((s) => s.number);
      complete(order.includes(root.number) && new Set(order).size === order.length);
    }
  }
  const visiting = new Set<number>();
  const nodes = new Map<number, { issue: Json; issues: number[]; pulls: number[] }>();
  async function visit(item: Json) {
    const n = item.number;
    if (nodes.has(n)) return;
    visiting.add(n);
    const refs = body ? references(item) : { issues: new Set<number>(), pulls: new Set<number>() };
    const native = await r.list('/issues/' + n + '/dependencies/blocked_by');
    for (const d of native) {
      issueRecord(r.repo, d);
      refs.issues.add(d.number);
    }
    const summary = item.issue_dependencies_summary;
    if (summary) {
      // The endpoint includes closed predecessors. blocked_by counts open blockers only.
      const unique = new Map(native.map((d) => [d.number, d.state]));
      complete(
        summary.total_blocked_by === unique.size &&
          summary.blocked_by === [...unique.values()].filter((state) => state === 'open').length,
      );
    }
    // Earlier siblings inherit the order too. A reverse edge creates an implicit cycle.
    const index = order.indexOf(n);
    if (index > 0) for (const prior of order.slice(0, index)) refs.issues.add(prior);
    const issues = sorted(refs.issues);
    for (const child of issues) {
      requireThat(!visiting.has(child), 'dependency_cycle', '선행 관계가 순환합니다.');
      requireThat(
        !order.includes(child) || order.indexOf(child) < order.indexOf(root.number),
        'dependency_order',
        '후속 작업에 의존합니다.',
      );
    }
    // A listed row already carries the node id. Other references are read once first.
    const waiting = issues.filter((child) => !nodes.has(child));
    if (prefetch && waiting.length > 1) {
      const rows = [];
      for (const child of waiting)
        rows.push(native.find((d) => d.number === child) ?? (await dependency(issue(r, child))));
      await prefetch(rows);
    }
    for (const child of issues) await visit(await dependency(issue(r, child)));
    visiting.delete(n);
    nodes.set(n, { issue: item, issues, pulls: sorted(refs.pulls) });
  }
  await visit(root);
  const { issues, pulls } = nodes.get(root.number)!;
  const priorPulls = [];
  for (const n of pulls) priorPulls.push(await dependency(pull(r, n)));
  return {
    parent,
    parentEvents: parent ? await events(r, parent.number) : [],
    nodes: [...nodes.values()],
    priorPulls,
    relations: { parent: parent?.number ?? null, order, issues, pulls },
  };
}

async function preview(r: Reader, c: Policy, sha: string, run?: Json) {
  const p = c.preview;
  if (!p) return null;
  if ('artifact' in p) {
    if (!run) return null;
    const artifacts = await r.list('/actions/runs/' + run.id + '/artifacts', 'artifacts');
    complete(
      artifacts.every(
        (a) =>
          a.name && typeof a.expired === 'boolean' && Number.isFinite(Date.parse(a.expires_at)),
      ),
    );
    return { artifacts };
  }
  const deployments = await r.list(
    '/deployments?sha=' + sha + '&environment=' + encodeURIComponent(p.environment),
  );
  complete(deployments.every((d) => positive(d.id) && isSha(d.sha) && d.environment));
  const deployment = deployments.find((d) => d.sha === sha && d.environment === p.environment);
  if (!deployment) return null;
  const statuses = await r.list('/deployments/' + deployment.id + '/statuses');
  complete(statuses.every((s) => positive(s.id) && s.state));
  return { deployment, status: statuses[0] ?? null };
}
async function candidate(r: Reader, c: Policy, n: number, requested: boolean) {
  const pr = await pull(r, n);
  const sha = pr.head.sha;
  // Includes the strict merged-HEAD fallback. Never select a job from an older attempt.
  const run = await GitHub.prototype.ciRun.call(r, c, sha, n);
  const jobs =
    run?.status === 'completed' && run.conclusion === 'success'
      ? await r.list('/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs', 'jobs')
      : [];
  complete(
    jobs.every(
      (j) => j.head_sha === sha && j.run_attempt === run?.run_attempt && j.name && j.conclusion,
    ),
  );
  return { pr, run: run ?? null, jobs, preview: requested ? await preview(r, c, sha, run) : null };
}

// Internal facts only. A caller must observe again before acting and verify
// approval, signatures, checks and preview provenance separately.
export async function observe(
  api: Source,
  c: Policy,
  n: number,
  pr?: number,
  savedPreview = false,
  prefetch?: Prefetch,
) {
  try {
    requireThat(
      api.repo === c.repository && positive(n) && (pr === undefined || positive(pr)),
      'target',
      '대상 이슈와 PR을 확인하세요.',
    );
    const r = reader(api);
    const root = await issue(r, n);
    const base = await r.call('/branches/' + encodeURIComponent(c.base));
    complete(
      base &&
        base.name === c.base &&
        isSha(base.commit?.sha) &&
        typeof base.protected === 'boolean',
    );
    const history = await events(r, n);
    const previewRequested =
      savedPreview || has(root, 'preview') || history.some((e) => e.label?.name === 'preview');
    return {
      previewRequested,
      kind: 'observed' as const,
      issue: root,
      base,
      events: history,
      ...(await graph(r, root, c.dependencies?.body === true, prefetch)),
      candidate: pr === undefined ? null : await candidate(r, c, pr, previewRequested),
    };
  } catch (error) {
    if (error instanceof RateLimitError) throw error;
    if (
      error instanceof SyntaxError ||
      (error instanceof Halt && ['api_contract', 'pagination'].includes(error.code))
    )
      return { kind: 'partial' as const, code: 'api_contract' };
    if (error instanceof Halt && !error.code.startsWith('github_'))
      return { kind: 'invalid' as const, code: error.code };
    return {
      kind: 'unavailable' as const,
      code: error instanceof Halt ? error.code : 'github_unavailable',
    };
  }
}
