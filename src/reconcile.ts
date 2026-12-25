import { dispatchInput } from './outcome.ts';
import { owner } from './v3/route.ts';
import { CheckpointJournal } from './github/checkpoint.ts';
import { current, dispatchKey } from './v3/live.ts';
import { completion } from './v3/completion.ts';
import {
  developmentLabel,
  GitHub,
  has,
  matchesPull,
  approval,
  type Json,
} from './github/client.ts';
import { result } from './preview.ts';
import { planFor, childEvidence, scope } from './session.ts';
import { Journal, SignedV3Record } from './github/journal.ts';
import { Halt, hash, isSha, positive, requireThat, type Policy, type State } from './policy.ts';
import { errorCode, GithubUnavailable } from './diagnostic.ts';

// Engine-owned codes only, never a GitHub message or response body.
const failureCode = (error: unknown) =>
  error instanceof Halt || error instanceof GithubUnavailable
    ? error.code
    : (errorCode(error) ?? 'execution_error');

export function resumeReason(state: State | undefined, runs: Json[], pr?: Json) {
  if (runs.some((r) => r.status !== 'completed')) return;
  if (!state) return;
  if (['stopped', 'failed', 'needs_human', 'completed', 'ci_failed'].includes(state.status)) return;
  if (state.status === 'waiting_merge' && state.reasonCode === 'manual_merge' && !pr?.merged)
    return;
  if (state.pending) return 'pending_' + state.pending.kind;
  if (pr?.merged || state.status === 'merged') return 'completion';
  if (state.reasonCode === 'waiting_preview') return;
  if (state.reasonCode === 'building_preview') return 'preview';
  if (state.status === 'waiting_dependency') return 'dependency';
  if (state.status === 'waiting_ci') return 'ci';
  if (state.status === 'waiting_merge') return 'queue';
  return 'interrupted';
}

// Only routing information is consumed. Payload issue numbers, URLs and conclusions
// never replace the signed journal, live CI or the publisher's evidence.
export function reconcileSignal(name: string, event: Json, c: Policy, v3 = false) {
  if (name === 'workflow_dispatch') return true;
  if (name === 'issues')
    return (
      ['closed', 'reopened', 'edited'].includes(event.action) ||
      (event.action === 'unlabeled' && event.label?.name === 'ai:stop')
    );
  if (name === 'repository_dispatch')
    return ['ai-preview-ready-v1', 'ai-dependencies-changed-v1'].includes(event.action);
  if (name === 'push')
    return (
      event.repository?.full_name === c.repository &&
      event.repository.default_branch === c.base &&
      event.ref === 'refs/heads/' + c.base &&
      event.deleted === false &&
      isSha(event.after) &&
      !/^0+$/.test(event.after)
    );
  const run = event.workflow_run;
  if (
    name !== 'workflow_run' ||
    event.action !== 'completed' ||
    run?.head_repository?.full_name !== c.repository
  )
    return false;
  if (run.path === '.github/workflows/' + c.ci.workflow)
    return run.event === 'pull_request' && /^ai\/issue-[1-9]\d*$/.test(run.head_branch);
  if (run.head_branch !== c.base) return false;
  if (
    run.conclusion !== 'success' &&
    !(v3 && run.conclusion === 'failure' && run.path === '.github/workflows/ai-development.yml')
  )
    return false;
  if (run.path === '.github/workflows/ai-development.yml')
    return ['issues', 'workflow_dispatch'].includes(run.event);
  const publisher = c.preview && 'vercel' in c.preview && c.preview.vercel.publisher;
  return !!publisher && run.path === '.github/workflows/' + publisher.workflow;
}

function settled(state: State, history: Json[], now: number) {
  // Only a confirmed finish can supersede the recent-request guard. A later failed
  // or pending request must not be retried by an unrelated completion event.
  return history.every((r) => {
    if (r.status !== 'completed') return false;
    if (r.id === state.runId) return r.run_attempt === state.attempt && r.conclusion === 'success';
    if (Date.parse(r.created_at) <= now - 180000 || r.conclusion === 'skipped') return true;
    return positive(r.id) && (r.id < state.runId || r.conclusion === 'success');
  });
}

