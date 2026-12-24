import { manualHandover, blockers, mergedOnBase, completedOnGitHub } from './dependencies.ts';
import {
  charge,
  canExtendDevelopment,
  hash,
  positive,
  proof,
  requireThat,
  type Policy,
  type State,
  type Status,
  type Intent,
  type Ci,
} from './policy.ts';
import {
  developmentLabel,
  approval,
  GitHub,
  has,
  matchesPull,
  type Json,
} from './github/client.ts';
import { Journal, display } from './github/journal.ts';
import { appendFileSync } from 'node:fs';

export function scope(issue: Json) {
  return hash(JSON.stringify([issue.title, issue.body ?? '']));
}
export const branch = (n: number) => 'ai/issue-' + n;
export interface Runtime {
  config: Policy;
  repo: GitHub;
  pub: GitHub;
  key: string;
  issue: number;
  runId: number;
  attempt: number;
  resume: boolean;
  note?: string;
  reviewHead?: string;
  developmentAttempt?: string;
  ciAttempt?: string;
  sequence?: string;
  checkpoint?: string;
  followUp?: boolean;
  triggerLabel?: string;
  policySHA: string;
}
export async function start(rt: Runtime, mode: 'develop' | 'complete') {
  const { config: c, repo, issue: n, key, runId, attempt } = rt;
  requireThat(
    positive(n) && positive(runId) && positive(attempt),
    'identity',
    '이슈와 실행 번호가 필요합니다.',
  );
  const journal = new Journal(repo, n, key);
  const prior = await journal.load();
  // The issue queue may deliver a second wake-up after an earlier one made progress.
  if (
    mode === 'develop' &&
    rt.checkpoint &&
    (!prior || hash(JSON.stringify(prior)) !== rt.checkpoint)
  )
    return;
  if (rt.developmentAttempt)
    requireThat(
      mode === 'develop' &&
        rt.resume &&
        attempt === 1 &&
        !rt.reviewHead &&
        !rt.ciAttempt &&
        !rt.sequence &&
        prior &&
        rt.developmentAttempt === prior.runId + '/' + prior.attempt &&
        canExtendDevelopment(prior, c.limits),
      'manual_input',
      '미게시 개발 한도를 소진한 최신 실행 ID와 시도 번호를 확인하세요.',
    );
  if (rt.reviewHead || rt.note || rt.ciAttempt || rt.sequence)
    requireThat(
      mode === 'develop' && rt.resume && prior && !prior.pending,
      'manual_input',
      '기존 실행의 상태와 승인 범위를 확인하세요.',
    );
  if (rt.followUp && !prior?.pullNumber) return;
  const issue = await repo.call('/issues/' + n);
  requireThat(!issue.pull_request, 'not_issue', 'PR은 개발 대상이 아닙니다.');
  if (
    prior?.status === 'completed' ||
    (!prior && (issue.state !== 'open' || !developmentLabel(issue) || has(issue, 'ai:stop')))
  )
    return;
  // Existing labels are not evidence of a new grant under this workflow version.
  if (
    !prior &&
    (mode !== 'develop' || attempt !== 1 || rt.triggerLabel !== developmentLabel(issue))
  )
    return;
  if (
    prior &&
    !rt.resume &&
    ['needs_human', 'failed', 'stopped', 'ci_failed'].includes(prior.status)
  )
    return;
  const label = developmentLabel(issue);
  const grant = label && (await approval(repo, issue, label));
  requireThat(prior || grant, 'unapproved', '개발 승인자를 확인할 수 없습니다.');
  const s: State = prior ?? {
    version: 1,
    repo: c.repository,
    issue: n,
    runId,
    attempt,
    scope: scope(issue),
    approval: grant!.id,
    policy: rt.policySHA,
    developer: label === 'ai:develop' ? 'codex' : 'claude',
    status: 'queued',
    phase: 'preflight',
    counts: {},
    updatedAt: '',
  };
  if (
    mode === 'develop' &&
    rt.resume &&
    prior?.status === 'stopped' &&
    !has(issue, 'ai:stop') &&
    grant?.stopId
  ) {
    s.confirmedStop = grant.stopId;
  }
  // Remove old free-form hold text only after verifying the signed checkpoint.
  if (
    !s.reasonDetailCode &&
    (s.reasonCode === 'developer_blocked' || s.reasonCode === 'review_blocked')
  )
    s.reason = s.reason?.replace(/^((?:개발자|리뷰어)가 사람 확인을 요청했습니다\.).*$/s, '$1');
  if (s.reviewReport && !s.reviewReport.structuredHolds) {
    if (s.reviewReport.body.startsWith('## ⚪ 판단 보류')) delete s.reviewReport;
    else
      s.reviewReport.history = s.reviewReport.history.filter(
        (line) => !line.includes(' · ⚪ 판단 보류 · '),
      );
  }
  const session = new Session(rt, journal, s);
  s.runId = runId;
  s.attempt = attempt;
  delete s.model;
  return session;
}

