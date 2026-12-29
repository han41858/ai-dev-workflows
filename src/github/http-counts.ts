// Only static templates leave the client. Never retain request URLs, headers or payloads.
const routes = [
  '/',
  '/graphql',
  '/contents/.github/ai-development.json',
  '/issues',
  '/issues/:id',
  '/issues/:id/events',
  '/issues/:id/comments',
  '/issues/comments/:id',
  '/issues/:id/parent',
  '/issues/:id/sub_issues',
  '/issues/:id/dependencies/blocked_by',
  '/pulls',
  '/pulls/:id',
  '/pulls/:id/merge',
  '/pulls/:id/reviews',
  '/pulls/:id/files',
  '/collaborators/:login/permission',
  '/branches/:ref',
  '/rules/branches/:ref',
  '/git/ref/heads/:ref',
  '/git/refs/heads/:ref',
  '/commits/:sha/pulls',
  '/compare/:range',
  '/actions/runs',
  '/actions/runs/:id',
  '/actions/runs/:id/artifacts',
  '/actions/runs/:id/attempts/:attempt/jobs',
  '/actions/jobs/:id/logs',
  '/actions/workflows/:workflow/runs',
  '/actions/workflows/:workflow/dispatches',
  '/actions/artifacts/:id',
  '/deployments',
  '/deployments/:id/statuses',
].map((route) => ({
  route,
  pattern: new RegExp(
    '^' + route.replaceAll('.', '\\.').replace(/:ref$/, '[^?]+').replace(/:\w+/g, '[^/?]+') + '$',
  ),
}));
const stages = new Set(['v3-reconcile', 'v3-issue', 'v3-merge', 'v3-followup']);
type Row = {
  stage: string;
  method: string;
  route: string;
  count: number;
  retries: number;
  notModified?: number;
  // Attempts from send to headers, plus reading the final successful body.
  requestMs: number;
  // Actual pauses between attempts. Never part of requestMs.
  retryWaitMs: number;
};
export class HttpCounts {
  stage = 'setup';
  private rows = new Map<string, Row>();
  private measured = 0;
  private cost = 0;
  private quotas = new Map<string, { remaining: number; reset: number }>();
  observe(resource: 'core' | 'graphql', headers: Headers, role: 'reader' | 'publisher') {
    const left = headers?.get?.('x-ratelimit-remaining'),
      reset = headers?.get?.('x-ratelimit-reset');
    if (left && reset && /^\d{1,12}$/.test(left) && /^\d{1,12}$/.test(reset)) {
      this.quotas.set(role + '_' + resource, { remaining: Number(left), reset: Number(reset) });
    }
  }
  charge(cost: unknown) {
    if (typeof cost === 'number' && Number.isSafeInteger(cost) && cost >= 0) {
      this.measured++;
      this.cost += cost;
    }
  }
  get safeStage() {
    return stages.has(this.stage) ? this.stage : 'other';
  }
  record(path: string, verb: string, retry = false) {
    const stage = this.safeStage;
    const method = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(verb) ? verb : 'other';
    const key = path.split('?', 1)[0] || '/';
    const route = routes.find((r) => r.pattern.test(key))?.route ?? 'other';
    const id = [stage, method, route].join(' ');
    const row: Row = this.rows.get(id) ?? {
      stage,
      method,
      route,
      count: 0,
      retries: 0,
      requestMs: 0,
      retryWaitMs: 0,
    };
    row.count++;
    if (retry) row.retries++;
    this.rows.set(id, row);
    // The caller adds durations to the row, so a later stage change cannot move them.
    return row;
  }
  summary() {
    const requests = Array.from(this.rows.values(), (row) => ({
      ...row,
      requestMs: Math.round(row.requestMs),
      retryWaitMs: Math.round(row.retryWaitMs),
    }));
    const sum = (key: 'count' | 'retries' | 'requestMs' | 'retryWaitMs') =>
      requests.reduce((total, row) => total + row[key], 0);
    const graph = requests.reduce((n, r) => n + (r.route === '/graphql' ? r.count : 0), 0);
    const notModified = requests.reduce((n, row) => n + (row.notModified ?? 0), 0);
    return {
      event: 'github_http',
      ...(requests.length
        ? {
            rest: { requests: sum('count') - graph, notModified },
            graphql: {
              requests: graph,
              measured: this.measured,
              cost: this.measured ? this.cost : null,
            },
            quotas: Object.fromEntries(this.quotas),
          }
        : {}),
      ...(notModified ? { notModified } : {}),
      total: sum('count'),
      initial: sum('count') - sum('retries'),
      retries: sum('retries'),
      requestMs: sum('requestMs'),
      retryWaitMs: sum('retryWaitMs'),
      requests,
    };
  }
}
