import { requireRest, RateLimitError, RestUnverified } from './rate-limit.ts';
import { type GitHub, type Json } from './client.ts';
import { isSha, positive } from '../policy.ts';

const issueUnit = 8;
const pullUnit = 20;
const commentUnit = 8;

// Reads that a batch could not replace. Check the latest REST headers before the first one
// and again before each of the others. One further request stays for the scan that follows.
export class Fallback {
  #pending = new Set<string>();
  #bulk = false;
  require(api: GitHub, paths: Iterable<string>) {
    for (const path of paths) this.#pending.add(path);
    if (this.#pending.size > 1) this.#bulk = true;
    if (this.#pending.size) this.#check(api);
  }
  spend(api: GitHub, path: string) {
    if (!this.#pending.has(path)) return;
    this.#check(api);
    this.#pending.delete(path);
  }
  #check(api: GitHub) {
    if (this.#bulk && api.restRemaining === undefined) throw new RestUnverified();
    requireRest(api, this.#pending.size + (this.#bulk ? 1 : 0));
  }
}

// Verified GraphQL facts in the REST shape their readers expect. One set belongs to
// one observation or one reconciliation scan. It is never kept across a write or a run.
export class Seeds {
  calls = new Map<string, Json | null>();
  lists = new Map<string, Json[]>();
  closing = new Map<string, number[]>();
  edits = new Map<string, string | null>();
  tried = new Set<string>();
  fallback = new Fallback();
}
const owners = new WeakMap<object, Seeds>();
export const seed = (reader: object, seeds: Seeds) => owners.set(reader, seeds);
export const seedsOf = (reader: object) => owners.get(reader);

const complete = (page: Json | undefined, size: number): page is Json =>
  page?.pageInfo?.hasNextPage === false &&
  Array.isArray(page.nodes) &&
  page.nodes.length <= size &&
  page.totalCount === page.nodes.length;
const time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));

const issueQuery = `query($ids:[ID!]!){rateLimit{cost} nodes(ids:$ids){__typename ... on Issue{
 id number title state stateReason updatedAt lastEditedAt repository{nameWithOwner}
 labels(first:30){totalCount pageInfo{hasNextPage} nodes{name}}
 parent{number} subIssues(first:1){totalCount} blockedBy(first:1){totalCount}
 comments(first:${commentUnit}){totalCount pageInfo{hasNextPage} nodes{fullDatabaseId createdAt updatedAt author{__typename login} body}}
 closedByPullRequestsReferences(first:10){totalCount pageInfo{hasNextPage} nodes{number repository{nameWithOwner}}}
}}}`;

function matches(item: Json, node: Json | null | undefined, repo: string): node is Json {
  return (
    node?.__typename === 'Issue' &&
    node.id === item.node_id &&
    node.number === item.number &&
    node.repository?.nameWithOwner === repo
  );
}

// REST ids exceed 32 bits, so only the BigInt field identifies a comment.
function comments(node: Json): Json[] | undefined {
  if (!complete(node.comments, commentUnit)) return;
  const rows = [];
  for (const row of node.comments.nodes) {
    const id = Number(row?.fullDatabaseId);
    if (!positive(id) || typeof row.body !== 'string' || typeof row.author?.login !== 'string')
      return;
    const { __typename: type, login } = row.author;
    rows.push({
      id,
      body: row.body,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
      user: {
        type,
        // GraphQL drops the suffix that separates an app from a user of the same name.
        login: type === 'Bot' && !login.endsWith('[bot]') ? login + '[bot]' : login,
      },
    });
  }
  return rows;
}

// The REST row stays the source of the body and summaries. The node only confirms that
// the row is current. updatedAt says nothing about children, permissions, PRs or CI.
function confirms(item: Json, node: Json) {
  if (
    !complete(node.labels, 30) ||
    node.labels.nodes.some((l: Json) => typeof l?.name !== 'string') ||
    !Array.isArray(item.labels) ||
    !time(item.updated_at)
  )
    return false;
  const names = (rows: Json[]) => JSON.stringify(rows.map((l) => l.name).sort());
  return (
    node.title === item.title &&
    ['OPEN', 'CLOSED'].includes(node.state) &&
    node.state === item.state?.toUpperCase() &&
    Object.hasOwn(node, 'stateReason') &&
    (node.stateReason ?? null) === (item.state_reason?.toUpperCase() ?? null) &&
    Date.parse(node.updatedAt) === Date.parse(item.updated_at) &&
    names(node.labels.nodes) === names(item.labels)
  );
}

function put(seeds: Seeds, item: Json, node: Json, repo: string) {
  const path = '/issues/' + item.number;
  const rows = comments(node);
  if (rows) seeds.lists.set(path + '/comments', rows);
  if (confirms(item, node)) seeds.calls.set(path, item);
  // Only an empty relation needs no further facts. Others keep their REST rows.
  if (node.subIssues?.totalCount === 0) seeds.lists.set(path + '/sub_issues', []);
  if (node.blockedBy?.totalCount === 0) seeds.lists.set(path + '/dependencies/blocked_by', []);
  if (node.parent === null) seeds.calls.set(path + '/parent', null);
  if (node.lastEditedAt === null || time(node.lastEditedAt))
    seeds.edits.set(node.id, node.lastEditedAt);
  const links = node.closedByPullRequestsReferences;
  if (
    complete(links, 10) &&
    links.nodes.every((x: Json) => positive(x?.number) && x.repository?.nameWithOwner)
  )
    seeds.closing.set(
      node.id,
      links.nodes
        .filter((x: Json) => x.repository.nameWithOwner === repo)
        .map((x: Json) => x.number),
    );
}

async function read(api: GitHub, query: string, variables: Json) {
  try {
    if (api.graphExhaustedUntil && api.graphExhaustedUntil > api.wallNow())
      throw new RateLimitError(api.graphExhaustedUntil, 'primary');
    const reply = await api.query({ query, variables });
    // Data beside an error may be partial. Treat the whole reply as unknown.
    return reply?.errors ? undefined : reply?.data;
  } catch (error) {
    if (error instanceof RateLimitError) throw error;
  }
}

// Returns verified nodes by issue number. A missing entry is unknown, never absent or done.
// Only rows in `keep` fill the observation; the others are inspected by the caller.
export async function readIssues(
  api: GitHub,
  items: Iterable<Json>,
  seeds?: Seeds,
  keep?: Set<Json>,
) {
  const found = new Map<number, Json>();
  const unique = new Map<string, Json>();
  const numbers = new Map<number, string>();
  const conflicts = new Set<number>();
  for (const item of items) {
    const { node_id: id, number: n } = item;
    if (typeof id !== 'string' || !id || !positive(n)) continue;
    const existing = unique.get(id);
    if (existing && existing.number !== n) {
      conflicts.add(existing.number);
      conflicts.add(n);
    }
    if (numbers.has(n) && numbers.get(n) !== id) conflicts.add(n);
    numbers.set(n, id);
    unique.set(id, item);
  }
  const all = [...unique.values()].filter((item) => !conflicts.has(item.number));
  for (let i = 0; i < all.length; i += issueUnit) {
    const batch = all.slice(i, i + issueUnit);
    const data = await read(api, issueQuery, { ids: batch.map((x) => x.node_id) });
    if (!Array.isArray(data?.nodes) || data.nodes.length !== batch.length) break;
    batch.forEach((item, index) => {
      const node = data.nodes[index];
      if (!matches(item, node, api.repo)) return;
      found.set(item.number, node);
      if (seeds && (!keep || keep.has(item))) put(seeds, item, node, api.repo);
    });
  }
  return found;
}

const pullFields = `__typename number state merged isDraft body createdAt mergedAt repository{nameWithOwner}
 headRefName headRefOid headRepository{nameWithOwner} baseRefName baseRefOid baseRepository{nameWithOwner}
 mergeCommit{oid} mergedBy{__typename login}`;

function pull(node: Json | null | undefined, n: number, repo: string): Json | undefined {
  if (
    node?.__typename !== 'PullRequest' ||
    node.number !== n ||
    node.repository?.nameWithOwner !== repo ||
    !['OPEN', 'CLOSED', 'MERGED'].includes(node.state) ||
    node.merged !== (node.state === 'MERGED') ||
    typeof node.isDraft !== 'boolean' ||
    typeof node.body !== 'string' ||
    !node.headRefName ||
    !isSha(node.headRefOid) ||
    !node.headRepository?.nameWithOwner ||
    !node.baseRefName ||
    !isSha(node.baseRefOid) ||
    node.baseRepository?.nameWithOwner !== repo ||
    !time(node.createdAt) ||
    (node.merged && (!isSha(node.mergeCommit?.oid) || !time(node.mergedAt)))
  )
    return;
  const by = node.mergedBy;
  return {
    number: n,
    state: node.state === 'OPEN' ? 'open' : 'closed',
    merged: node.merged,
    draft: node.isDraft,
    body: node.body,
    created_at: node.createdAt,
    merged_at: node.mergedAt ?? null,
    merge_commit_sha: node.merged ? node.mergeCommit.oid : null,
    merged_by: by ? { type: by.__typename, login: by.login } : null,
    head: {
      ref: node.headRefName,
      sha: node.headRefOid,
      repo: { full_name: node.headRepository.nameWithOwner },
    },
    base: {
      ref: node.baseRefName,
      sha: node.baseRefOid,
      repo: { full_name: node.baseRepository.nameWithOwner },
    },
  };
}

// PR numbers come from signed records or closing links. Neither provides a node id.
export async function readPulls(api: GitHub, numbers: Iterable<number>, seeds: Seeds) {
  const [owner, name] = api.repo.split('/');
  const wanted = [...new Set(numbers)].filter(
    (n) => positive(n) && n <= 2147483647 && !seeds.tried.has('pull:' + n),
  );
  if (wanted.length < 2) return;
  for (let i = 0; i < wanted.length; i += pullUnit) {
    const batch = wanted.slice(i, i + pullUnit);
    const data = await read(
      api,
      `query($owner:String!,$name:String!){rateLimit{cost} repository(owner:$owner,name:$name){${batch
        .map((n) => 'p' + n + ':pullRequest(number:' + n + '){...f}')
        .join(' ')}}} fragment f on PullRequest{${pullFields}}`,
      { owner, name },
    );
    if (!data?.repository) break;
    for (const n of batch) {
      seeds.tried.add('pull:' + n);
      const value = pull(data.repository['p' + n], n, api.repo);
      if (value) seeds.calls.set('/pulls/' + n, value);
    }
  }
  const missing = wanted.map((n) => '/pulls/' + n).filter((path) => !seeds.calls.has(path));
  seeds.fallback.require(api, missing);
}

// Relations and records of several issues. What stays unknown is read over REST only
// while the last known quota covers every such record.
export async function prefetchIssues(api: GitHub, items: Iterable<Json>, seeds: Seeds, least = 2) {
  const fresh = [...items].filter((x) => !seeds.tried.has('issue:' + x.number));
  if (fresh.length < least) return;
  for (const x of fresh) seeds.tried.add('issue:' + x.number);
  await readIssues(api, fresh, seeds);
  requireRecords(api, fresh, seeds);
}
export function requireRecords(api: GitHub, items: Json[], seeds: Seeds) {
  const missing: string[] = [];
  for (const x of items) {
    const path = '/issues/' + x.number;
    if (!seeds.lists.has(path + '/comments')) missing.push(path + '/comments');
    // A usable signed record does not establish the current labels or state.
    if (x.node_id && !seeds.calls.has(path)) missing.push(path);
  }
  seeds.fallback.require(api, missing);
}
