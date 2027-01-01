import { RateLimitError, primaryLimit, requireRest } from './github/rate-limit.ts';
import { unconditional } from './github/client.ts';
import { completedIssues } from './github/completed.ts';
import { dispatchInput } from './outcome.ts';
import { CheckpointJournal } from './github/checkpoint.ts';
import { current, dispatchKey, observationReader, prefetchPulls } from './v3/live.ts';
import { prefetchIssues, requireRecords, seedsOf } from './github/batch.ts';
import { completion } from './v3/completion.ts';
import {
  botComments,
  developmentLabel,
  GitHub,
  has,
  approval,
  type Json,
} from './github/client.ts';
import { Halt, hash, isSha, positive, requireThat, type Policy } from './policy.ts';
import { errorCode, GithubUnavailable } from './diagnostic.ts';

// Engine-owned codes only, never a GitHub message or response body.
const failureCode = (error: unknown) =>
  error instanceof Halt || error instanceof GithubUnavailable
    ? error.code
    : (errorCode(error) ?? 'execution_error');

// Only routing information is consumed. Payload issue numbers, URLs and conclusions
// never replace the signed journal, live CI or the publisher's evidence.
export function reconcileSignal(name: string, event: Json, c: Policy) {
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
  // A completed run can replace another pending wake-up. Never infer CI or
  // publication success from this signal, including when the last run failed.
  const publisher = c.preview && 'vercel' in c.preview && c.preview.vercel.publisher;
  const ci = run.path === '.github/workflows/' + c.ci.workflow;
  const development = run.path === '.github/workflows/ai-development.yml';
  const publication = !!publisher && run.path === '.github/workflows/' + publisher.workflow;
  if (!ci && !development && !publication) return false;
  if (run.head_branch === c.base)
    return (
      (run.conclusion === 'success' || run.conclusion === 'failure') &&
      (!development || ['issues', 'workflow_dispatch'].includes(run.event))
    );
  // Match the caller's startsWith guard. No issue ID is derived from the branch.
  return !development && run.event === 'pull_request' && /^ai\/issue-/i.test(run.head_branch);
}

