import { isSha, positive, requireThat, type Policy } from './policy.ts';
import type { GitHub, Json } from './github/client.ts';

export function references(issue: Json) {
  const issues = new Set<number>(),
    pulls = new Set<number>();
  for (const line of (issue.body ?? '').split('\n')) {
    const text = line.trim();
    if (!/^선행\s*(?:이슈|PR)(?=\s|[:：#]|$)/i.test(text)) continue;
    const match = /^선행 (이슈|PR)\s*:\s*#([1-9]\d*)$/.exec(text);
    const n = Number(match?.[2]);
    requireThat(
      match && positive(n) && n !== issue.number,
      'dependency_reference',
      '선행 이슈: #번호 또는 선행 PR: #번호 형식과 자기 참조 여부를 확인하세요.',
    );
    (match[1] === 'PR' ? pulls : issues).add(n);
  }
  return { issues, pulls };
}

// Resolve explicit and native predecessors through the same repository-scoped API.
export async function blockers(repo: GitHub, issue: Json, body: boolean) {
  const native: Json[] = await repo.list('/issues/' + issue.number + '/dependencies/blocked_by');
  if (!body) return { issues: native, pulls: [] as number[] };
  const refs = references(issue);
  const issues = [...native];
  for (const n of refs.issues) {
    if (issues.some((d) => d.number === n)) continue;
    issues.push({ number: n, repository_url: issue.repository_url });
  }
  return { issues, pulls: [...refs.pulls] };
}

export async function mergedOnBase(repo: GitHub, c: Policy, n: number) {
  const pr = await repo.call('/pulls/' + n, 'GET', undefined, true);
  if (
    !pr ||
    pr.number !== n ||
    pr.merged !== true ||
    pr.base?.repo?.full_name !== c.repository ||
    ![c.base, ...(c.dependencies?.previousBases ?? [])].includes(pr.base.ref) ||
    !isSha(pr.merge_commit_sha)
  )
    return false;
  const tip = await repo.head(c.base);
  if (!isSha(tip)) return false;
  const sha = pr.merge_commit_sha;
  if (tip === sha) return true;
  const compare = await repo.call(
    '/compare/' + sha + '...' + tip + '?per_page=1',
    'GET',
    undefined,
    true,
  );
  return compare?.status === 'ahead' && compare.merge_base_commit?.sha === sha;
}

export async function completedOnGitHub(repo: GitHub, c: Policy, issue: Json) {
  if (
    !issue.node_id ||
    issue.pull_request ||
    issue.state !== 'closed' ||
    issue.state_reason !== 'completed'
  )
    return false;
  for (const number of await repo.closingPulls(issue.node_id)) {
    if (await mergedOnBase(repo, c, number)) return true;
  }
  return false;
}
