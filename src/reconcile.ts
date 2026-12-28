import { dispatchInput } from './outcome.ts';
import { CheckpointJournal } from './github/checkpoint.ts';
import { current, dispatchKey } from './v3/live.ts';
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
  if (run.path === '.github/workflows/' + c.ci.workflow)
    return run.event === 'pull_request' && /^ai\/issue-[1-9]\d*$/.test(run.head_branch);
  if (run.head_branch !== c.base) return false;
  if (
    run.conclusion !== 'success' &&
    !(run.conclusion === 'failure' && run.path === '.github/workflows/ai-development.yml')
  )
    return false;
  if (run.path === '.github/workflows/ai-development.yml')
    return ['issues', 'workflow_dispatch'].includes(run.event);
  const publisher = c.preview && 'vercel' in c.preview && c.preview.vercel.publisher;
  return !!publisher && run.path === '.github/workflows/' + publisher.workflow;
}

export function parentSignalChild(name: string, event: Json) {
  if (name === 'issues' && positive(event.issue?.number)) return event.issue.number as number;
  if (
    name === 'workflow_run' &&
    event.workflow_run?.path === '.github/workflows/ai-development.yml'
  ) {
    const id = Number(
      /^AI 자동 개발 · 이슈 #([1-9]\d*)$/.exec(event.workflow_run.display_title)?.[1],
    );
    if (positive(id)) return id;
  }
}
export function decisionReason(d: { reason: string; missing?: { legacyIssue?: number } }) {
  return d.missing?.legacyIssue
    ? '선행 이슈 #' + d.missing.legacyIssue + ' · 이전 기록 수동 확인 필요'
    : d.reason;
}
export async function summarize(
  repo: GitHub,
  c: Policy,
  key: string,
  policy: string,
  id: number,
  childId?: number,
) {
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
      (childId !== undefined && !children.some((x) => x.number === childId)) ||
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
  const rows = [];
  let done = 0,
    eligible = 0;
  for (const child of [...plan.children].reverse()) {
    const compatibility = child.state === 'closed' && c.dependencies?.githubCompletion === true;
    let source, record;
    const result = await completion(
      repo,
      c,
      key,
      policy,
      child.number,
      'close_parent',
      plan.grant ? plan.order : undefined,
    );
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
    if (!source) record = (await new CheckpointJournal(repo, child.number, key).load())?.execution;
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
  const latest = await repo.call(
    '/contents/.github/ai-development.json?ref=' + encodeURIComponent(c.base),
  );
  if (hash(Buffer.from(latest.content, 'base64').toString()) !== policy) return;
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
  if (closed(await repo.call(path))) return;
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
  options?: { child?: number; stopRemoved?: boolean; automatic: boolean; rerun?: boolean },
) {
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
      const state = await new CheckpointJournal(repo, id, key).load();
      if (!state) {
        note(
          '서명된 상태가 없습니다. 기존 작업과 사용량을 확인한 뒤 필요한 경우 개발 라벨을 다시 부여하세요.',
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
      // These verdicts change nothing on GitHub, so one run has to record them.
      const failed =
        (d.reason === 'ci_failed' && e.status !== 'ci_failed') ||
        (d.reason === 'model_profile_changed' && e.reasonCode !== d.reason);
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
        note(decisionReason(d) + ' · ' + d.recheck);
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
            options?.automatic === false || options?.rerun === true,
          ),
        },
      });
      sent.push(id);
      note(d.reason + ' · 재확인 요청');
    } catch (error) {
      if (error instanceof Halt && error.code === 'checkpoint_legacy') {
        note('이전 실행 기록을 수동으로 확인하세요.');
        continue;
      }
      errors++;
      note(failureCode(error) + ' · 실행 및 예약 확인 필요');
    }
  }
  let parents: Json[] = [];
  if (options?.child) {
    const parent = await repo.call('/issues/' + options.child + '/parent', 'GET', undefined, true);
    if (parent?.repository_url === 'https://api.github.com/repos/' + repo.repo) parents = [parent];
    if (options.stopRemoved) parents.push({ number: options.child });
  } else if (options?.automatic === false) {
    parents = (await repo.list('/issues?state=open')).filter(
      (x) => x.sub_issues_summary?.total > 0,
    );
  } else if (c.sequential) parents = await repo.list('/issues?state=open&labels=ai%3Asequential');
  for (const parent of parents) {
    if (!positive(parent.number) || parent.pull_request) continue;
    try {
      await summarize(
        repo,
        c,
        key,
        policy,
        parent.number,
        parent.number === options?.child ? undefined : options?.child,
      );
    } catch (error) {
      errors++;
      summary('- 상위 #' + parent.number + ' · ' + failureCode(error));
    }
  }
  requireThat(!errors, 'dispatch_incomplete', '일부 후속 요청 또는 상위 진행표를 확인하세요.');
  return sent;
}