export function decisionReason(d: { reason: string; missing?: { legacyIssue?: number } }) {
  return d.missing?.legacyIssue
    ? '선행 이슈 #' + d.missing.legacyIssue + ' · 이전 기록 수동 확인 필요'
    : d.reason;
}
// A full scan may refresh a reopened parent's summary, but an unrelated
// signal cannot undo a manual reopen. Require strictly newer evidence.
async function mayClose(repo: GitHub, path: string, children: Json[]) {
  const events = await repo.list(path + '/events');
  const reopened = events.filter((x) => x.event === 'reopened');
  if (!reopened.length) return true;
  const at = Math.max(...reopened.map((x) => Date.parse(x.created_at)));
  const released = (e: Json) =>
    e.event === 'unlabeled' && e.label?.name === 'ai:stop' && Date.parse(e.created_at) > at;
  if (events.some(released) || children.some((c) => Date.parse(c.closed_at) > at)) return true;
  for (const c of children)
    if ((await repo.list('/issues/' + c.number + '/events')).some(released)) return true;
  return false;
}
// A scan may share its observation for the progress table. Closing never relies on it.
export async function summarize(
  repo: GitHub,
  c: Policy,
  key: string,
  policy: string,
  id: number,
  scan?: GitHub,
) {
  const reader = scan ?? observationReader(repo);
  const closing = c.dependencies?.githubCompletion === true;
  const path = '/issues/' + id;
  async function read() {
    const parent = await repo.call(path);
    if (
      parent.state !== 'open' ||
      parent.pull_request ||
      developmentLabel(parent) ||
      has(parent, 'ai:stop') ||
      parent.number !== id ||
      parent.repository_url !== 'https://api.github.com/repos/' + repo.repo
    )
      return;
    const sequential = has(parent, 'ai:sequential');
    const grant = sequential ? await approval(repo, parent, 'ai:sequential') : undefined;
    if (sequential && (!grant || grant.stopId)) return;
    const children = await repo.list(path + '/sub_issues');
    if (
      !children.length ||
      new Set(children.map((x) => x.number)).size !== children.length ||
      (parent.sub_issues_summary && parent.sub_issues_summary.total !== children.length) ||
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
      grant: grant?.id,
      order: hash(JSON.stringify([id, children.map((x) => x.number)])),
    };
  }
  const plan = await read();
  if (!plan) return;
  const assess = async (from: GitHub, child: Json) =>
    completion(
      from,
      c,
      key,
      policy,
      child.number,
      'close_parent',
      plan.grant ? plan.order : undefined,
    );
  const prefetch = async (from: GitHub, children: Json[]) => {
    await prefetchIssues(repo, children, seedsOf(from)!);
    await prefetchPulls(repo, from, children, key, closing);
  };
  await prefetch(reader, plan.children);
  const rows = [];
  let done = 0,
    eligible = 0;
  for (const child of [...plan.children].reverse()) {
    const compatibility = child.state === 'closed' && c.dependencies?.githubCompletion === true;
    let source, record;
    const result = await assess(reader, child);
    if (!result.source && result.reason === 'checkpoint_legacy') {
      rows.unshift('- #' + child.number + ' · 이전 기록 수동 확인 필요');
      continue;
    }
    if (!result.source && result.reason === 'state_incompatible') {
      rows.unshift('- #' + child.number + ' · 기록 확인 필요');
      continue;
    }
    source = result.source;
    if (result.allowed) eligible++;
    if (!source)
      record = (await new CheckpointJournal(reader, child.number, key).load())?.execution;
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
  const body = [
    marker,
    (plan.grant ? '**순차 개발 진행 ' : '**하위 이슈 진행 ') + done + '/' + rows.length + '**',
    ...rows,
  ].join('\n');
  const comments = botComments(await repo.list(path + '/comments'), (x) => x.startsWith(marker));
  requireThat(comments.length <= 1, 'duplicate_summary', '상위 진행 댓글을 확인하세요.');
  const prev = comments[0];
  if (prev?.body !== body)
    await repo.call(
      prev ? '/issues/comments/' + prev.id : path + '/comments',
      prev ? 'PATCH' : 'POST',
      { body },
    );
  if (eligible !== rows.length) return;
  const current = await read();
  if (
    current?.order !== plan.order ||
    current.grant !== plan.grant ||
    current.children.some(
      (x) => x.state !== 'closed' || x.state_reason !== 'completed' || has(x, 'ai:stop'),
    )
  )
    return;
  if (scan) {
    const fresh = observationReader(repo);
    await unconditional(async () => {
      await prefetch(fresh, current.children);
      for (const child of current.children) if (!(await assess(fresh, child)).allowed) eligible = 0;
    });
    if (!eligible) return;
  }
  const latest = await repo.call(
    '/contents/.github/ai-development.json?ref=' + encodeURIComponent(c.base),
  );
  if (hash(Buffer.from(latest.content, 'base64').toString()) !== policy) return;
  if (!(await unconditional(() => mayClose(repo, path, current.children)))) return;
  const closed = (item?: Json) =>
    item?.number === id && item.state === 'closed' && item.state_reason === 'completed';
  let failure: { error: unknown } | undefined;
  try {
    if (closed(await repo.call(path, 'PATCH', { state: 'closed', state_reason: 'completed' })))
      return;
  } catch (error) {
    failure = { error };
  }
  // Read the parent once instead of trusting or resending an unconfirmed write.
  if (closed(await unconditional(() => repo.call(path)))) return;
  if (failure) throw failure.error;
  throw new Halt('close_unconfirmed', '상위 이슈의 완료 종료를 확인하세요.');
}

// The serialized reconciler owns only this receipt. It never edits an issue checkpoint.
// On lost dispatch responses, keep the reservation until an operator checks Actions.
async function reserveDispatch(repo: GitHub, id: number, token: string, now: number) {
  const path = '/issues/' + id + '/comments';
  const prefix = '<!-- ai-v3-dispatch:' + id + ':';
  const rows = botComments(await repo.list(path), (x) => x.startsWith(prefix));
  requireThat(rows.length <= 1, 'duplicate_dispatch', '후속 요청 기록을 확인하세요.');
  const prev = rows[0];
  const delay = prev?.body?.match(/^<!-- ai-v3-dispatch:\d+:retry-(\d+) -->/);
  if (delay && Number(delay[1]) > now) return false;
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
  requireRest(repo, 2);
  const saved = await repo.call(
    prev ? '/issues/comments/' + prev.id : path,
    prev ? 'PATCH' : 'POST',
    { body },
  );
  requireThat(saved?.body === body, 'dispatch_record', '후속 요청 기록을 확인하세요.');
  return async (limit: RateLimitError) => {
    // A secondary refusal forbids every further request until then. The reservation stays.
    if (limit.kind === 'secondary' && limit.retryAt > repo.wallNow()) throw limit;
    const waiting =
      prefix + 'retry-' + limit.retryAt + ' -->\nGitHub 한도 초기화 후 다시 대조합니다.';
    try {
      const match = await unconditional(() => repo.list(path));
      const row = botComments(match, (x) => x === body);
      if (row.length === 1 && row[0].id === saved.id && positive(saved.id))
        await repo.call('/issues/comments/' + saved.id, 'PATCH', { body: waiting });
    } catch (error) {
      if (!primaryLimit(error) || !positive(saved.id) || !saved.node_id) throw error;
      // The receipt read back above identifies the comment. GraphQL has its own quota.
      await repo.replaceComment(saved.node_id, saved.id, id, body, waiting).catch(() => {
        throw error;
      });
    }
  };
}

export async function reconcileV3(
  repo: GitHub,
  c: Policy,
  key: string,
  policy: string,
  summary: (line: string) => void,
  now = Date.now(),
  options?: { automatic: boolean; rerun?: boolean },
) {
  const workflow = '/actions/workflows/ai-development.yml';
  const since = encodeURIComponent(new Date(now - 86400000).toISOString());
  const runs = await repo.list(
    workflow + '/runs?created=' + encodeURIComponent('>=') + since,
    'workflow_runs',
  );
  const issues = new Map<number, Json>();
  for (const filter of ['open', 'closed&since=' + since]) {
    for (const item of await repo.list('/issues?state=' + filter + '&labels=ai%3Adevelop')) {
      if (
        positive(item.number) &&
        !item.pull_request &&
        developmentLabel(item) &&
        !has(item, 'ai:sequential')
      )
        issues.set(item.number, item);
    }
  }
  const running = (id: number) =>
    runs.some(
      (r) =>
        r.head_branch === c.base &&
        r.display_title?.match(/이슈 #(\d+)\b/)?.[1] === String(id) &&
        r.status !== 'completed',
    );
  // One observation for the whole scan. It only decides whether to wake a run, which checks
  // everything again. Receipts, comments and closures below read GitHub directly.
  const reader = observationReader(repo);
  const seeds = seedsOf(reader)!;
  const active = [...issues.values()].filter(
    (x) => x.state === 'open' && !has(x, 'ai:stop') && !running(x.number),
  );
  for (const x of active) seeds.tried.add('issue:' + x.number);
  const { done: completed, beforeRead } = await completedIssues(
    repo,
    issues.values(),
    key,
    active,
    seeds,
  );
  requireRecords(repo, active, seeds);
  await prefetchPulls(repo, reader, active, key, false);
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
      if (running(id)) {
        note('이미 실행 중');
        continue;
      }
      if (completed.has(id)) continue;
      beforeRead(id);
      const state = await new CheckpointJournal(reader, id, key).load();
      if (!state) {
        note(
          '서명된 상태가 없습니다. 기존 작업과 사용량을 확인한 뒤 필요한 경우 개발 라벨을 다시 부여하세요.',
        );
        continue;
      }
      const e = state.execution;
      if (e.status === 'completed') continue;
      if (
        options?.automatic === false &&
        item.state === 'closed' &&
        item.state_reason === 'completed' &&
        ['needs_human', 'failed', 'ci_failed'].includes(e.status)
      ) {
        const result = await completion(reader, c, key, policy, id, 'dependency');
        if (result.allowed && (result.source === 'handover' || result.source === 'direct')) {
          note('완료 · 수동 인계 증거 검증');
          continue;
        }
      }
      if ((e.retryAt ?? 0) > now) {
        note('GitHub 한도 초기화 대기');
        continue;
      }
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
        { reader },
      );
      // Dispatch state-only updates only for the approval the worker can write.
      const needsUpdate =
        (d.reason === 'ci_failed' && e.status !== 'ci_failed') ||
        ([
          'model_profile_changed',
          'merged_head_changed',
          'manual_merge',
          'manual_merge_path',
          'merge_paths_unknown',
          'protected_path',
        ].includes(d.reason) &&
          d.target.approval === state.approval.event &&
          e.reasonCode !== d.reason);
      if (
        !needsUpdate &&
        ![
          'develop',
          'reapprove',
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
        note(decisionReason(d) + ' · ' + d.recheck);
        continue;
      }
      const checkpoint = dispatchKey(state, d);
      const defer = await reserveDispatch(repo, id, checkpoint, now);
      if (!defer) {
        note(
          '같은 요청 기록 있음 · 실행 누락 확인 후 AI 자동 개발에서 해당 이슈를 수동 대조하세요.',
        );
        continue;
      }
      try {
        await repo.call(workflow + '/dispatches', 'POST', {
          ref: c.base,
          inputs: {
            issue: String(id),
            resume: 'false',
            checkpoint: dispatchInput(
              checkpoint,
              options?.automatic === false || options?.rerun === true,
            ),
          },
        });
      } catch (error) {
        if (error instanceof RateLimitError) await defer(error);
        throw error;
      }
      sent.push(id);
      note(d.reason + ' · 재확인 요청');
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      if (error instanceof Halt && error.code === 'checkpoint_legacy') {
        note('이전 실행 기록을 수동으로 확인하세요.');
        continue;
      }
      errors++;
      note(failureCode(error) + ' · 실행 및 예약 확인 필요');
    }
  }
  // A different event may have replaced the last child or stop-removal signal.
  for (const parent of await repo.list('/issues?state=open')) {
    if (!positive(parent.number) || parent.pull_request) continue;
    try {
      if (parent.sub_issues_summary?.total > 0 || (c.sequential && has(parent, 'ai:sequential')))
        await summarize(repo, c, key, policy, parent.number, reader);
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      errors++;
      summary('- 상위 #' + parent.number + ' · ' + failureCode(error));
    }
  }
  requireThat(!errors, 'dispatch_incomplete', '일부 후속 요청 또는 상위 진행표를 확인하세요.');
  return sent;
}
