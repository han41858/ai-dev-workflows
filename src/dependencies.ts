import { hash, proof, isSha, positive, requireThat, type Policy, type State } from './policy.ts';
import { has, matchesPull, type GitHub, type Json } from './github/client.ts';

// Markdown list, quote, task and heading markers and emphasis do not change what a line declares.
const markers = /^(?:>\s*|[-*+]\s+|\d{1,9}[.)]\s+|\[[ xX]\]\s+|#{1,6}\s+)+/;
// Emphasis wraps words. A whole run of markers between two letters or digits is part of the
// text, as in #1_2 or #1**2, so it stays and the reference fails the format check. So do an
// underscore without its pair, as in #12_, and a strikethrough that covers only part of a line.
const emphasis = /[*_`~]+/g;
const underscores = /(?<![\p{L}\p{N}_])(_+)([^_]+)\1(?![\p{L}\p{N}])/gu;
const word = /[\p{L}\p{N}]/u;
const undecorated = (content: string) =>
  content
    .replace(underscores, '$2')
    .replace(/[*`]+/g, (run, at: number, text: string) =>
      word.test(text[at - 1] ?? '') && word.test(text[at + run.length] ?? '') ? run : '',
    )
    .trim();
// One strikethrough around the whole content withdraws the line.
const withdrawn = /^[*_]*(~~?)(?![\s~])[^~]*[^\s~\\]\1[*_]*$/;
// A comment on one line is hidden from readers, such as guidance in an issue template.
const comment = /^<!--(?:(?!-->).)*-->$/;
const sectionName = /^선행\s*(?:이슈|PR)\s*[:：]?$/i;
const mention = /[#＃]\d|\/(?:issues|pull)\/\d/;
const label = /^선행\s*(?:이슈|PR)/i;
// The label inside a link, table cell or other punctuation.
const wrappedLabel = /^[^\p{L}\p{N}]+선행\s*(?:이슈|PR)/iu;
// A complete sentence without a number, link or colon. "…입니다" may name a predecessor by title.
const sentence = /^\s+\p{L}[\p{L}\s,.!?()'"·]*(?:(?<!입니|이)다|[세해어아돼]요)[.!?]?$/u;
// A wrong or misplaced separator, or a number attached to the label.
const misplaced = /^(?:\p{L}+\s*[:：;；]|[^\p{L}\p{N}]*\p{N})/u;
const format = '선행 이슈: #번호 또는 선행 PR: #번호 형식과 자기 참조 여부를 확인하세요.';
const sectionFormat =
  '선행 이슈 제목 아래에 선행 이슈: #번호 또는 선행 PR: #번호를 한 줄에 하나씩 적으세요.';

export function references(issue: Json) {
  const issues = new Set<number>(),
    pulls = new Set<number>();
  // Open headings by quote depth. Declarations are counted under a "선행 이슈" or "선행 PR" one.
  const sections: { depth: number; count?: number }[] = [];
  const close = (depth: number) => {
    while (sections.length && sections.at(-1)!.depth >= depth)
      requireThat(sections.pop()!.count !== 0, 'dependency_reference', sectionFormat);
  };
  // Quote depth of a sentence about predecessors. It lasts until the next heading.
  let explained: number | undefined;
  for (const raw of (issue.body ?? '').split('\n')) {
    const line = raw.trim();
    if (/^[>\s]*$/.test(line)) continue;
    const quotes = /^[>\s]*/.exec(line)![0];
    const depth = quotes.replace(/\s/g, '').length;
    const heading = /^#{1,6}\s/.test(line.slice(quotes.length));
    const content = line.replace(markers, '');
    const text = undecorated(content);
    // Detect with every marker removed, then parse the conservative text, so a marker inside
    // the label or the number halts instead of hiding the line.
    const plain = content.replace(emphasis, '').trim();
    const struck = withdrawn.test(content);
    // A heading ends the sections of its own quote, and leaving a quote ends those inside it.
    close(heading ? depth : depth + 1);
    if (heading) {
      if (explained !== undefined && depth <= explained) explained = undefined;
      // A heading that only names the section is not a declaration, but it must not stay empty
      // unless it is struck.
      const named = sectionName.test(struck ? plain : text);
      sections.push({ depth, count: named ? Number(struck) : undefined });
      if (named) continue;
    }
    if (struck || comment.test(content)) continue;
    const found = label.exec(plain);
    if (!found) {
      // Under the heading, after a sentence about predecessors or beside the label, any
      // reference may name a predecessor. Prose cannot be told apart reliably, so it halts.
      requireThat(
        !mention.test(plain) ||
          (explained === undefined &&
            sections.at(-1)?.count === undefined &&
            !wrappedLabel.test(plain)),
        'dependency_reference',
        sectionFormat,
      );
      continue;
    }
    const rest = plain.slice(found[0].length);
    if (!heading && sentence.test(rest)) {
      explained = Math.min(depth, explained ?? depth);
      continue;
    }
    // Other words that only begin like the label are prose unless they name a reference.
    if (!/^(?:[\s:：#]|$)/.test(rest) && !misplaced.test(rest) && !mention.test(rest)) continue;
    const match = /^선행 (이슈|PR)\s*:\s*#([1-9]\d*)$/.exec(text);
    const n = Number(match?.[2]);
    requireThat(match && positive(n) && n !== issue.number, 'dependency_reference', format);
    (match[1] === 'PR' ? pulls : issues).add(n);
    const section = sections.findLast((s) => s.count !== undefined);
    if (section) section.count!++;
  }
  close(0);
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

export async function mergedOnBase(
  repo: GitHub,
  c: Policy,
  n: number,
  interrupted?: CompletionRecord,
  authorized?: HandoverTarget,
) {
  const pr = await repo.call('/pulls/' + n, 'GET', undefined, true);
  if (
    !pr ||
    pr.number !== n ||
    pr.state !== 'closed' ||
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
  if (authorized) {
    if (
      pr.number !== authorized.pullNumber ||
      pr.base.ref !== c.base ||
      pr.head?.repo?.full_name !== c.repository ||
      pr.head.sha !== authorized.head ||
      pr.merge_commit_sha !== authorized.mergedSha
    )
      return false;
    const run = await repo.ciRun(c, authorized.head, n);
    if (
      !run ||
      run.head_sha !== authorized.head ||
      run.head_branch !== pr.head.ref ||
      !(Date.parse(run.created_at) <= Date.parse(pr.merged_at))
    )
      return false;
    for (const actor of [run.actor, pr.merged_by]) {
      if (actor?.type !== 'User' || !actor.login || !(await repo.writer(actor.login))) return false;
    }
    if ((await repo.ciJobs(c, authorized.head, run)) !== 'pass') return false;
  }
  return reachable(repo, c, pr.merge_commit_sha);
}
export async function reachable(repo: GitHub, c: Policy, sha: string) {
  const tip = await repo.head(c.base);
  if (!isSha(tip)) return false;

  if (tip === sha) return true;
  const compare = await repo.call(
    '/compare/' + sha + '...' + tip + '?per_page=1',
    'GET',
    undefined,
    true,
  );
  return compare?.status === 'ahead' && compare.merge_base_commit?.sha === sha;
}

export async function completedOnGitHub(
  repo: GitHub,
  c: Policy,
  issue: Json,
  interrupted?: CompletionRecord,
  authorized?: HandoverTarget,
) {
  if (
    !issue.node_id ||
    issue.pull_request ||
    issue.state !== 'closed' ||
    issue.state_reason !== 'completed'
  )
    return false;
  const links = [...(await repo.closingPulls(issue.node_id))];
  if (authorized && (links.length !== 1 || links[0] !== authorized.pullNumber)) return false;
  for (const number of links) {
    if (
      number !== interrupted?.pullNumber &&
      (await mergedOnBase(repo, c, number, interrupted, authorized))
    )
      return true;
  }
  return false;
}

// Only called after verifying the journal, interruption, issue scope, order and policy.
// No state is changed. In particular the old review cannot authorize the new HEAD.
export async function manualHandover(
  repo: GitHub,
  c: Policy,
  issue: Json,
  s: CompletionRecord,
  pr: Json,
) {
  const head = pr.head?.sha;
  const branch = 'ai/issue-' + issue.number;
  if (
    !issue.node_id ||
    pr.number !== s.pullNumber ||
    pr.merged !== true ||
    pr.state !== 'closed' ||
    !isSha(s.head) ||
    !isSha(head) ||
    head === s.head ||
    !isSha(pr.merge_commit_sha) ||
    !matchesPull(pr, c.repository, branch, c.base, head) ||
    !pr.body?.includes('<!-- ai-dev-workflows ' + c.repository + ' issue ' + issue.number + ' -->')
  )
    return false;
  const links = [...(await repo.closingPulls(issue.node_id))];
  if (links.length !== 1 || links[0] !== pr.number) return false;
  const events = await repo.list('/issues/' + issue.number + '/events');
  const changes = events.filter(
    (e) => e.label?.name === 'ai:stop' && ['labeled', 'unlabeled'].includes(e.event),
  );
  if (changes.at(-1)?.event !== 'unlabeled') return false;
  const run = await repo.ciRun(c, head, pr.number);
  const committed = Date.parse(run?.head_commit?.timestamp);
  // Later stop cycles must neither erase nor establish a handover for this HEAD.
  const stop = changes.findLast(
    (e) =>
      e.event === 'labeled' &&
      Date.parse(s.updatedAt) < Date.parse(e.created_at) &&
      Date.parse(e.created_at) < committed,
  );
  if (!stop) return false;
  // Use the original PR event actor, never the rerun requester or Git author strings.
  if (
    !run ||
    run.head_sha !== head ||
    run.head_commit?.id !== head ||
    run.head_branch !== branch ||
    !(
      committed <= Date.parse(run.created_at) &&
      Date.parse(run.created_at) <= Date.parse(pr.merged_at)
    )
  )
    return false;
  const actors = [stop.actor, run.actor, pr.merged_by];
  if (actors.some((a) => a?.type !== 'User' || !a.login)) return false;
  for (const login of new Set<string>(actors.map((a) => a.login)))
    if (!(await repo.writer(login))) return false;
  const diff = await repo.call(
    '/compare/' + s.head + '...' + head + '?per_page=1',
    'GET',
    undefined,
    true,
  );
  return (
    diff?.status === 'ahead' &&
    diff.merge_base_commit?.sha === s.head &&
    (await reachable(repo, c, pr.merge_commit_sha)) &&
    (await repo.ciJobs(c, head, run)) === 'pass'
  );
}

export function scope(issue: Json) {
  return hash(JSON.stringify([issue.title, issue.body ?? '']));
}
export const branch = (n: number) => 'ai/issue-' + n;

export type CompletionRecord = Pick<
  State,
  | 'issue'
  | 'status'
  | 'updatedAt'
  | 'pending'
  | 'policy'
  | 'scope'
  | 'parentOrder'
  | 'base'
  | 'head'
  | 'pullNumber'
  | 'validated'
  | 'reviewed'
  | 'mergedSha'
>;

export type HandoverTarget = { pullNumber: number; head: string; mergedSha: string };

export type ChildEvidence<T extends CompletionRecord> =
  | { source: 'engine'; record: T }
  | { source: 'handover' | 'direct' | 'github'; record?: T }
  | { source: undefined; record?: T; reason: string };

// The caller authenticates the journal. This read-only check never grants an action.
export async function assessCompletion<T extends CompletionRecord>(
  repo: GitHub,
  config: Policy,
  policy: string,
  n: number,
  order: string | undefined,
  githubCompletion: boolean,
  predecessor: T | undefined,
  handover?: HandoverTarget,
): Promise<ChildEvidence<T>> {
  const wait = (detail: string): ChildEvidence<T> => ({
    source: undefined,
    record: predecessor,
    reason: '선행 이슈 #' + n + ' · ' + detail,
  });
  if (predecessor?.pending) return wait('미확정 작업이 남아 있습니다.');
  if (githubCompletion && predecessor?.status === 'stopped')
    return wait('stopped 상태는 수동 인계 대상에 포함되지 않습니다.');
  if (
    predecessor?.status !== 'completed' &&
    ((!githubCompletion && !handover) ||
      // Read-only parent verifiers may expose only the signed completion APIs.
      typeof repo.closingPulls !== 'function' ||
      typeof repo.head !== 'function' ||
      (predecessor && !['needs_human', 'failed', 'ci_failed'].includes(predecessor.status)))
  )
    return wait('엔진 완료를 기다리고 있습니다.');
  const prevIssue = await repo.call('/issues/' + n);
  if (prevIssue.number !== n || prevIssue.pull_request || has(prevIssue, 'ai:stop'))
    return wait('이슈 또는 중단 라벨을 확인하세요.');
  if (prevIssue.state !== 'closed') return wait('완료를 기다리고 있습니다.');
  if (prevIssue.state_reason !== 'completed') return wait('완료로 종료되지 않았습니다.');
  if (predecessor) {
    if (order && predecessor.parentOrder !== order) return wait('기존 하위 이슈 순서와 다릅니다.');
    if (predecessor.policy !== policy)
      return wait('기록 당시의 .github/ai-development.json 설정과 다릅니다.');
    if (predecessor.scope !== scope(prevIssue))
      return wait('기록 당시의 이슈 제목 또는 본문과 다릅니다.');
  }

  if (predecessor?.status !== 'completed') {
    // Read-only dependency evidence. Never downgrade signed engine completion checks.
    if (predecessor?.mergedSha) return wait('엔진 머지 기록을 확인하세요.');
    if (predecessor) {
      const ref = config.repository.split('/')[0] + ':' + branch(n);
      if ((await repo.list('/pulls?state=open&head=' + encodeURIComponent(ref))).length)
        return wait('엔진 작업 브랜치의 열린 PR을 확인하세요.');
    }
    if (predecessor?.pullNumber) {
      const prior = await repo.call('/pulls/' + predecessor.pullNumber);
      if (prior.merged === true) {
        if (
          (handover &&
            (prior.number !== handover.pullNumber ||
              prior.head?.sha !== handover.head ||
              prior.merge_commit_sha !== handover.mergedSha)) ||
          !(await manualHandover(repo, config, prevIssue, predecessor, prior))
        )
          return wait(
            '엔진 PR #' +
              predecessor.pullNumber +
              '의 수동 인계 순서(ai:stop 추가 → 새 커밋 → 필수 CI 통과 → 기준 브랜치 머지)와 종료 연결을 확인하세요.',
          );
        return { source: 'handover', record: predecessor };
      }
      if (
        prior.number !== predecessor.pullNumber ||
        prior.state !== 'closed' ||
        prior.merged !== false
      )
        return wait(
          '엔진 PR #' +
            predecessor.pullNumber +
            '의 인계 머지 또는 별도 PR을 위한 미머지 종료를 확인하세요.',
        );
    }
    if (
      (!githubCompletion && (!handover || predecessor?.pullNumber || predecessor?.head)) ||
      !(await completedOnGitHub(repo, config, prevIssue, predecessor, handover))
    )
      return wait(
        predecessor
          ? '중단 후 이슈를 종료한 별도 PR의 기준 브랜치 머지를 확인할 수 없습니다.'
          : '이슈를 종료한 PR의 기준 브랜치 머지를 확인할 수 없습니다.',
      );
    return { source: predecessor ? 'direct' : 'github', record: predecessor };
  }
  if (
    !predecessor.pullNumber ||
    !predecessor.base ||
    !predecessor.head ||
    !predecessor.mergedSha ||
    predecessor.reviewed !== proof(predecessor.base, predecessor.head) ||
    predecessor.reviewed !== predecessor.validated
  )
    return wait('엔진 완료 근거를 확인할 수 없습니다.');
  const pr = await repo.call('/pulls/' + predecessor.pullNumber);
  if (
    pr.number !== predecessor.pullNumber ||
    !pr.body?.includes('<!-- ai-dev-workflows ' + config.repository + ' issue ' + n + ' -->') ||
    pr.merge_commit_sha !== predecessor.mergedSha ||
    !matchesPull(pr, config.repository, branch(n), config.base, predecessor.head) ||
    pr.merged !== true ||
    pr.state !== 'closed' ||
    !isSha(predecessor.base) ||
    !isSha(predecessor.head) ||
    !isSha(predecessor.mergedSha) ||
    !(await reachable(repo, config, predecessor.mergedSha)) ||
    (await repo.ci(config, predecessor.head, pr.number)) !== 'pass'
  )
    return wait('엔진 완료 근거를 확인할 수 없습니다.');

  return { source: 'engine', record: predecessor };
}
