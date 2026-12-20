import { strict as assert } from 'node:assert';
import { Blocked } from './diagnostics.ts';
import { type Api, owner, prefix } from './github.ts';
import type { Pending } from './publish.ts';
import { documentPath } from './plan.ts';

const githubActions = 15368;

// Use enforced branch rules, not a guessed workflow name or an arbitrary green check.
export async function guidanceChecks(get: Api, p: Pending) {
  assert(
    !p.ci &&
      p.changes.has('AGENTS.md') &&
      [...p.changes.keys()].every((name) => name === 'AGENTS.md' || documentPath.test(name)),
    'configuration',
  );
  const path = prefix(p.repo);
  const rules = await get(
    path + 'rules/branches/' + encodeURIComponent(p.branch) + '?per_page=100',
  );
  const required = new Set<string>();
  if (!Array.isArray(rules) || rules.length >= 100) throw new Blocked('no-ci');
  for (const rule of rules) {
    if (rule.type !== 'required_status_checks') continue;
    for (const check of rule.parameters.required_status_checks) {
      if (
        check.integration_id !== githubActions ||
        typeof check.context !== 'string' ||
        !check.context.trim()
      )
        throw new Blocked('no-ci');
      required.add(check.context);
    }
  }
  if (!required.size) throw new Blocked('no-ci');
  const pr = await get(path + 'pulls/' + p.number);
  assert(pr.head.sha === p.sha && pr.base.sha === p.base && pr.state === 'open', 'unowned-pr');
  const data = await get(
    path + 'actions/runs?event=pull_request&head_sha=' + p.sha + '&per_page=100',
  );
  const runs = data.workflow_runs;
  assert(data.total_count === runs.length, 'ci-run');
  if (!runs.length) return false;
  const matched = new Set<string>();
  for (const run of runs) {
    // GitHub can omit PR associations. Still require a fresh same-repository run.
    assert(
      run.head_sha === p.sha &&
        run.head_branch === p.ref &&
        run.event === 'pull_request' &&
        run.head_repository?.full_name === owner + '/' + p.repo &&
        /^\.github\/workflows\/[^/]+\.ya?ml$/.test(run.path) &&
        Date.parse(run.created_at) >= Date.parse(pr.created_at) &&
        (run.pull_requests.length === 0 ||
          run.pull_requests.some((item: { number: number }) => item.number === p.number)),
      'ci-run',
    );
    if (run.status !== 'completed') return false;
    assert(run.conclusion === 'success', 'ci-run');
    const { jobs, total_count } = await get(path + 'actions/runs/' + run.id + '/jobs?per_page=100');
    assert(total_count === jobs.length, 'ci-jobs');
    for (const job of jobs) {
      if (!required.has(job.name)) continue;
      assert(
        !matched.has(job.name) &&
          job.head_sha === p.sha &&
          job.run_attempt === run.run_attempt &&
          job.status === 'completed' &&
          job.conclusion === 'success',
        'ci-jobs',
      );
      matched.add(job.name);
    }
  }
  assert(matched.size === required.size, 'ci-jobs');
  return true;
}
