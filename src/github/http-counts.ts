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
const stages = new Set([
  'select',
  'develop',
  'complete',
  'reconcile',
  'mixed-reconcile',
  'v3-issue',
  'v3-merge',
  'v3-followup',
]);
type Row = { stage: string; method: string; route: string; count: number; retries: number };
export class HttpCounts {
  stage = 'setup';
  private rows = new Map<string, Row>();
  record(path: string, verb: string, retry = false) {
    const stage = stages.has(this.stage) ? this.stage : 'other';
    const method = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(verb) ? verb : 'other';
    const key = path.split('?', 1)[0] || '/';
    const route = routes.find((r) => r.pattern.test(key))?.route ?? 'other';
    const id = [stage, method, route].join(' ');
    const row = this.rows.get(id) ?? { stage, method, route, count: 0, retries: 0 };
    row.count++;
    if (retry) row.retries++;
    this.rows.set(id, row);
  }
  summary() {
    const requests = Array.from(this.rows.values(), (row) => ({ ...row }));
    return {
      event: 'github_http',
      total: requests.reduce((sum, row) => sum + row.count, 0),
      requests,
    };
  }
}
