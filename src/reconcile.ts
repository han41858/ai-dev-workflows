import { GitHub, has, matchesPull, approval, type Json } from './github/client.ts';
import { planFor } from './session.ts';
import { Journal } from './github/journal.ts';
import { requireThat, type Policy, type State } from './policy.ts';

export function resumeReason(state: State | undefined, runs: Json[], pr?: Json) {
  if (runs.some((r) => r.status !== 'completed')) return;
  if (!state)
    return runs.length === 0
      ? 'missing_run'
      : runs[0].conclusion === 'startup_failure'
        ? 'startup_failure'
        : 'missing_state';
  if (['stopped', 'failed', 'needs_human', 'completed', 'ci_failed'].includes(state.status)) return;
  if (state.status === 'waiting_merge' && state.reasonCode === 'manual_merge' && !pr?.merged)
    return;
  if (state.pending) return 'pending_' + state.pending.kind;
  if (pr?.merged || state.status === 'merged') return 'completion';
  if (state.status === 'waiting_dependency') return 'dependency';
  if (state.status === 'waiting_ci') return 'ci';
  if (state.status === 'waiting_merge') return 'queue';
  return 'interrupted';
}

// Runs independently of the development workflow. Dispatches contain only an issue number.
// The receiving workflow checks authorization, the PR and its current HEAD again.
export async function reconcile(repo: GitHub, c: Policy, key: string, now = Date.now()) {
  const workflow = '/actions/workflows/ai-development.yml';
  const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const runs = await repo.list(
    workflow + '/runs?created=' + encodeURIComponent('>=' + since),
    'workflow_runs',
  );
  const issues = await repo.list('/issues?state=open&labels=ai%3Adevelop');
  const closed = await repo.list(
    '/issues?state=closed&labels=ai%3Adevelop&since=' + encodeURIComponent(since),
  );
  const work: { id: number; reason: string; order: string }[] = [];
  let errors = 0;
  for (const issue of [...issues, ...closed]) {
    if (issue.pull_request || has(issue, 'ai:stop') || has(issue, 'ai:sequential')) continue;
    try {
      const id = issue.number;
      const history = runs.filter(
        (r) =>
          r.display_title?.match(/이슈 #(\d+)\b/)?.[1] === String(id) && r.head_branch === c.base,
      );
      if (history.some((r) => r.status !== 'completed' || Date.parse(r.created_at) > now - 180000))
        continue;
      const state = await new Journal(repo, id, key).load();
      if (issue.state === 'closed' && (!state?.pullNumber || state.status === 'completed'))
        continue;
      if (!state && !(await approval(repo, issue, 'ai:develop'))) continue;
      const pr = state?.pullNumber ? await repo.call('/pulls/' + state.pullNumber) : undefined;
      if (pr) {
        const expected = state?.pending?.kind === 'push' ? state.pending.sha : state?.head;
        if (
          !expected ||
          !matchesPull(pr, c.repository, 'ai/issue-' + id, c.base, expected) ||
          (!pr.merged && pr.state === 'closed')
        )
          continue;
      }
      let reason = resumeReason(state, history, pr);
      if (
        !reason &&
        state?.status === 'waiting_merge' &&
        state.reasonCode === 'manual_merge' &&
        has(issue, 'ai:merge') &&
        !has(issue, 'ai:manual-merge') &&
        c.merge === 'squash'
      ) {
        const grant = await approval(repo, issue, 'ai:merge');
        if (
          grant &&
          !(await repo.list('/issues/' + id + '/events')).some(
            (e) => e.label?.name === 'ai:manual-merge' && e.id > grant.id,
          )
        )
          reason = 'approval';
      }
      if (!reason) continue;
      if (reason === 'dependency' && state && !(await planFor(repo, c, key, state, issue)).ready)
        continue;
      if (reason === 'ci' && state?.head && state.pullNumber) {
        const status = await repo.ci(c, state.head, state.pullNumber);
        if (['waiting', 'unknown'].includes(status)) continue;
      }
      if (
        history.filter((r) => r.event === 'workflow_dispatch' && r.conclusion !== 'success')
          .length >= c.limits.attempts
      ) {
        console.log('이슈 #' + id + ' · 인계 재시도 한도 도달');
        continue;
      }
      work.push({ id, reason, order: state?.queueAt || issue.created_at });
    } catch {
      errors++;
      console.log('이슈 #' + issue.number + ' · 상태 대조 불가');
    }
  }
  for (const task of work.sort((a, b) => a.order.localeCompare(b.order))) {
    try {
      await repo.call(workflow + '/dispatches', 'POST', {
        ref: c.base,
        inputs: { issue: task.id, resume: false },
      });
      console.log('이슈 #' + task.id + ' · ' + task.reason + ' 재확인 요청');
    } catch {
      errors++;
    }
  }
  requireThat(!errors, 'dispatch_incomplete', '일부 이슈의 후속 요청을 확인하지 못했습니다.');
  return work;
}
