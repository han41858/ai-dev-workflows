import { handoffAuthors } from './head-handoff.ts';
import { ciScopeId, contract, grant } from '../repair-context.ts';
import {
  collectCiEvidence,
  contradictsRun,
  failedJobSources,
  type FailedJob,
} from '../ci-diagnosis.ts';
import { RateLimitError, requireRest } from '../github/rate-limit.ts';
import { unconditional } from '../github/client.ts';
import { CheckpointJournal, type Checkpoint } from '../github/checkpoint.ts';
import { scope } from '../dependencies.ts';
import { Session, type Phase } from '../session.ts';
import { Development, verifiedProgress, type Hooks } from '../development.ts';
import { charge, Halt, proof, requireThat, positive, type State, type Intent } from '../policy.ts';
import { observationReader, current, dispatchKey, type Execution, type Proofs } from './live.ts';
import { mergePathNote } from './merge-paths.ts';
import { publishMergePathNotice, publishReview } from '../review-report.ts';
import { profileFor } from '../model/profile.ts';
import { ModelHold } from '../model/hold.ts';
import { resultError } from '../model/result-error.ts';
import { failureKind, GithubUnavailable, reportError, reportHalt } from '../diagnostic.ts';
import type { GitHub, Json } from '../github/client.ts';

type Stage = 'issue' | 'merge' | 'followup';
type Live = Awaited<ReturnType<typeof current>>;
async function load(book: CheckpointJournal) {
  return (await book.load()) ?? null;
}
function state(rt: Execution, c: Checkpoint | null, live: Live): State {
  const { target } = live.decision;
  const { preview, ...evidence } = c?.evidence ?? {};
  return {
    version: 1,
    repo: rt.repo.repo,
    issue: rt.issue,
    approval: target.approval!,
    developer: target.developer!,
    // An earlier record without a profile keeps the pair it was approved with.
    models: c ? c.approval.models : profileFor(rt.config),
    scope: scope(live.issue),
    policy: rt.policySHA,
    plan: target.plan,
    parentOrder: target.parentOrder,
    confirmedStop: target.stop,
    status: 'queued',
    phase: 'preflight',
    updatedAt: '',
    ...c?.execution,
    ...evidence,
    counts: { ...c?.usage },
    runId: rt.runId,
    attempt: rt.attempt,
  };
}

