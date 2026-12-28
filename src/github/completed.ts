import { requireRest } from './rate-limit.ts';
import { readIssues, type Seeds } from './batch.ts';
import { type GitHub, has, type Json } from './client.ts';
import { positive, Halt } from '../policy.ts';
import { parseCheckpoint } from './checkpoint.ts';

// This only avoids polling a finished issue for another dispatch. It never supplies
// completion evidence for a dependency, a merge, or the closure of a parent.
function finished(item: Json, node: Json, repo: string, key: string) {
  if (
    node?.id !== item.node_id ||
    node.number !== item.number ||
    node.repository?.nameWithOwner !== repo ||
    node.state !== 'CLOSED' ||
    node.stateReason !== 'COMPLETED'
  )
    return false;
  const comments = node.comments;
  if (
    comments?.totalCount !== item.comments ||
    comments.pageInfo?.hasNextPage !== false ||
    !Array.isArray(comments.nodes) ||
    comments.nodes.length !== item.comments ||
    comments.nodes.some((row: Json) => typeof row?.body !== 'string')
  )
    return false;
  const prefix = '<!-- ' + repo.split('/')[1] + '-ai-state:';
  const matches = comments.nodes.filter((row: Json) => row.body.includes(prefix));
  if (matches.length !== 1) return false;
  const { body, author } = matches[0];
  if (
    author?.__typename !== 'Bot' ||
    !['github-actions', 'github-actions[bot]'].includes(author.login)
  )
    return false;
  try {
    const signed = parseCheckpoint(body, repo, item.number, key);
    return (
      signed.execution.status === 'completed' &&
      !signed.execution.pending &&
      !signed.execution.reservation
    );
  } catch {
    return false;
  }
}

// Limit the size of each reply. Large, incomplete or ambiguous threads are
// handled by the ordinary paginated REST loader, as are single candidates.
// Active issues share the same replies, but only fill the scan's own observation.
export async function completedIssues(
  api: GitHub,
  issues: Iterable<Json>,
  key: string,
  active: Json[] = [],
  seeds?: Seeds,
) {
  const done = new Set<number>();
  const candidates =
    !key || key.length < 32
      ? []
      : Array.from(issues).filter(
          (item) =>
            item.state === 'closed' &&
            item.state_reason === 'completed' &&
            !has(item, 'ai:stop') &&
            typeof item.node_id === 'string' &&
            item.node_id &&
            positive(item.comments) &&
            item.comments <= 8,
        );
  const items = candidates.length > 1 || active.length ? candidates : [];
  const nodes = await readIssues(api, [...active, ...items], seeds, new Set(active));
  for (const item of items) {
    const node = nodes.get(item.number);
    if (node && finished(item, node, api.repo, key)) done.add(item.number);
  }
  const pending = new Set<number>(
    candidates.filter((x) => !done.has(x.number)).map((x) => x.number),
  );
  const bulk = pending.size > 1;
  function beforeRead(id: number) {
    if (!pending.delete(id)) return;
    // Recheck the latest REST headers even after the first fallback GET.
    // Leave one request for the open-parent scan after the last bulk read.
    if (bulk && api.restRemaining === undefined)
      throw new Halt(
        'completion_unverified',
        '완료 근거 재조회에 필요한 REST 여력이 확인되지 않았습니다.',
      );
    requireRest(api, pending.size + (bulk ? 2 : 1));
  }
  return { done, beforeRead };
}
