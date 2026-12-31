import { assessCompletion, type CompletionRecord, type HandoverTarget } from '../dependencies.ts';
import { CheckpointJournal } from '../github/checkpoint.ts';
import { has, type GitHub } from '../github/client.ts';
import { allowed, Halt, isSha, positive, requireThat, type Policy } from '../policy.ts';

type Use = 'dependency' | 'close_parent';
type Result =
  | { source: 'engine' | 'handover' | 'direct' | 'github'; allowed: boolean }
  | { source: undefined; allowed: false; reason: string };
const wait = (reason: string): Result => ({ source: undefined, allowed: false, reason });

// A protected main-branch record can name one exact handover without changing the
// approval-bound project policy or enabling completion by separate PRs.
async function approvedHandover(
  repo: GitHub,
  config: Policy,
  issue: number,
  record: CompletionRecord,
): Promise<HandoverTarget | undefined> {
  if (
    typeof repo.head !== 'function' ||
    (record.pullNumber !== undefined && (!positive(record.pullNumber) || !isSha(record.head))) ||
    (record.pullNumber === undefined && (record.head !== undefined || !isSha(record.base))) ||
    record.pending ||
    record.mergedSha ||
    !['needs_human', 'failed', 'ci_failed'].includes(record.status)
  )
    return;
  const path = '.github/ai-handovers/' + issue + '.json';
  if (allowed(path, config)) return;
  const base = await repo.head(config.base);
  if (!isSha(base)) return;
  const file = await repo.call('/contents/' + path + '?ref=' + base, 'GET', undefined, true);
  if (file?.type !== 'file' || file.encoding !== 'base64' || typeof file.content !== 'string')
    return;
  try {
    const data = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    if (
      data?.issue === issue &&
      positive(data.pr) &&
      (record.pullNumber === undefined || data.pr === record.pullNumber) &&
      data.previousHead === (record.head ?? null) &&
      isSha(data.head) &&
      data.head !== record.head &&
      isSha(data.mergedSha)
    )
      return { pullNumber: data.pr, head: data.head, mergedSha: data.mergedSha };
  } catch {
    // Unparseable optional approval cannot attest a handover.
  }
}

// Only evaluate this child's contribution to the requested check. No caller
// receives the old head, review, approval, or a resumable state.
export async function completion(
  repo: GitHub,
  config: Policy,
  key: string,
  policy: string,
  issue: number,
  use: Use,
  order?: string,
): Promise<Result> {
  requireThat(
    repo.repo === config.repository &&
      positive(issue) &&
      isSha(policy) &&
      (order === undefined || isSha(order)),
    'target',
    '저장소·이슈·설정·순서를 확인하세요.',
  );
  let snapshot;
  try {
    snapshot = await new CheckpointJournal(repo, issue, key).load();
  } catch (error) {
    if (
      error instanceof Halt &&
      (error.code === 'checkpoint_legacy' ||
        (use === 'close_parent' && error.code === 'state_incompatible'))
    )
      return wait(error.code);
    throw error;
  }
  if (!snapshot && use === 'close_parent') {
    const child = await repo.call('/issues/' + issue);
    return child.number === issue &&
      !child.pull_request &&
      child.state === 'closed' &&
      child.state_reason === 'completed' &&
      !has(child, 'ai:stop')
      ? { source: 'github', allowed: true }
      : wait('하위 이슈 완료를 확인하세요.');
  }
  let record: CompletionRecord | undefined;
  if (snapshot) {
    const { execution, request, approval, evidence } = snapshot;
    if (use === 'close_parent' && request.parentOrder !== order)
      return wait('기존 하위 이슈 순서와 다릅니다.');
    if ('reservation' in execution && execution.reservation)
      return wait('미확정 작업이 남아 있습니다.');
    if (
      (evidence.pullNumber !== undefined && !positive(evidence.pullNumber)) ||
      [evidence.head, evidence.base, evidence.mergedSha].some(
        (value) => value !== undefined && !isSha(value),
      )
    )
      return wait('기록된 PR과 커밋을 확인하세요.');
    record = {
      ...evidence,
      ...request,
      policy: approval.policy,
      status: execution.status,
      pending: execution.pending,
      updatedAt: execution.updatedAt,
    };
    if (['needs_human', 'failed', 'ci_failed'].includes(execution.status)) {
      const stop = snapshot.interruptions.at(-1);
      if (
        !stop ||
        !['needs_human', 'failed', 'ci_failed'].includes(stop.status) ||
        stop.pullNumber !== evidence.pullNumber ||
        !(Date.parse(stop.at) <= Date.parse(execution.updatedAt))
      )
        return wait('서명된 중단 시점과 PR을 확인하세요.');
      record.updatedAt = stop.at;
      record.head = stop.head;
    }
  }
  const githubCompletion = config.dependencies?.githubCompletion === true;
  const handover =
    !githubCompletion && record ? await approvedHandover(repo, config, issue, record) : undefined;
  const result = await assessCompletion(
    repo,
    config,
    policy,
    issue,
    order,
    githubCompletion,
    record,
    handover,
  );
  if (!result.source) return wait(result.reason);
  return { source: result.source, allowed: use === 'dependency' || use === 'close_parent' };
}