// Reuse the guarded workspace, validation, edit policy and independent reviewer.
// The checkpoint owns the request/write counters, including transport retries.
class IssueSession extends Session {
  declare rt: Execution;
  book: CheckpointJournal;
  policies?: Map<string, string>;
  proofs?: Proofs;
  private verified?: string;
  protected override async verifyPolicy(repo: GitHub) {
    // When the plan is present, current() verifies policy against its observed base.
    if (!this.s.plan) await super.verifyPolicy(repo);
  }
  private stamp(issue: Json, step?: Phase) {
    return step && this.s.plan
      ? JSON.stringify([
          step,
          this.s.plan,
          this.s.approval,
          issue.node_id,
          issue.repository_url,
          scope(issue),
          issue.labels,
          issue.parent_issue_url,
          issue.sub_issues_summary,
          issue.issue_dependencies_summary,
        ])
      : undefined;
  }
  // current() has just checked the complete plan, authorizations and edit history. Re-read only
  // the target instead of repeating that observation. Unless the caller names the same phase
  // again, the next guard is a full check.
  async begin(live: Live, verifyHead = true, step: Phase = 'entry') {
    this.verified = this.stamp(live.issue, step);
    return this.guard(verifyHead, step);
  }
  async beginPhase(live: Live) {
    const { action } = live.decision;
    const step =
      action === 'develop'
        ? 'development'
        : action === 'review'
          ? 'review'
          : action === 'repair'
            ? 'ci_repair'
            : undefined;
    await this.begin(live, true, step);
  }
  protected override async verifyPreflight(repo: GitHub, issue: Json, step?: Phase) {
    // Only named phases opt in. Never carry a grant or dependency decision across a write.
    const stamp = this.stamp(issue, step);
    if (!this.s.ciGrant && stamp && stamp === this.verified) return;
    this.verified = undefined;
    await super.verifyPreflight(repo, issue, step);
    this.verified = stamp;
  }
  constructor(rt: Execution, book: CheckpointJournal, s: State) {
    super(rt, book, s);
    this.book = book;
    let id: string;
    this.beforeModel = async (kind, count) => {
      const sequence = (s.counts.requests ?? 0) + count;
      id = await book.beginModel(rt, kind, s.head ?? s.base!, sequence, count, s);
      s.counts.requests = sequence;
    };
    this.afterModel = async (known) => book.endModel(rt, id, known, s);
  }
  protected override guardReader() {
    return observationReader(this.repo, this.proofs);
  }
  override async plan(_issue: Json, reader = this.guardReader()) {
    const last = this.book.last;
    const c = await load(this.book);
    requireThat(last === this.book.last, 'stale_state', '승인 기록이 변경됐습니다.');
    requireThat(c, 'checkpoint_conflict', '승인 기록을 확인하세요.');
    // Check the live consumer’s dependencies without clearing its durable reservation.
    if (this.book.received(c)) delete c.execution.reservation;
    const { decision } = await current({ ...this.rt, resume: false }, c, false, {
      reader,
      policies: this.policies,
      relationsOnly: !c.evidence.mergedSha && c.execution.status !== 'merged',
    });
    return {
      plan: this.s.plan!,
      ready:
        decision.target.plan === this.s.plan &&
        decision.reason !== 'waiting_dependency' &&
        decision.reason !== 'sequence_changed' &&
        decision.reason !== 'state_conflict',
    };
  }
  // The next reservation or durable save carries it. A failure still saves the whole state.
  override async mark(status: State['status'], phase: string) {
    const { s } = this;
    s.status = status;
    s.phase = phase;
    delete s.failureKind;
    delete s.reasonCode;
    delete s.reasonDetailCode;
    delete s.reason;
    delete s.model;
  }
  override async write(
    intent: Intent,
    send: () => Promise<void>,
    before?: () => Promise<unknown>,
    settled?: Partial<State>,
  ) {
    await before?.();
    const { s, rt, book } = this;
    const key = 'write_' + intent.kind;
    const sequence = (s.counts[key] ?? 0) + 1;
    const after: State = { ...s, ...settled, counts: { ...s.counts, [key]: sequence } };
    if (intent.kind === 'push') {
      after.base = intent.base;
      after.head = intent.sha;
      after.validated = proof(intent.base, intent.sha);
      delete after.reviewed;
      delete after.preview;
    }
    const result = await book.perform(rt, { ...intent, sequence }, send, undefined, {
      state: intent.kind === 'close' ? undefined : s,
      settled: settled || intent.kind === 'push' ? after : undefined,
    });
    requireThat(result.status === 'confirmed', 'duplicate', '이미 처리한 요청입니다.');
    s.counts[key] = sequence;
    if (intent.kind === 'push') {
      s.base = after.base;
      s.head = after.head;
      s.validated = after.validated;
      delete s.reviewed;
      delete s.preview;
    } else if (intent.kind === 'pr') s.pullNumber = (await load(book))!.evidence.pullNumber;
  }
}

async function failedCiDetails(ctx: IssueSession) {
  const failed = await ctx.failedCI();
  const jobs = await ctx.repo.list(
    '/actions/runs/' + failed.runId + '/attempts/' + failed.attempt + '/jobs',
    'jobs',
  );
  const run = { ...failed, pr: ctx.s.pullNumber! };
  // Checked before any charge or model request. A memo does not stand in for a wrong run.
  requireThat(
    !contradictsRun(jobs, run, ctx.repo.repo),
    'ci_candidate',
    '실패한 작업이 승인한 CI 실행과 일치하지 않습니다. 최신 실패 실행을 확인하세요.',
  );
  const sources = failedJobSources(jobs, run, ctx.repo.repo);
  requireThat(
    sources.length || ctx.rt.note,
    'ci_candidate',
    '실패한 작업을 확인할 수 없으면 개발 메모에 실패 요약을 입력하세요.',
  );
  // The names are confirmed here. Evidence of the logs is added once the source is ready.
  const failedJobs: FailedJob[] = sources.map(({ name, steps, timedOut }) => ({
    name,
    steps,
    kind: timedOut ? 'timeout' : 'unknown',
  }));
  return { failure: { ...failed, failedJobs }, sources };
}