export class Session {
  manualStarted = false;
  reviewChanged = false;
  observedCi?: { proof: string; result: Ci };
  async checkCi(head: string, pr: number) {
    const candidate = proof(this.s.base!, head);
    this.observedCi = { proof: candidate, result: 'unknown' };
    const result = await this.repo.ci(this.config, head, pr);
    this.observedCi.result = result;
    return result;
  }
  rt: Runtime;
  journal: Journal;
  s: State;
  started = Date.now();
  constructor(rt: Runtime, journal: Journal, s: State) {
    this.rt = rt;
    this.journal = journal;
    this.s = s;
  }
  get config() {
    return this.rt.config;
  }
  get pub() {
    return this.rt.pub;
  }
  get repo() {
    return this.rt.repo;
  }
  get branch() {
    return branch(this.s.issue);
  }
  get marker() {
    return '<!-- ai-dev-workflows ' + this.s.repo + ' issue ' + this.s.issue + ' -->';
  }
  async save(status?: Status, phase?: string, reasonCode?: string, reason?: string) {
    if (status) {
      this.s.status = status;
      delete this.s.failureKind;
      this.s.reasonCode = reasonCode;
      delete this.s.reasonDetailCode;
      if (reason) this.s.reason = reason;
      else delete this.s.reason;
    }
    if (phase) {
      this.s.phase = phase;
      delete this.s.model;
    }
    await this.journal.save(this.s, this.config.limits);
  }
  summary() {
    const path = process.env.GITHUB_STEP_SUMMARY;
    if (path) appendFileSync(path, display(this.s, this.config.limits) + '\n\n');
  }
  async guard(verifyHead = true) {
    const { s, repo } = this;
    requireThat(
      Date.now() - this.started < this.config.limits.minutes * 60000,
      'time_limit',
      '전체 실행 시간을 초과했습니다.',
    );
    requireThat(
      s.repo === this.config.repository && s.policy === this.rt.policySHA,
      'policy_changed',
      '이전 실행과 적용 정책이 다릅니다.',
    );
    const issue = await repo.call('/issues/' + s.issue);
    requireThat(
      !issue.pull_request &&
        issue.state === 'open' &&
        !has(issue, 'ai:stop') &&
        developmentLabel(issue),
      'stopped',
      '실행 승인이 취소됐거나 이슈가 닫혔습니다.',
    );
    const label = developmentLabel(issue);
    const grant = label && (await approval(repo, issue, label));
    requireThat(
      s.scope === scope(issue) &&
        grant &&
        grant.id === s.approval &&
        s.developer === (label === 'ai:develop' ? 'codex' : 'claude'),
      'scope_changed',
      '요청 또는 승인 범위가 변경됐습니다.',
    );
    requireThat(
      !grant.stopId || s.confirmedStop === grant.stopId,
      'stopped',
      '중단 기록이 있습니다. 담당자가 수동으로 재개하세요.',
    );
    if (!s.base) {
      const edited = await repo.lastEdit(issue.node_id);
      requireThat(
        !edited || Date.parse(edited) < Date.parse(grant.created_at),
        'scope_changed',
        '승인 후 이슈가 바뀌었습니다. 변경된 요청을 다시 승인하세요.',
      );
    }
    const latest = await repo.call(
      '/contents/.github/ai-development.json?ref=' + encodeURIComponent(this.config.base),
    );
    requireThat(
      latest.type === 'file' &&
        hash(Buffer.from(latest.content, 'base64').toString()) === this.rt.policySHA,
      'policy_changed',
      '저장소 설정이 바뀌었습니다.',
    );
    if (verifyHead)
      requireThat(
        (await repo.head(this.branch)) === (s.head ?? null),
        'head_changed',
        '작업 브랜치가 수동으로 변경됐습니다.',
      );
    if (s.plan)
      requireThat(
        (await this.plan(issue)).ready,
        'dependency_changed',
        '선행 작업의 완료 근거가 변경됐습니다.',
      );
    return issue;
  }
  async pull() {
    const { s } = this;
    const pr = await this.repo.call('/pulls/' + s.pullNumber);
    requireThat(
      !!s.head &&
        matchesPull(pr, s.repo, this.branch, this.config.base, s.head) &&
        pr.body?.includes(this.marker),
      'pr_changed',
      '연결 PR의 대상 또는 HEAD가 다릅니다.',
    );
    return pr;
  }
  async plan(issue: Json) {
    return planFor(this.repo, this.config, this.rt.key, this.s, issue);
  }
  async failedCI() {
    const { s, config, repo } = this;
    requireThat(
      s.head &&
        s.pullNumber &&
        s.base &&
        s.base === (await repo.head(config.base)) &&
        s.validated === proof(s.base, s.head) &&
        s.reviewed === s.validated &&
        (await this.pull()).state === 'open',
      'ci_candidate',
      '검증·리뷰와 최신 기준을 확인하세요.',
    );
    const run = await repo.ciRun(config, s.head, s.pullNumber);
    requireThat(
      run?.status === 'completed' &&
        run.conclusion === 'failure' &&
        positive(run.id) &&
        positive(run.run_attempt) &&
        this.rt.ciAttempt === run.id + '/' + run.run_attempt,
      'ci_attempt',
      '현재 HEAD의 최신 실패 실행과 시도를 확인하세요.',
    );
    return { workflow: config.ci.workflow, runId: run.id, attempt: run.run_attempt, head: s.head };
  }
  async reserve(intent: Intent) {
    requireThat(!this.s.pending, 'uncertain', '이전 쓰기 결과를 먼저 대조하세요.');
    charge(this.s, 'write_' + intent.kind, this.config.limits.attempts);
    this.s.pending = intent;
    await this.save();
  }
  async findPull() {
    const { s } = this;
    const results = await this.repo.list(
      '/pulls?state=all&head=' + encodeURIComponent(s.repo.split('/')[0] + ':' + this.branch),
    );
    if (!results.length) return;
    requireThat(
      results.length === 1 &&
        s.head &&
        matchesPull(results[0], s.repo, this.branch, this.config.base, s.head) &&
        results[0].body?.includes(this.marker),
      'pr_changed',
      '기존 PR 연결을 확인하세요.',
    );
    return results[0];
  }
  async reconcile(allowRetry = false) {
    const { s } = this;
    const p = s.pending;
    if (!p) return;
    if (p.kind === 'push') {
      const actual = await this.repo.head(this.branch);
      if (actual === p.sha) {
        s.head = p.sha;
        s.base = p.base;
        s.validated = proof(p.base, p.sha);
        delete s.reviewed;
      } else
        requireThat(
          allowRetry && actual === p.previous,
          'uncertain_push',
          '커밋 게시 여부를 확인하세요.',
        );
    } else if (p.kind === 'pr') {
      const pr = await this.findPull();
      if (pr) s.pullNumber = pr.number;
      else requireThat(allowRetry, 'uncertain_pr', 'PR 게시 여부를 확인하세요.');
    } else {
      const pr = await this.pull();
      if (p.kind === 'ready')
        requireThat(!pr.draft || allowRetry, 'uncertain_ready', 'PR 준비 상태를 확인하세요.');
      else if (p.kind === 'merge')
        requireThat(pr.merged || allowRetry, 'uncertain_merge', '머지 결과를 확인하세요.');
      else requireThat(pr.merged, 'uncertain_close', '머지 결과를 확인하세요.');
    }
    delete s.pending;
    await this.save();
  }
}

