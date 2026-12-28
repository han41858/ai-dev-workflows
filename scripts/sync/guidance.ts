import {
  completeList,
  identifyRun,
  requireCheck,
  success,
  verifyRun,
  type Detail,
} from './check-detail.ts';
import { strict as assert } from 'node:assert';
import { Blocked } from './diagnostics.ts';
import { type Api, prefix } from './github.ts';
import type { Pending } from './publish.ts';
import { documentPath } from './plan.ts';

const githubActions = 15368;

// Use enforced branch rules, not a guessed workflow name or an arbitrary green check.
export async function guidanceChecks(get: Api, p: Pending, d: Detail = {}) {
  assert(
    !p.ci &&
      p.changes.has('AGENTS.md') &&
      [...p.changes.keys()].every((name) => name === 'AGENTS.md' || documentPath.test(name)),
    'configuration',
  );
  d.check = '지침 필수 검사';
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
  completeList(d, data, 'workflow_runs');
  if (!runs.length) {
    identifyRun(d, undefined);
    return false;
  }
  const matched = new Set<string>();
  for (const run of runs) {
    // GitHub can omit PR associations. Still require a fresh same-repository run.
    identifyRun(d, run);
    verifyRun(d, run, p);
    requireCheck(
      d,
      Date.parse(run.created_at) >= Date.parse(pr.created_at),
      '실행 시점 불일치 또는 미확인',
      'PR 생성 이후 실행 확인',
    );
    requireCheck(
      d,
      Array.isArray(run.pull_requests) &&
        (run.pull_requests.length === 0 ||
          run.pull_requests.some((item: { number: number }) => item.number === p.number)),
      Array.isArray(run.pull_requests) ? 'PR 불일치' : 'PR 미확인',
      '연결된 PR 확인',
    );
    if (run.status !== 'completed') return false;
    success(d, run.conclusion);
    const result = await get(path + 'actions/runs/' + run.id + '/jobs?per_page=100');
    completeList(d, result, 'jobs');
    for (const job of result.jobs) {
      if (!required.has(job.name)) continue;
      requireCheck(d, !matched.has(job.name), '필수 작업 중복', '필수 작업 이름 확인', 'ci-jobs');
      requireCheck(
        d,
        job.head_sha === p.sha,
        '작업 HEAD 불일치 또는 미확인',
        '작업과 PR HEAD 대조',
        'ci-jobs',
      );
      requireCheck(
        d,
        job.run_id === run.id,
        '작업의 실행 번호 불일치 또는 미확인',
        '작업과 조회한 실행 대조',
        'ci-jobs',
      );
      requireCheck(
        d,
        job.run_attempt === run.run_attempt,
        '작업 시도 불일치 또는 미확인',
        '최신 시도 확인',
        'ci-jobs',
      );
      requireCheck(d, job.status === 'completed', '작업 완료 미확인', '작업 상태 확인', 'ci-jobs');
      success(d, job.conclusion, true);
      matched.add(job.name);
    }
  }
  if (runs.length > 1) d.id = undefined;
  requireCheck(
    d,
    matched.size === required.size,
    '필수 작업 누락',
    '보호 규칙과 전체 작업명 대조',
    'ci-jobs',
  );
  return true;
}
