import { isSha, positive, requireThat, type Policy, type State } from './policy.ts';
import type { GitHub, Json } from './github/client.ts';

// Markdown list, quote, task and heading markers and emphasis do not change what a line declares.
const marker = /^(?:>\s*|[-*+]\s+|\d{1,9}[.)]\s+|\[[ xX]\]\s+|#{1,6}\s+)/;
// Emphasis wraps words. A whole run of markers between two letters or digits is part of the
// text, as in #1_2 or #1**2, so it stays and the reference fails the format check.
const emphasis = /[*_`~]+/g;
const word = /[\p{L}\p{N}]/u;
function undecorated(line: string) {
  let text = line.trim();
  for (let i = 0; i < 8; i++) {
    const next = text.replace(marker, '');
    if (next === text) break;
    text = next;
  }
  return text
    .replace(emphasis, (run, at: number) =>
      word.test(text[at - 1] ?? '') && word.test(text[at + run.length] ?? '') ? run : '',
    )
    .trim();
}
const format = '선행 이슈: #번호 또는 선행 PR: #번호 형식과 자기 참조 여부를 확인하세요.';
const sectionFormat =
  '선행 이슈 제목 아래에 선행 이슈: #번호 또는 선행 PR: #번호를 한 줄에 하나씩 적으세요.';

export function references(issue: Json) {
  const issues = new Set<number>(),
    pulls = new Set<number>();
  // Declarations found under the current "선행 이슈" or "선행 PR" heading, if one is open.
  let section: number | undefined;
  const close = () => requireThat(section !== 0, 'dependency_reference', sectionFormat);
  for (const line of (issue.body ?? '').split('\n')) {
    const heading = /^#{1,6}\s/.test(line.trim());
    const text = undecorated(line);
    if (heading) {
      close();
      // A heading that only names the section is not a declaration, but it must not stay empty.
      section = /^선행\s*(?:이슈|PR)\s*[:：]?$/i.test(text) ? 0 : undefined;
      if (section === 0) continue;
    }
    // A bare number under the heading reads as a predecessor but is not a supported declaration.
    requireThat(
      section === undefined || !/^#\d+(?:[\s,]+#\d+)*$/.test(text),
      'dependency_reference',
      sectionFormat,
    );
    // Detect a declaration with every marker removed, then parse the conservative text, so a
    // marker inside the label or the number halts instead of hiding the line.
    if (!/^선행\s*(?:이슈|PR)(?=\s|[:：#]|$)/i.test(text.replace(emphasis, ''))) continue;
    const match = /^선행 (이슈|PR)\s*:\s*#([1-9]\d*)$/.exec(text);
    const n = Number(match?.[2]);
    requireThat(match && positive(n) && n !== issue.number, 'dependency_reference', format);
    (match[1] === 'PR' ? pulls : issues).add(n);
    if (section !== undefined) section++;
  }
  close();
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

export async function mergedOnBase(repo: GitHub, c: Policy, n: number, interrupted?: State) {
  const pr = await repo.call('/pulls/' + n, 'GET', undefined, true);
  if (
    !pr ||
    pr.number !== n ||
    (interrupted !== undefined &&
      // Reopened issues can have older closing references. Require positive time evidence.
      (!(Date.parse(pr.merged_at) > Date.parse(interrupted.updatedAt)) ||
        !pr.head?.ref ||
        pr.head.ref === 'ai/issue-' + interrupted.issue ||
        pr.body?.includes(
          '<!-- ai-dev-workflows ' + c.repository + ' issue ' + interrupted.issue + ' -->',
        ))) ||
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

export async function completedOnGitHub(repo: GitHub, c: Policy, issue: Json, interrupted?: State) {
  if (
    !issue.node_id ||
    issue.pull_request ||
    issue.state !== 'closed' ||
    issue.state_reason !== 'completed'
  )
    return false;
  for (const number of await repo.closingPulls(issue.node_id)) {
    if (number !== interrupted?.pullNumber && (await mergedOnBase(repo, c, number, interrupted)))
      return true;
  }
  return false;
}