async function adoptHead(ctx: IssueSession, live: Live, hooks: Hooks) {
  const { s, rt, config, book } = ctx;
  const { manual, checkpoint } = live.input;
  const { head, base } = live.decision.target;
  requireThat(
    manual?.kind === 'handoff' &&
      manual.transfer &&
      checkpoint &&
      checkpoint !== 'conflict' &&
      head &&
      base &&
      s.head &&
      s.base,
    'handoff_candidate',
    '기존 PR과 인계 대상을 확인하세요.',
  );
  const h = manual.transfer;
  const next: State = {
    ...structuredClone(s),
    base,
    head,
    validated: undefined,
    reviewed: undefined,
    formatProof: undefined,
    preview: undefined,
    queueAt: undefined,
    // A comparison against the former base may include files changed on main.
    priorReview: base === s.base ? s.priorReview : undefined,
    comparison: base === s.base ? s.comparison : undefined,
    lastFinding: base === s.base ? s.lastFinding : undefined,
    authors: handoffAuthors(s.authors, h.authors),
    headHandoffs: [
      ...(s.headHandoffs ?? []),
      {
        ...h,
        actor: manual.actor,
        runId: rt.runId,
        base,
        from: { head: s.head, base: s.base, validated: s.validated, reviewed: s.reviewed },
      },
    ],
  };
  const candidate = new IssueSession(rt, book, next);
  const dev = new Development(candidate, hooks);
  try {
    await candidate.begin(live);
    await candidate.pull(true);
    requireThat(
      (await ctx.pub.access(config.base, true)) === base,
      'base_moved',
      '기준이 변경됐습니다.',
    );
    await dev.source();
    for (const ancestor of [s.head, base])
      requireThat(
        dev.work.git(['merge-base', ancestor, head]).trim() === ancestor,
        'handoff_history',
        '기존 후보와 최신 기준을 모두 포함하는 HEAD가 필요합니다.',
      );
    dev.validatePublishedCandidate();
    const fresh = await current(rt, checkpoint, false);
    requireThat(
      fresh.decision.action === 'handoff' &&
        fresh.decision.target.head === head &&
        fresh.decision.target.base === base &&
        fresh.decision.target.stop === next.confirmedStop &&
        (await ctx.repo.head(ctx.branch)) === head,
      'handoff_candidate',
      '검증 중 승인 또는 인계 대상이 변경됐습니다.',
    );
    charge(next, 'development_runs', config.limits.attempts);
    await candidate.save('reviewing', 'review');
    Object.assign(s, next);
    ctx.rt = { ...rt, note: undefined, reviewHead: undefined };
    await new Development(ctx, { ...hooks, snapshot: () => dev.work }).review();
  } finally {
    dev.dispose();
    await publishReview(ctx);
  }
}