// Runs independently of the development workflow. Automatic requests are bound to the exact signed checkpoint.
// The receiving workflow checks authorization, the PR and its current HEAD again.
export async function reconcile(
  repo: GitHub,
  c: Policy,
  key: string,
  now = Date.now(),
  policy?: string,
  summary?: (line: string) => void,
  automatic = false,
  pauseOnPush?: (ms: number) => Promise<void>,
  legacy?: ReadonlySet<number>,
  rerun = false,
) {
  const workflow = '/actions/workflows/ai-development.yml';
  const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const historyForDay = () =>
    repo.list(workflow + '/runs?created=' + encodeURIComponent('>=' + since), 'workflow_runs');
  let runs = await historyForDay();
  // A push may precede the signed completion. Wait at most once, before reading
  // candidates or dispatching anything. Never replay a partially executed scan.
  if (automatic && pauseOnPush) {
    for (const run of runs) {
      if (run.status !== 'in_progress' || run.head_branch !== c.base) continue;
      const id = Number(run.display_title?.match(/이슈 #(\d+)\b/)?.[1]);
      if (!positive(id)) continue;
      const state = await new Journal(repo, id, key).load().catch(() => undefined);
      if (
        !state ||
        state.runId !== run.id ||
        state.attempt !== run.run_attempt ||
        !(state.pending?.kind === 'merge' || state.status === 'merged')
      )
        continue;
      await pauseOnPush(25000);
      runs = await historyForDay();
      break;
    }
  }
  const candidates = new Map<number, Json>();
  for (const label of ['ai:develop', 'ai:develop:claude']) {
    for (const filter of ['open', 'closed&since=' + encodeURIComponent(since)]) {
      for (const item of await repo.list(
        '/issues?state=' + filter + '&labels=' + encodeURIComponent(label),
      ))
        candidates.set(item.number, item);
    }
  }
  const work: { id: number; reason: string; order: string; checkpoint?: string }[] = [];
  let errors = 0;
  if (c.sequential && policy && !legacy) {
    for (const parent of await repo.list('/issues?state=open&labels=ai%3Asequential')) {
      if (parent.pull_request || !positive(parent.number)) continue;
      try {
        await summarize(repo, c, key, policy, parent.number);
      } catch {
        errors++;
        console.log('상위 이슈 #' + parent.number + ' · 집계 확인 필요');
      }
    }
  }
  for (const issue of candidates.values()) {
    if (legacy && !legacy.has(issue.number)) continue;
    if (issue.pull_request || has(issue, 'ai:stop') || has(issue, 'ai:sequential')) continue;
    try {
      const id = issue.number;
      const history = runs.filter(
        (r) =>
          r.display_title?.match(/이슈 #(\d+)\b/)?.[1] === String(id) && r.head_branch === c.base,
      );
      if (history.some((r) => r.status !== 'completed')) continue;
      if (!automatic && history.some((r) => Date.parse(r.created_at) > now - 180000)) continue;
      let state;
      try {
        state = await new Journal(repo, id, key).predecessor(
          issue.state === 'closed' && c.dependencies?.githubCompletion === true,
        );
      } catch (error) {
        // A rollback can leave completed v3 issues in the recent-closure scan.
        // Verify the signed engine completion without ever resuming the record.
        if (
          error instanceof SignedV3Record &&
          issue.state === 'closed' &&
          issue.state_reason === 'completed' &&
          policy &&
          (await completion(repo, c, key, policy, id, 'dependency', undefined, true)).source ===
            'engine'
        )
          continue;
        throw error;
      }
      if (issue.state === 'closed' && (!state?.pullNumber || state.status === 'completed'))
        continue;
      if (!developmentLabel(issue)) continue;
      if (!state) {
        const message =
          '이슈 #' +
          id +
          ' · 서명된 상태가 없습니다. 기존 작업과 사용량을 확인하고 개발 라벨을 다시 부여하세요.';
        console.log(message);
        summary?.('- ' + message);
        continue;
      }
      if (
        automatic &&
        (state.pending ||
          (policy && state.policy !== policy) ||
          !['waiting_ci', 'waiting_merge', 'waiting_dependency'].includes(state.status) ||
          !settled(state, history, now))
      )
        continue;
      const checkpoint = automatic ? hash(JSON.stringify(state)) : undefined;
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
        (!has(issue, 'ai:manual-merge') || has(issue, 'preview'))
      )
        reason = 'hold_changed';

      if (!reason) continue;
      if (automatic) {
        if (!['completion', 'ci', 'dependency', 'preview'].includes(reason)) continue;
        if (issue.state !== 'open' && !pr?.merged) continue;
        if (reason !== 'dependency') {
          if (
            !pr ||
            !state.head ||
            !state.pullNumber ||
            pr.number !== state.pullNumber ||
            !pr.body?.includes('<!-- ai-dev-workflows ' + c.repository + ' issue ' + id + ' -->') ||
            (!pr.merged && (pr.state !== 'open' || pr.draft))
          )
            continue;
          if (
            reason === 'preview' &&
            ((await repo.ci(c, state.head, state.pullNumber)) !== 'pass' ||
              !(await result({ repo, config: c, s: state })))
          )
            continue;
        }
      }
      if (reason === 'dependency' && state) {
        const plan = await planFor(repo, c, key, state, issue);
        if (!plan.ready) {
          summary?.('- 이슈 #' + id + ' · ' + plan.reason);
          continue;
        }
      }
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
      if (automatic) {
        const label = developmentLabel(issue)!;
        const grant = await approval(repo, issue, label);
        if (
          !grant ||
          grant.id !== state.approval ||
          (grant.stopId && grant.stopId !== state.confirmedStop) ||
          scope(issue) !== state.scope ||
          state.developer !== (label === 'ai:develop' ? 'codex' : 'claude')
        )
          continue;
      }
      work.push({
        id,
        reason,
        ...(checkpoint ? { checkpoint } : {}),
        order: state?.queueAt || issue.created_at,
      });
    } catch {
      errors++;
      const message = '이슈 #' + issue.number + ' · 상태 대조 불가';
      console.log(message);
      summary?.('- ' + message);
    }
  }
  for (const task of work.sort((a, b) => a.order.localeCompare(b.order))) {
    try {
      // GitHub rejects workflow_dispatch inputs that are not strings with HTTP 422.
      await repo.call(workflow + '/dispatches', 'POST', {
        ref: c.base,
        inputs: {
          issue: String(task.id),
          resume: 'false',
          ...(task.checkpoint ? { checkpoint: dispatchInput(task.checkpoint, rerun) } : {}),
        },
      });
      console.log('이슈 #' + task.id + ' · ' + task.reason + ' 재확인 요청');
    } catch (error) {
      errors++;
      const message = '이슈 #' + task.id + ' · 재확인 요청 실패 · ' + failureCode(error);
      console.log(message);
      summary?.('- ' + message);
    }
  }
  requireThat(!errors, 'dispatch_incomplete', '일부 이슈의 후속 요청을 확인하지 못했습니다.');
  return work;
}

// One serialized reconciler per repository. A parent never grants development permission.
export async function summarize(
  repo: GitHub,
  c: Policy,
  key: string,
  policy: string,
  id: number,
  v3 = false,
) {
  const path = '/issues/' + id;
  async function read() {
    const parent = await repo.call(path);
    if (
      parent.state !== 'open' ||
      parent.pull_request ||
      developmentLabel(parent) ||
      has(parent, 'ai:stop') ||
      !has(parent, 'ai:sequential')
    )
      return;
    const grant = await approval(repo, parent, 'ai:sequential');
    if (!grant || grant.stopId) return;
    const children = await repo.list(path + '/sub_issues');
    if (
      !children.length ||
      (v3 &&
        (new Set(children.map((x) => x.number)).size !== children.length ||
          (parent.sub_issues_summary && parent.sub_issues_summary.total !== children.length))) ||
      children.some(
        (v) =>
          v.repository_url !== parent.repository_url ||
          !positive(v.number) ||
          v.sub_issues_summary?.total ||
          has(v, 'ai:sequential') ||
          v.pull_request,
      )
    )
      return;
    return {
      children,
      grant: grant.id,
      order: hash(JSON.stringify([id, children.map((x) => x.number)])),
    };
  }
  const plan = await read();
  if (!plan) return;
  const rows = [];
  let done = 0,
    signed = 0;
  // A completed, signed reconfirmation covers only its predecessors.
  let confirmedPrefix = false;
  for (const child of [...plan.children].reverse()) {
    const compatibility = child.state === 'closed' && c.dependencies?.githubCompletion === true;
    let source, record;
    if (v3) {
      const result = await completion(
        repo,
        c,
        key,
        policy,
        child.number,
        'close_parent',
        plan.order,
      );
      source = result.source;
      if (result.allowed) signed++;
      if (!source)
        record = (await new CheckpointJournal(repo, child.number, key).load())?.execution;
    } else {
      const evidence = await childEvidence(
        repo,
        c,
        key,
        policy,
        child.number,
        confirmedPrefix ? undefined : plan.order,
        compatibility,
      );
      source = evidence.source;
      record = evidence.record;
      if (evidence.source === 'engine') {
        signed++;
        if (
          evidence.record.parentOrder === plan.order &&
          evidence.record.confirmedOrder === plan.order
        )
          confirmedPrefix = true;
      }
    }
    if (source) done++;
    let status: string;
    if (source === 'engine') status = '완료';
    else if (source === 'handover') status = '완료(수동 인계)';
    else if (source === 'direct') status = '완료(직접 머지)';
    else if (source === 'github') status = '완료(GitHub)';
    else if (has(child, 'ai:stop')) status = '중단';
    else if (record?.status === 'completed' || compatibility) status = '완료 근거 확인 필요';
    else if (record?.reasonCode === 'unknown') status = record.status + ' (unknown)';
    else
      status =
        record?.reasonCode ||
        record?.status ||
        (developmentLabel(child) ? '승인 확인 대기' : '개발 승인 대기');
    rows.unshift('- #' + child.number + ' · ' + status);
  }
  const marker = '<!-- ai-sequence:' + id + ' -->';
  const body = [marker, '**순차 개발 진행 ' + done + '/' + rows.length + '**', ...rows].join('\n');
  const comments = (await repo.list(path + '/comments')).filter(
    (x) => x.user?.login === 'github-actions[bot]' && x.body?.startsWith(marker),
  );
  requireThat(comments.length <= 1, 'duplicate_summary', '상위 진행 댓글을 확인하세요.');
  const prev = comments[0];
  if (prev?.body !== body)
    await repo.call(
      prev ? '/issues/comments/' + prev.id : path + '/comments',
      prev ? 'PATCH' : 'POST',
      { body },
    );
  if (signed !== rows.length || !c.closeParent) return;
  const current = await read();
  if (
    current?.order !== plan.order ||
    current.grant !== plan.grant ||
    current.children.some(
      (x) => x.state !== 'closed' || x.state_reason !== 'completed' || has(x, 'ai:stop'),
    )
  )
    return;
  const latest = await repo.call(
    '/contents/.github/ai-development.json?ref=' + encodeURIComponent(c.base),
  );
  if (hash(Buffer.from(latest.content, 'base64').toString()) !== policy) return;
  await repo.call(path, 'PATCH', { state: 'closed', state_reason: 'completed' });
}

// The serialized reconciler owns only this receipt. It never edits an issue checkpoint.
// On lost dispatch responses, keep the reservation until an operator checks Actions.
async function reserveDispatch(repo: GitHub, id: number, token: string, now: number) {
  const path = '/issues/' + id + '/comments';
  const prefix = '<!-- ai-v3-dispatch:' + id + ':';
  const rows = (await repo.list(path)).filter(
    (x) => x.user?.login === 'github-actions[bot]' && x.body?.startsWith(prefix),
  );
  requireThat(rows.length <= 1, 'duplicate_dispatch', '후속 요청 기록을 확인하세요.');
  const prev = rows[0];
  const body =
    prefix +
    token +
    ' -->\n후속 실행 요청 기록입니다. 실행이 보이지 않으면 Actions에서 접수 여부를 확인하세요.';
  if (prev?.body?.startsWith(prefix + token + ' -->')) {
    requireThat(
      Date.parse(prev.updated_at) > now - 180000,
      'dispatch_stalled',
      '요청한 실행과 상태를 확인하세요.',
    );
    return false;
  }
  const saved = await repo.call(
    prev ? '/issues/comments/' + prev.id : path,
    prev ? 'PATCH' : 'POST',
    { body },
  );
  requireThat(saved?.body === body, 'dispatch_record', '후속 요청 기록을 확인하세요.');
  return true;
}

export async function reconcileV3(
  repo: GitHub,
  c: Policy,
  key: string,
  policy: string,
  summary: (line: string) => void,
  now = Date.now(),
  mixed?: { automatic: boolean; rerun?: boolean; pause?: (ms: number) => Promise<void> },
) {
  const legacy = new Set<number>();
  const workflow = '/actions/workflows/ai-development.yml';
  const since = encodeURIComponent(new Date(now - 86400000).toISOString());
  const runs = await repo.list(
    workflow + '/runs?created=' + encodeURIComponent('>=') + since,
    'workflow_runs',
  );
  const issues = new Map<number, Json>();
  for (const label of ['ai:develop', 'ai:develop:claude']) {
    for (const filter of ['open', 'closed&since=' + since]) {
      for (const item of await repo.list(
        '/issues?state=' + filter + '&labels=' + encodeURIComponent(label),
      )) {
        if (
          positive(item.number) &&
          !item.pull_request &&
          developmentLabel(item) &&
          !has(item, 'ai:sequential')
        )
          issues.set(item.number, item);
      }
    }
  }
  const sent: number[] = [];
  let errors = 0;
  summary(
    '마지막 신호가 누락되면 AI 후속 작업 대조를 수동 실행하세요. 이미 요청한 경우 Actions에서 실행 여부를 먼저 확인하세요.',
  );
  for (const [id, item] of issues) {
    const note = (reason: string) => summary('- 이슈 #' + id + ' · ' + reason);
    try {
      if (has(item, 'ai:stop')) {
        note('중단 유지');
        continue;
      }
      if (
        runs.some(
          (r) =>
            r.head_branch === c.base &&
            r.display_title?.match(/이슈 #(\d+)\b/)?.[1] === String(id) &&
            r.status !== 'completed',
        )
      ) {
        note('이미 실행 중');
        continue;
      }
      if (mixed && (await owner(repo, id, key)) === 'v2') {
        legacy.add(id);
        continue;
      }
      const state = await new CheckpointJournal(repo, id, key).load();
      if (!state || state.version !== 3) {
        note(
          state
            ? '기존 실행기에서 승인 기록을 확인하세요.'
            : '서명된 상태가 없습니다. 기존 작업과 사용량을 확인한 뒤 필요한 경우 개발 라벨을 다시 부여하세요.',
        );
        continue;
      }
      const e = state.execution;
      if (e.status === 'completed') continue;
      const { decision: d } = await current(
        {
          repo,
          issue: id,
          key,
          config: c,
          policySHA: policy,
          attempt: e.attempt,
          resume: false,
        },
        state,
        false,
      );
      const failed = d.reason === 'ci_failed' && e.status !== 'ci_failed';
      if (
        !failed &&
        ![
          'develop',
          'review',
          'validate',
          'ready',
          'refresh',
          'queue_merge',
          'publish_preview',
          'record_merge',
          'close',
          'complete',
          'reconcile',
        ].includes(d.action)
      ) {
        note(d.reason + ' · ' + d.recheck);
        continue;
      }
      const checkpoint = dispatchKey(state, d);
      if (!(await reserveDispatch(repo, id, checkpoint, now))) {
        note(
          '같은 요청 기록 있음 · 실행 누락 확인 후 AI 자동 개발에서 해당 이슈를 수동 대조하세요.',
        );
        continue;
      }
      await repo.call(workflow + '/dispatches', 'POST', {
        ref: c.base,
        inputs: {
          issue: String(id),
          resume: 'false',
          checkpoint: dispatchInput(
            checkpoint,
            mixed?.automatic === false || mixed?.rerun === true,
          ),
        },
      });
      sent.push(id);
      note(d.reason + ' · 재확인 요청');
    } catch (error) {
      errors++;
      note(failureCode(error) + ' · 실행 및 예약 확인 필요');
    }
  }
  if (c.sequential)
    for (const parent of await repo.list('/issues?state=open&labels=ai%3Asequential')) {
      if (!positive(parent.number) || parent.pull_request) continue;
      try {
        let useV3 = !mixed;
        if (mixed)
          for (const child of await repo.list('/issues/' + parent.number + '/sub_issues')) {
            if ((await owner(repo, child.number, key)) === 'v3') {
              useV3 = true;
              break;
            }
          }
        await summarize(repo, c, key, policy, parent.number, useV3);
      } catch (error) {
        errors++;
        summary('- 상위 #' + parent.number + ' · ' + failureCode(error));
      }
    }
  if (mixed && legacy.size) {
    const tasks = await reconcile(
      repo,
      c,
      key,
      now,
      policy,
      summary,
      mixed.automatic,
      mixed.pause,
      legacy,
      mixed.rerun,
    );
    sent.push(...tasks.map((t) => t.id));
  }
  requireThat(!errors, 'dispatch_incomplete', '일부 후속 요청 또는 상위 진행표를 확인하세요.');
  return sent;
}
