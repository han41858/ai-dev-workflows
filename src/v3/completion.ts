import { assessCompletion, type CompletionRecord } from '../dependencies.ts';
import { CheckpointJournal } from '../github/checkpoint.ts';
import type { GitHub } from '../github/client.ts';
import { isSha, positive, requireThat, type Policy } from '../policy.ts';

type Use = 'dependency' | 'confirm_sequence' | 'close_parent';
type Result =
  | { source: 'engine' | 'handover' | 'direct' | 'github'; allowed: boolean }
  | { source: undefined; allowed: false; reason: string };
const wait = (reason: string): Result => ({ source: undefined, allowed: false, reason });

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
  requireV3 = false,
): Promise<Result> {
  requireThat(
    repo.repo === config.repository &&
      positive(issue) &&
      isSha(policy) &&
      (order === undefined || isSha(order)),
    'target',
    '저장소·이슈·설정·순서를 확인하세요.',
  );
  const snapshot = await new CheckpointJournal(repo, issue, key).load();
  if (requireV3)
    requireThat(snapshot?.version === 3, 'state_incompatible', 'v3 서명 기록을 확인하세요.');
  let record: CompletionRecord | undefined;
  if (snapshot) {
    const { execution, request, approval, evidence } = snapshot;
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
    // For v2 the latest save remains a conservative cutoff. Never infer
    // an earlier stop or substitute display timestamps for v3 history.
    if (
      snapshot.version === 3 &&
      ['needs_human', 'failed', 'ci_failed'].includes(execution.status)
    ) {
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
  const result = await assessCompletion(
    repo,
    config,
    policy,
    issue,
    order,
    config.dependencies?.githubCompletion === true,
    record,
    'v3',
  );
  if (!result.source) return wait(result.reason);
  const allowed =
    use === 'dependency' ||
    (result.source === 'engine' &&
      (use === 'confirm_sequence' ||
        (use === 'close_parent' && !!order && config.closeParent === true)));
  return { source: result.source, allowed };
}