export async function planFor(
  repo: GitHub,
  config: Policy,
  key: string,
  s: State,
  issue: Json,
  confirmation?: string,
) {
  const body = config.dependencies?.body === true;
  const { issues: deps, pulls } = await blockers(repo, issue, body);
  const children = await repo.list('/issues/' + s.issue + '/sub_issues');
  requireThat(
    !children.length && !has(issue, 'ai:sequential'),
    'parent',
    '상위 조율 이슈는 직접 개발할 수 없습니다.',
  );
  const parent = await repo.call('/issues/' + s.issue + '/parent', 'GET', undefined, true);
  const previous = new Set<number>();
  let order: number[] = [];
  if (!parent || !has(parent, 'ai:sequential')) {
    requireThat(
      !s.parentOrder && !confirmation,
      'sequence_changed',
      '기존 순차 계획을 확인하세요.',
    );
    if (parent) {
      requireThat(
        parent.repository_url === issue.repository_url &&
          parent.state === 'open' &&
          !has(parent, 'ai:stop') &&
          !developmentLabel(parent),
        'parent_policy',
        '상위 이슈 상태를 확인하세요.',
      );
      const events = await repo.list('/issues/' + parent.number + '/events');
      requireThat(
        s.plan || !events.some((e) => e.label?.name === 'ai:sequential' && e.event === 'unlabeled'),
        'sequence_changed',
        '순차 라벨 제거로 기존 계획을 해제할 수 없습니다.',
      );
    }
  } else {
    // Keep the signed independent plan intact if a parent is switched mid-run.
    requireThat(
      !s.plan || s.parentOrder || confirmation,
      'sequence_changed',
      '기존 독립 작업의 계획을 확인하세요.',
    );
    const parentGrant = await approval(repo, parent, 'ai:sequential');
    requireThat(
      config.sequential &&
        parent.repository_url === issue.repository_url &&
        has(parent, 'ai:sequential') &&
        !developmentLabel(parent) &&
        parent.state === 'open' &&
        !has(parent, 'ai:stop') &&
        parentGrant &&
        !parentGrant.stopId,
      'parent_policy',
      '상위 이슈의 순차 승인을 확인하세요.',
    );
    const siblings = await repo.list('/issues/' + parent.number + '/sub_issues');
    requireThat(
      siblings.every(
        (v) =>
          v.repository_url === issue.repository_url &&
          !v.sub_issues_summary?.total &&
          !has(v, 'ai:sequential') &&
          !v.pull_request,
      ),
      'nested',
      '다른 저장소 또는 중첩된 하위 이슈입니다.',
    );
    order = siblings.map((v) => v.number);
    const signature = hash(JSON.stringify([parent.number, order]));
    if (confirmation) {
      requireThat(
        confirmation === parent.number + '/' + order.join(',') &&
          !s.base &&
          !s.head &&
          !s.pullNumber &&
          !s.pending &&
          ['waiting_dependency', 'needs_human'].includes(s.status),
        'sequence_changed',
        '아직 시작하지 않은 다음 작업과 전체 순서를 확인하세요.',
      );
      s.confirmedOrder = signature;
      delete s.parentOrder;
      delete s.plan;
    }
    requireThat(
      !s.parentOrder || s.parentOrder === signature,
      'sequence_changed',
      '상위 이슈 구성이 바뀌었습니다.',
    );
    if (!s.parentOrder) {
      for (const sibling of order) {
        if (sibling === s.issue) continue;
        const record = await new Journal(repo, sibling, key).predecessor(
          config.dependencies?.githubCompletion === true &&
            order.indexOf(sibling) < order.indexOf(s.issue),
        );
        requireThat(
          confirmation
            ? order.indexOf(sibling) < order.indexOf(s.issue)
              ? record?.status === 'completed'
              : !record ||
                (!record.base &&
                  !record.head &&
                  !record.pullNumber &&
                  !record.pending &&
                  ['waiting_dependency', 'needs_human'].includes(record.status))
            : !record || record.parentOrder === signature,
          'sequence_changed',
          '기존 하위 작업과 순서가 다릅니다.',
        );
      }
    }
    s.parentOrder = signature;
    const index = order.indexOf(s.issue);
    requireThat(index >= 0, 'sequence_changed', '순차 관계가 변경됐습니다.');
    order.slice(0, index).forEach((n) => previous.add(n));
  }
  for (const d of deps) {
    requireThat(!d.pull_request && positive(d.number), 'dependency', '선행 이슈를 확인하세요.');
    requireThat(
      d.repository_url === issue.repository_url &&
        d.number !== s.issue &&
        (!order.includes(d.number) || previous.has(d.number)),
      'dependency_order',
      '선행 관계가 순서와 일치하지 않습니다.',
    );
    previous.add(d.number);
  }
  if (deps.length || (body && previous.size)) {
    const done = new Set<number>();
    const visit = async (n: number, stack: Set<number>): Promise<void> => {
      requireThat(!stack.has(n), 'dependency_cycle', '순환하는 선행 관계입니다.');
      if (done.has(n)) return;
      const node = body ? await repo.call('/issues/' + n) : { number: n };
      if (body)
        requireThat(
          node.number === n && !node.pull_request && node.repository_url === issue.repository_url,
          'dependency',
          '같은 저장소의 선행 이슈를 확인하세요.',
        );
      const nested = await blockers(repo, node, body);
      const path = new Set([...stack, n]);
      for (const prev of nested.issues) {
        requireThat(
          prev.repository_url === issue.repository_url &&
            positive(prev.number) &&
            !prev.pull_request,
          'dependency',
          '같은 저장소의 선행 이슈만 처리합니다.',
        );
        requireThat(
          !order.includes(prev.number) || order.indexOf(prev.number) < order.indexOf(s.issue),
          'dependency_order',
          '선행 순서를 확인하세요.',
        );
        await visit(prev.number, path);
      }
      done.add(n);
    };
    for (const n of body ? previous : deps.map((d) => d.number)) await visit(n, new Set([s.issue]));
  }
  const plan = hash(
    JSON.stringify([parent?.number, order, [...previous], ...(pulls.length ? [pulls] : [])]),
  );
  requireThat(!s.plan || s.plan === plan, 'sequence_changed', '순서나 선행 관계가 바뀌었습니다.');
  for (const n of pulls)
    if (!(await mergedOnBase(repo, config, n)))
      return {
        plan,
        ready: false,
        reason: '선행 PR #' + n + '의 기준 브랜치 머지를 확인할 수 없습니다.',
      };
  for (const n of previous) {
    const evidence = await childEvidence(
      repo,
      config,
      key,
      s.policy,
      n,
      order.includes(n) && !s.confirmedOrder ? s.parentOrder : undefined,
      config.dependencies?.githubCompletion === true && !(s.confirmedOrder && order.includes(n)),
    );
    if (!evidence.source) return { plan, ready: false, reason: evidence.reason };
  }
  return { plan, ready: true };
}

