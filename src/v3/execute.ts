import { CheckpointJournal, type Checkpoint } from '../github/checkpoint.ts';
import { scope } from '../dependencies.ts';
import { Session } from '../session.ts';
import { Development, verifiedProgress, type Hooks } from '../development.ts';
import { charge, Halt, proof, requireThat, positive, type State, type Intent } from '../policy.ts';
import { observationReader, current, dispatchKey, type Execution } from './live.ts';
import { publishReview } from '../review-report.ts';
import { profileFor } from '../model/profile.ts';
import { ModelHold } from '../model/hold.ts';
import { resultError } from '../model/result-error.ts';
import { failureKind, GithubUnavailable, reportError, reportHalt } from '../diagnostic.ts';
import type { Json } from '../github/client.ts';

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
    models: c ? c.approval.models : profileFor(rt.config, target.developer!),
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
  book: CheckpointJournal;
  constructor(rt: Execution, book: CheckpointJournal, s: State) {
    super(rt, book, s);
    this.book = book;
    let id: string;
    this.beforeModel = async (kind, count) => {
      const sequence = (s.counts.requests ?? 0) + count;
      id = await book.beginModel(rt, kind, s.head ?? s.base!, sequence, count);
      s.counts.requests = sequence;
    };
    this.afterModel = async (known) => book.endModel(rt, id, known, s);
  }
  protected override guardReader() {
    return observationReader(this.repo);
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
  override async write(intent: Intent, send: () => Promise<void>, before?: () => Promise<unknown>) {
    await before?.();
    const { s, rt, book } = this;
    const key = 'write_' + intent.kind;
    const sequence = (s.counts[key] ?? 0) + 1;
    const result = await book.perform(rt, { ...intent, sequence }, send);
    requireThat(result.status === 'confirmed', 'duplicate', '이미 처리한 요청입니다.');
    s.counts[key] = sequence;
    if (intent.kind === 'push') {
      s.base = intent.base;
      s.head = intent.sha;
      s.validated = proof(intent.base, intent.sha);
      delete s.reviewed;
      delete s.preview;
      await this.save();
    } else if (intent.kind === 'pr') s.pullNumber = (await load(book))!.evidence.pullNumber;
  }
}

async function failedCiDetails(ctx: IssueSession) {
  const failed = await ctx.failedCI();
  const jobs = await ctx.repo.list(
    '/actions/runs/' + failed.runId + '/attempts/' + failed.attempt + '/jobs',
    'jobs',
  );
  const failedJobs = jobs
    .filter(
      (job) =>
        job.head_sha === failed.head &&
        job.run_attempt === failed.attempt &&
        job.conclusion === 'failure' &&
        typeof job.name === 'string',
    )
    .slice(0, 8)
    .map((job) => ({
      name: job.name.slice(0, 120),
      steps: (Array.isArray(job.steps) ? job.steps : [])
        .filter((step: Json) => step.conclusion === 'failure' && typeof step.name === 'string')
        .slice(0, 8)
        .map((step: Json) => step.name.slice(0, 120)),
    }));
  requireThat(
    failedJobs.length || ctx.rt.note,
    'ci_candidate',
    '실패한 작업을 확인할 수 없으면 개발 메모에 실패 요약을 입력하세요.',
  );
  return { ...failed, failedJobs };
}

async function work(ctx: IssueSession, live: Live, hooks: Hooks) {
  const { action, target } = live.decision;
  const { s, config: c, rt } = ctx;
  const failure = action === 'repair' ? await failedCiDetails(ctx) : undefined;
  if (action === 'develop' && rt.developmentAttempt) {
    charge(s, 'manual_development', 1);
    s.manualDevelopment = { source: rt.developmentAttempt, runId: rt.runId };
  } else if (action === 'repair') charge(s, 'manual_ci', 1);
  else if (action === 'review' && rt.reviewHead) charge(s, 'manual_review', 1);
  else if (action === 'develop' || action === 'review')
    charge(s, 'development_runs', c.limits.attempts);
  await ctx.save('developing', 'preflight');
  await ctx.guard();
  requireThat(
    (await ctx.pub.access(c.base, true)) === target.base,
    'base_moved',
    '기준이 변경됐습니다.',
  );
  const dev = new Development(ctx, hooks);
  try {
    await dev.source();
    if (action === 'refresh') return await dev.refresh(target.base!);
    requireThat(s.base === target.base, 'base_moved', '기준이 변경됐습니다.');
    if (action === 'validate') await dev.revalidate();
    if (failure) {
      s.lastRepair = { phase: 'ci_repair', reason: 'required_ci_failed', result: 'pending' };
      await dev.develop('ci_repair', { failedCI: failure });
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
  await ctx.guard();
  await ctx.save('waiting_merge', 'merge');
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
      // Recheck the exact approved target after reservation, before transport.
      const { decision: d } = await current(rt, approved, true);
      return (
        d.action === 'merge' &&
        d.target.head === head &&
        d.target.base === base &&
        d.target.pull === pull &&
        d.target.preview === live.decision.target.preview &&
        (await ctx.pub.access(ctx.config.base, true)) === base
      );
    },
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
  const book = new CheckpointJournal(repo, issue, key);
  book.trace = rt.trace;
  let task = rt;
  for (let step = 0; step < 8; step++) {
    const c = await load(book);
    if (rt.abandon) {
      requireThat(
        stage === 'issue' && rt.resume && rt.actor && rt.attempt === 1,
        'operator',
        '예약 확인 권한이 필요합니다.',
      );
      await book.abandon(rt, rt.abandon, rt.actor);
      return (await current({ ...rt, resume: false }, await load(book), false)).decision;
    }
    const live = await current(task, c, stage === 'merge');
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
    const s = ctx.s;
    if (d.action === 'hold' || d.action === 'wait' || d.action === 'human') {
      if (c && d.reason === 'manual_merge' && (confirmed || s.reasonCode !== 'manual_merge'))
        await ctx.save('waiting_merge', 'merge', 'manual_merge');
      if (c && d.reason === 'ci_pending' && (confirmed || s.status !== 'waiting_ci'))
        await ctx.save('waiting_ci', 'ci', 'ci_running');
      if (c && d.reason === 'model_profile_changed' && (confirmed || s.reasonCode !== d.reason))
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
      await ctx.guard(false);
      await ctx.write({ kind: 'close', sha: s.head! }, async () => {
        await repo.call('/issues/' + issue, 'PATCH', {
          state: 'closed',
          state_reason: 'completed',
        });
      });
      continue;
    }
    requireThat(
      ['develop', 'review', 'repair', 'ready', 'validate', 'refresh'].includes(d.action),
      'unknown',
      '판정할 수 없는 동작입니다.',
    );
    try {
      await work(ctx, live, hooks);
    } catch (error) {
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