async function work(ctx: IssueSession, live: Live, hooks: Hooks) {
  const { action, target } = live.decision;
  if (action === 'handoff') return adoptHead(ctx, live, hooks);
  const { s, config: c, rt } = ctx;
  const failedCI = action === 'repair' ? await failedCiDetails(ctx) : undefined;
  const failure = failedCI?.failure;
  if (action === 'develop' && rt.developmentAttempt) {
    charge(s, 'manual_development', 1);
    s.manualDevelopment = { source: rt.developmentAttempt, runId: rt.runId };
  } else if (action === 'repair') {
    const v = contract(rt.note);
    requireThat(v !== false, 'ci_candidate', '추가 승인 입력을 확인하세요.');
    if (live.decision.reason === 'manual_ci_scope')
      requireThat(
        v && s.ciScopeHold === ciScopeId(v, s.confirmedStop),
        'ci_candidate',
        '보류된 CI 대상을 확인하세요.',
      );
    if (v) {
      const actor = rt.actor;
      requireThat(
        actor &&
          rt.attempt === 1 &&
          (await ctx.repo.writer(actor)) &&
          v.head === s.head &&
          v.base === s.base &&
          v.issue === s.issue &&
          v.pr === s.pullNumber &&
          v.source === rt.ciAttempt,
        'ci_candidate',
        '추가 승인 대상을 확인하세요.',
      );
      s.ciGrant = grant(rt.key, s, actor, v);
    }
    if (live.decision.reason === 'manual_ci_scope') {
      charge(s, 'manual_ci_scope', 1);
      delete s.ciScopeHold;
    } else charge(s, 'manual_ci', 1);
  } else if (action === 'review' && rt.reviewHead) charge(s, 'manual_review', 1);
  else if (action === 'develop' || action === 'review')
    charge(s, 'development_runs', c.limits.attempts);
  const resumePublication = live.decision.reason === 'publication_resume';
  await ctx.save('developing', resumePublication ? 'publication' : 'preflight');
  await ctx.beginPhase(live);
  requireThat(
    (await ctx.pub.access(c.base, true)) === target.base,
    'base_moved',
    '기준이 변경됐습니다.',
  );
  const dev = new Development(ctx, hooks);
  try {
    await dev.source();
    if (resumePublication) {
      requireThat(!(await ctx.findPull()), 'existing_pr', '기존 PR을 확인하세요.');
      s.title = '자동 개발 #' + s.issue;
      s.summary = '게시된 후보를 복구하고 격리 검사와 독립 리뷰를 다시 확인합니다.';
    }
    if (action === 'refresh') return await dev.refresh(target.base!);
    if (live.decision.reason === 'revision_resume') {
      const refreshBase = s.base === target.base ? undefined : target.base;
      if (refreshBase) dev.work.git(['merge-base', '--is-ancestor', s.base!, refreshBase]);
      requireThat((await ctx.pull()).draft, 'pr_changed', '기존 Draft PR을 확인하세요.');
      await dev.revalidate();
      return await dev.review(refreshBase);
    }
    requireThat(s.base === target.base, 'base_moved', '기준이 변경됐습니다.');
    if (action === 'validate') {
      await dev.revalidate();
      if (!s.pullNumber && !resumePublication) {
        s.title = '자동 개발 #' + s.issue;
        s.summary = 'GitHub 한도 초기화 후 기존 후보를 다시 검증했습니다.';
      }
    }
    if (failure && failedCI) {
      // Optional evidence: any failed read leaves the confirmed names and the memo as they were.
      failure.failedJobs = await collectCiEvidence(
        ctx.repo,
        { ...failure, pr: s.pullNumber! },
        failedCI.sources,
        dev.readablePaths(),
      );
      s.lastRepair = { phase: 'ci_repair', reason: 'required_ci_failed', result: 'pending' };
      try {
        await dev.develop('ci_repair', { failedCI: failure });
      } catch (error) {
        if (
          error instanceof ModelHold &&
          error.code === 'developer_blocked' &&
          (error.reasonDetailCode === 'edit_scope' ||
            error.reasonDetailCode === 'human_decision') &&
          !s.ciGrant &&
          s.phase === 'ci_repair' &&
          s.head === failure.head &&
          s.base &&
          s.pullNumber
        ) {
          s.ciScopeHold = ciScopeId(
            {
              issue: s.issue,
              pr: s.pullNumber,
              head: failure.head,
              base: s.base,
              source: failure.runId + '/' + failure.attempt,
            },
            s.confirmedStop,
          );
        }
        throw error;
      }
    } else if (action === 'develop') await dev.develop('development');
    await dev.draft();
    await dev.review();
  } finally {
    dev.dispose();
    await publishReview(ctx);
  }
}

