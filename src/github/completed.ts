import { RateLimitError, requireRest } from './rate-limit.ts';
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
export async function completedIssues(api: GitHub, issues: Iterable<Json>, key: string) {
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
  for (let i = 0; i + 1 < candidates.length; i += 8) {
    const batch = candidates.slice(i, i + 8);
    const ids = batch.map((item) => item.node_id);
    let reply;
    try {
      reply = await api.query({
        query: `query($ids:[ID!]!){rateLimit{cost} nodes(ids:$ids){... on Issue{
     id number repository{nameWithOwner} state stateReason
     comments(first:8){totalCount pageInfo{hasNextPage} nodes{author{__typename login} body}}
    }}}`,
        variables: { ids },
      });
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      // A failed optional batch must not suppress a follow-up.
      break;
    }
    const nodes = reply?.data?.nodes;
    if (reply?.errors || !Array.isArray(nodes) || nodes.length !== ids.length) break;
    batch.forEach((item, index) => {
      if (finished(item, nodes[index], api.repo, key)) done.add(item.number);
    });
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