type ChildEvidence =
  | { source: 'engine'; record: State }
  | { source: 'handover' | 'direct' | 'github'; record?: State }
  | { source: undefined; record?: State; reason: string };

export async function verifiedChild(...args: Parameters<typeof childEvidence>) {
  return !!(await childEvidence(...args)).source;
}

export async function childEvidence(
  repo: GitHub,
  config: Policy,
  key: string,
  policy: string,
  n: number,
  order?: string,
  githubCompletion = false,
): Promise<ChildEvidence> {
  const predecessor = await new Journal(repo, n, key).predecessor(githubCompletion);
  const wait = (detail: string): ChildEvidence => ({
    source: undefined,
    record: predecessor,
    reason: '선행 이슈 #' + n + ' · ' + detail,
  });
  if (predecessor?.pending) return wait('미확정 작업이 남아 있습니다.');
  if (githubCompletion && predecessor?.status === 'stopped')
    return wait('stopped 상태는 수동 인계 대상에 포함되지 않습니다.');
  if (
    predecessor?.status !== 'completed' &&
    (!githubCompletion ||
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
        if (!(await manualHandover(repo, config, prevIssue, predecessor, prior)))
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
    if (!(await completedOnGitHub(repo, config, prevIssue, predecessor)))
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
    !pr.merged ||
    !pr.body?.includes('<!-- ai-dev-workflows ' + config.repository + ' issue ' + n + ' -->') ||
    pr.merge_commit_sha !== predecessor.mergedSha ||
    !matchesPull(pr, config.repository, branch(n), config.base, predecessor.head) ||
    (await repo.ci(config, predecessor.head, pr.number)) !== 'pass'
  )
    return wait('엔진 완료 근거를 확인할 수 없습니다.');

  return { source: 'engine', record: predecessor };
}
