import { targetPreview } from './outcome.ts';
import { CheckpointJournal } from './github/checkpoint.ts';
import { completion } from './v3/completion.ts';
import {
  assessCompletion,
  blockers,
  mergedOnBase,
  scope,
  branch,
  type ChildEvidence,
} from './dependencies.ts';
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
import { Journal, display, SignedV3Record } from './github/journal.ts';
import { appendFileSync } from 'node:fs';

export { scope, branch };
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
  targetPreview(repo, n, Array.isArray(issue.labels) && has(issue, 'preview'));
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
  // v2 uses the signed interruption's updatedAt as its time evidence. Keep a late
  // resume out of the saving/error path, even when GitHub evidence is still settling.
  // Only the original merged candidate can need engine completion here. Pending writes
  // always go through reconcile. Dependency verification stays in assessCompletion.
  if (
    prior &&
    c.dependencies?.githubCompletion &&
    issue.state === 'closed' &&
    issue.state_reason === 'completed' &&
    ['needs_human', 'failed', 'ci_failed'].includes(prior.status) &&
    !prior.pending &&
    !prior.mergedSha
  ) {
    const pr =
      prior.pullNumber && prior.head ? await repo.call('/pulls/' + prior.pullNumber) : undefined;
    if (
      !pr ||
      pr.number !== prior.pullNumber ||
      pr.merged !== true ||
      pr.head?.sha !== prior.head
    ) {
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          '이슈 #' +
            n +
            ' · 완료로 닫힌 이슈의 중단 기록과 사용량을 보존했습니다. 선행 조건 충족 여부는 후속 작업 대조에서 확인하세요.\n',
        );
      return;
    }
  }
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
  journal: Pick<Journal, 'save' | 'last' | 'find'>;
  s: State;
  started = Date.now();
  constructor(rt: Runtime, journal: Pick<Journal, 'save' | 'last' | 'find'>, s: State) {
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
  protected guardReader() {
    return this.repo;
  }
  async guard(verifyHead = true) {
    const { s } = this;
    const repo = this.guardReader();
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
        (await this.plan(issue, repo)).ready,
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
  async plan(issue: Json, repo = this.repo) {
    return planFor(repo, this.config, this.rt.key, this.s, issue);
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
  async write(intent: Intent, send: () => Promise<void>, before?: () => Promise<unknown>) {
    await this.reserve(intent);
    await before?.();
    try {
      await send();
    } catch {
      /* Reconcile the remote effect even after transport failure. */
    }
    await this.reconcile();
  }
  beforeModel?: (kind: 'develop' | 'review') => Promise<void>;
  afterModel?: (known: boolean) => Promise<void>;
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
        let record;
        try {
          record = await new Journal(repo, sibling, key).predecessor(
            config.dependencies?.githubCompletion === true &&
              order.indexOf(sibling) < order.indexOf(s.issue),
          );
        } catch (error) {
          if (confirmation || !(error instanceof SignedV3Record)) throw error;
          const siblingRecord = await new CheckpointJournal(repo, sibling, key).load();
          if (siblingRecord?.version !== 3) throw error;
          requireThat(
            siblingRecord.request.parentOrder === signature,
            'sequence_changed',
            'v3 하위 작업의 순서를 확인하세요.',
          );
          continue;
        }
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
    const sequential = order.includes(n);
    const expected = sequential && !s.confirmedOrder ? s.parentOrder : undefined;
    try {
      const evidence = await childEvidence(
        repo,
        config,
        key,
        s.policy,
        n,
        expected,
        config.dependencies?.githubCompletion === true && !(s.confirmedOrder && sequential),
      );
      if (!evidence.source) return { plan, ready: false, reason: evidence.reason };
    } catch (error) {
      // A v3 checkpoint may satisfy a dependency, never a v2 resume or sequence override.
      if (!(error instanceof SignedV3Record) || (sequential && s.confirmedOrder)) throw error;
      const evidence = await completion(
        repo,
        config,
        key,
        s.policy,
        n,
        'dependency',
        expected,
        true,
      );
      if (!evidence.source) return { plan, ready: false, reason: evidence.reason };
    }
  }
  return { plan, ready: true };
}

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
): Promise<ChildEvidence<State>> {
  const predecessor = await new Journal(repo, n, key).predecessor(githubCompletion);
  return assessCompletion(repo, config, policy, n, order, githubCompletion, predecessor, 'v2');
}