async function merge(ctx: IssueSession, live: Live) {
  const { s, rt, book } = ctx;
  const { head, base, pull } = live.decision.target;
  // The full check runs again below, after the reservation and just before the transport.
  await ctx.begin(live);
  await ctx.mark('waiting_merge', 'merge');
  const approved = await load(book);
  const outcome = await book.perform(
    rt,
    { kind: 'merge', sha: head!, sequence: (s.counts.write_merge ?? 0) + 1 },
    async () => {
      await ctx.pub.call('/pulls/' + s.pullNumber + '/merge', 'PUT', {
        sha: head,
        merge_method: 'squash',
      });
    },
    async () => {
      const before = rt.repo.waits,
        pubBefore = ctx.pub.waits;
      // Recheck the exact approved target after reservation, before transport.
      const { decision: d } = await current(rt, approved, true);
      return (
        d.action === 'merge' &&
        d.target.head === head &&
        d.target.base === base &&
        d.target.pull === pull &&
        d.target.preview === live.decision.target.preview &&
        (await ctx.pub.access(ctx.config.base, true)) === base &&
        before === rt.repo.waits &&
        pubBefore === ctx.pub.waits
      );
    },
    { state: s },
  );
  return outcome.status === 'confirmed';
}

export async function execute(rt: Execution, stage: Stage, hooks: Hooks = {}) {
  const { repo, issue, key } = rt;
  requireThat(
    positive(issue) &&
      positive(rt.runId) &&
      positive(rt.attempt) &&
      repo.repo === rt.config.repository &&
      rt.pub.repo === repo.repo,
    'target',
    '실행 대상을 확인하세요.',
  );
  repo.shareLimits(rt.pub);
  const book = new CheckpointJournal(repo, issue, key);
  try {
    const run = () => advance(rt, stage, hooks, book);
    return await (stage === 'merge' ? unconditional(run) : run());
  } catch (error) {
    if (!(error instanceof RateLimitError)) throw error;
    try {
      await book.defer(rt, error.retryAt);
    } catch (write) {
      if (!(write instanceof RateLimitError)) throw write;
    }
    return waiting(rt);
  }
}
function waiting(rt: Execution): Live['decision'] {
  return {
    action: 'wait',
    reason: 'github_rate_limit',
    target: { repo: rt.repo.repo, issue: rt.issue },
    recheck: 'observation',
  };
}
async function advance(rt: Execution, stage: Stage, hooks: Hooks, book: CheckpointJournal) {
  const { repo, issue } = rt;
  const policies = stage === 'merge' ? undefined : new Map<string, string>();
  const proofs: Proofs | undefined = stage === 'merge' ? undefined : new Map();
  book.trace = rt.trace;
  let task = rt;
  for (let step = 0; step < 8; step++) {
    const c = await load(book);
    if ((c?.execution.retryAt ?? 0) > Date.now()) return waiting(rt);
    if (rt.abandon) {
      requireThat(
        stage === 'issue' && rt.resume && rt.actor && rt.attempt === 1,
        'operator',
        '예약 확인 권한이 필요합니다.',
      );
      await book.abandon(rt, rt.abandon, rt.actor);
      return (await current({ ...rt, resume: false }, await load(book), false)).decision;
    }
    const live = await current(task, c, stage === 'merge', { policies, proofs });
    const d = live.decision;
    if (
      step === 0 &&
      stage === 'issue' &&
      rt.checkpoint &&
      (!c || dispatchKey(c, d) !== rt.checkpoint)
    )
      return {
        ...d,
        action: 'wait' as const,
        reason: 'stale_state',
        recheck: 'observation' as const,
      };
    if (stage === 'merge') {
      if (
        d.action === 'merge' &&
        !(await merge(new IssueSession(rt, book, state(rt, c, live)), live))
      )
        return {
          ...d,
          action: 'release' as const,
          reason: 'approval_changed',
          recheck: 'observation' as const,
        };
      return d;
    }
    // A stop can arrive between jobs. Do not rewrite an earlier handover
    // interruption, adopt a changed issue, or wake a merged candidate.
    const observed = live.input.observation;
    if (
      (d.reason === 'stopped' || d.reason === 'stop_confirmation') &&
      c &&
      ['waiting_ci', 'waiting_merge'].includes(c.execution.status) &&
      observed.kind === 'observed' &&
      observed.issue.state === 'open' &&
      observed.candidate?.pr.merged === false &&
      c.approval.policy === rt.policySHA &&
      c.request.scope === scope(live.issue)
    ) {
      await book.save(
        {
          ...state(task, c, live),
          ...c.request,
          approval: c.approval.event,
          developer: c.approval.developer,
          confirmedStop: c.approval.confirmedStop,
          status: 'stopped',
          phase: 'preflight',
          reasonCode: 'stopped',
        },
        rt.config.limits,
      );
      return d;
    }
    if (d.action === 'reapprove') {
      const event = d.target.approval!;
      await book.renewApproval(task, event, async (record) => {
        const { decision: fresh } = await current(task, record, false, { policies, proofs });
        return fresh.action === 'reapprove' && fresh.target.approval === event
          ? { confirmedStop: fresh.target.stop }
          : false;
      });
      continue;
    }
    if (d.action === 'reconcile') {
      await book.recover(rt);
      continue;
    }
    const resumed = live.input.manual?.kind === 'resume';
    const confirmed = resumed && d.target.stop && d.target.stop !== c?.approval.confirmedStop;
    // The merge job has no manual inputs. Persist a successful resumption, then
    // let that job independently recheck the candidate and current protections.
    if (
      d.action === 'queue_merge' &&
      c &&
      resumed &&
      (['needs_human', 'failed', 'stopped'].includes(c.execution.status) || confirmed)
    ) {
      const ctx = new IssueSession(task, book, state(task, c, live));
      await ctx.save('waiting_merge', 'merge');
    }
    if (d.action === 'done' || d.action === 'release' || d.action === 'queue_merge') return d;
    if (!d.target.plan || !d.target.approval || d.reason === 'sequence_changed') return d;
    const ctx = new IssueSession(task, book, state(task, c, live));
    ctx.policies = policies;
    ctx.proofs = proofs;
    const s = ctx.s;
    if (d.action === 'hold' || d.action === 'wait' || d.action === 'human') {
      if (c && d.reason === 'merged_head_changed' && s.reasonCode !== d.reason)
        await ctx.save('needs_human', 'completion', d.reason);
      if (
        c &&
        ['manual_merge', 'manual_merge_path', 'merge_paths_unknown', 'protected_path'].includes(
          d.reason,
        ) &&
        (confirmed || s.reasonCode !== d.reason)
      ) {
        await ctx.save(
          d.reason === 'protected_path' ? 'needs_human' : 'waiting_merge',
          'merge',
          d.reason,
        );
        const note = mergePathNote(d.reason, live.input.mergePaths);
        if (note) await publishMergePathNotice(ctx, note);
      }
      if (c && d.reason === 'ci_pending' && (confirmed || s.status !== 'waiting_ci'))
        await ctx.save('waiting_ci', 'ci', 'ci_running');
      // An unaccepted replacement approval cannot update the previous approval's record.
      if (
        c &&
        d.target.approval === c.approval.event &&
        d.reason === 'model_profile_changed' &&
        (confirmed || s.reasonCode !== d.reason)
      )
        await ctx.save(
          s.status === 'ci_failed' ? 'ci_failed' : 'needs_human',
          undefined,
          'model_profile_changed',
        );
      if (
        d.reason === 'waiting_dependency' &&
        (!c || (c.execution.status === 'waiting_dependency' && confirmed))
      )
        await ctx.save('waiting_dependency', 'preflight', 'predecessor');
      if (
        d.reason === 'budget_exhausted' &&
        s.base &&
        s.base !== d.target.base &&
        !(s.phase === 'base_refresh' && s.reasonCode === 'budget_exhausted')
      ) {
        const limits = rt.config.limits;
        const refresh = (s.counts.base_refresh ?? 0) >= limits.refreshes;
        await book.save(
          { ...s, status: 'needs_human', phase: 'base_refresh', reasonCode: d.reason },
          limits,
          {
            budget: refresh ? 'base_refresh' : 'requests',
            limit: refresh ? limits.refreshes : limits.requests,
          },
        );
      }
      if (c && d.reason === 'ci_failed' && (confirmed || s.status !== 'ci_failed'))
        await ctx.save('ci_failed', 'ci', 'required_ci_failed');
      return d;
    }
    if (d.action === 'publish_preview') {
      s.status = 'waiting_merge';
      s.phase = 'preview';
      s.reasonCode = 'waiting_preview';
      await book.publishPreview(s, rt.config.limits, live.item!);
      return d;
    }
    if (d.action === 'record_merge' || d.action === 'complete') {
      s.mergedSha = d.target.mergedSha;
      await ctx.save(d.action === 'complete' ? 'completed' : 'merged', 'completion');
      continue;
    }
    if (d.action === 'close') {
      await ctx.begin(live, false);
      // Reserve and confirm the close, including both signed comment updates.
      requireRest(repo, 8);
      await ctx.write({ kind: 'close', sha: s.head! }, async () => {
        await repo.call('/issues/' + issue, 'PATCH', {
          state: 'closed',
          state_reason: 'completed',
        });
      });
      continue;
    }
    requireThat(
      ['develop', 'review', 'repair', 'ready', 'validate', 'refresh', 'handoff'].includes(d.action),
      'unknown',
      '판정할 수 없는 동작입니다.',
    );
    try {
      await work(ctx, live, hooks);
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      if (
        error instanceof Halt &&
        ['stale_state', 'checkpoint_conflict', 'duplicate_state', 'writer_busy'].includes(
          error.code,
        )
      )
        throw error;
      const last = book.last;
      const latest = await load(book);
      requireThat(last === book.last, 'stale_state', '기록이 변경됐습니다.');
      if (latest?.execution.reservation && !book.received(latest))
        return (await current(task, latest, false)).decision;
      if (!latest || latest.execution.status === 'completed') throw error;
      const halt = error instanceof Halt;
      const code = halt || error instanceof GithubUnavailable ? error.code : 'execution_error';
      s.reasonDetailCode = error instanceof ModelHold ? error.reasonDetailCode : undefined;
      s.status = halt && code === 'stopped' ? 'stopped' : halt ? 'needs_human' : 'failed';
      s.reasonCode = code;
      s.failureKind = failureKind(error, code, s.phase);
      if (s.lastRepair?.result === 'pending') s.lastRepair.result = 'interrupted';
      if (halt)
        reportHalt({
          stage: 'v3-' + stage,
          phase: s.phase,
          issue: s.issue,
          status: s.status,
          code,
          budget: error.budget,
          limit: error.limit,
          size: error.size,
          resultError: resultError(error.resultError),
          editDiagnostics: error.editDiagnostics,
        });
      else reportError(error, 'v3-' + stage, s.phase);
      await book.save(
        s,
        rt.config.limits,
        halt
          ? {
              budget: error.budget,
              size: error.size,
              limit: error.limit,
              progress: verifiedProgress.get(error),
              resultError: resultError(error.resultError),
              editDiagnostics: error.editDiagnostics,
            }
          : undefined,
      );
      return { ...d, action: 'human' as const, reason: s.reasonCode, recheck: 'operator' as const };
    }
    task = {
      ...rt,
      resume: false,
      reviewHead: undefined,
      ciAttempt: undefined,
      developmentAttempt: undefined,
      note: undefined,
    };
  }
  throw new Halt('step_limit', '실행 단계를 확인하세요.');
}
