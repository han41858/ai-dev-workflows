// Frozen pre-cutover harness for regression comparisons only. Never imported by the action.
import { ModelHold } from '../src/model/hold.ts';
import { failureKind, GithubUnavailable, reportError, reportHalt } from '../src/diagnostic.ts';
import {
  canRetryReview,
  repairRequests,
  requestsLeft,
  charge,
  decide,
  Halt,
  isSha,
  proof,
  requireThat,
  type State,
} from '../src/policy.ts';
import { developmentLabel, has, type Json } from '../src/github/client.ts';
import { Development, type Hooks } from '../src/development.ts';
import { planFor, scope, type Runtime, Session } from '../src/session.ts';

import { publishReview } from '../src/review-report.ts';
import { previewReady } from '../src/preview.ts';
import { positive, hash, canExtendDevelopment } from '../src/policy.ts';
import { Journal } from '../src/github/journal.ts';
import { approval } from '../src/github/client.ts';
import { targetPreview } from '../src/outcome.ts';
import { appendFileSync } from 'node:fs';
async function start(rt: Runtime, mode: 'develop' | 'complete') {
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function finish(ctx: Session, pr: Json, pause: Hooks['pause'] = wait) {
  const { s, repo } = ctx;
  requireThat(
    pr.merged === true &&
      isSha(pr.merge_commit_sha) &&
      s.head &&
      s.base &&
      s.reviewed === proof(s.base, s.head) &&
      s.reviewed === s.validated,
    'merge_evidence',
    '현재 PR의 머지와 검증 근거를 확인하세요.',
  );
  const path = '/issues/' + s.issue;
  let issue = await repo.call(path);
  if (!s.mergedSha) {
    requireThat(s.pullNumber, 'merge_ci', '머지된 HEAD의 필수 검사를 확인하세요.');
    let ci = await ctx.checkCi(s.head, s.pullNumber);
    // Right after a merge GitHub can drop a run's PR links before the merged-HEAD
    // evidence is readable. Only that undetermined result is worth a short, bounded wait.
    for (let retry = 0; retry < 3 && ci === 'unknown'; retry++) {
      await pause(5000);
      ci = await ctx.checkCi(s.head, s.pullNumber);
    }
    requireThat(ci === 'pass', 'merge_ci', '머지된 HEAD의 필수 검사를 확인하세요.');
  }
  s.mergedSha = pr.merge_commit_sha;
  await ctx.save('merged', 'completion');
  if (issue.state === 'open') {
    await ctx.guard(false);
    await ctx.reserve({ kind: 'close', sha: s.head });
    try {
      await repo.call(path, 'PATCH', { state: 'closed', state_reason: 'completed' });
    } catch {}
    issue = await repo.call(path);
  }
  requireThat(
    issue.state === 'closed' && issue.state_reason === 'completed',
    'close_unconfirmed',
    '이슈 완료 상태를 확인하세요.',
  );
  delete s.pending;
  await ctx.save('completed', 'completion');
}
async function holdPreview(ctx: Session) {
  const { s, config } = ctx;
  if (s.preview?.url) return ctx.save('waiting_merge', 'preview', 'waiting_preview');
  const checks = (s.counts.preview_checks ?? 0) + 1;
  s.counts.preview_checks = checks;
  if (checks >= config.limits.attempts) return ctx.save('needs_human', 'preview', 'preview_limit');
  return ctx.save('waiting_merge', 'preview', 'building_preview');
}
async function complete(ctx: Session, hooks: Hooks) {
  const { s, repo, config: c } = ctx;
  requireThat(s.head && s.base && s.pullNumber, 'missing_pr', '연결 PR을 확인하세요.');
  const pr = await ctx.pull();
  if (pr.merged) return finish(ctx, pr, hooks.pause);
  requireThat(pr.state === 'open' && !pr.draft, 'draft', '열린 검토 준비 PR만 처리합니다.');
  const issue = await ctx.guard();
  const auto = !has(issue, 'ai:manual-merge');
  const latest = await repo.head(c.base);
  requireThat(latest, 'missing_base', '대상 브랜치를 확인하세요.');
  const ci = await ctx.checkCi(s.head, s.pullNumber);
  const decision = decide(s, {
    currentHead: pr.head.sha,
    latestBase: latest,
    ci,
    manual: !auto,
    autoApproved: auto,
    stopped: false,
  });
  if (
    (decision === 'manual' ||
      decision === 'merge' ||
      (decision === 'refresh' && s.phase === 'preview' && has(issue, 'preview'))) &&
    !(await previewReady(ctx, issue))
  )
    return holdPreview(ctx);
  if (decision === 'manual') return ctx.save('waiting_merge', 'merge', 'manual_merge');
  if (decision === 'waiting_ci')
    return ctx.save('waiting_ci', 'ci', ci === 'unknown' ? 'ci_unknown' : 'ci_running');
  if (decision === 'ci_failed') return ctx.save('ci_failed', 'ci', 'required_ci_failed');
  if (decision === 'refresh') {
    const dev = new Development(ctx, hooks);
    try {
      await dev.source();
      await dev.refresh(latest);
      // Release the target lock. A new CI run must report on the refreshed HEAD.
      return await ctx.save('waiting_ci', 'ci', 'base_refreshed');
    } finally {
      dev.dispose();
    }
  }
  const merger = ctx.pub;
  requireThat(decision === 'merge', 'merge_blocked', '승인·검증·머지 권한을 확인하세요.');
  // GitHub's merge endpoint accepts only a HEAD precondition. Require the target to enforce up-to-date checks.
  const rules = await repo.list('/rules/branches/' + encodeURIComponent(c.base));
  const strict = rules.some(
    (rule) =>
      rule.type === 'required_status_checks' &&
      rule.parameters?.strict_required_status_checks_policy === true &&
      c.ci.jobs.every((name) =>
        rule.parameters.required_status_checks?.some((check: Json) => check.context === name),
      ),
  );
  requireThat(
    strict,
    'strict_checks',
    '최신 기준과 필수 상태 검사를 강제하는 Ruleset이 필요합니다.',
  );
  await ctx.save('waiting_merge', 'merge');
  await ctx.reserve({ kind: 'merge', sha: s.head });
  const current = await ctx.pull();

  const approved =
    current.state === 'open' &&
    !current.draft &&
    current.base.sha === s.base &&
    (await ctx.checkCi(s.head, s.pullNumber)) === 'pass' &&
    (await merger.access(c.base, true)) === s.base;
  const live = await ctx.guard();
  if (approved) {
    const preview = await previewReady(ctx, live);
    if (!preview || has(live, 'ai:manual-merge')) {
      delete s.pending;
      return preview ? ctx.save('waiting_merge', 'merge', 'manual_merge') : holdPreview(ctx);
    }
  }
  if (!approved) {
    delete s.pending;
    throw new Halt('approval_changed', '머지 직전 승인 또는 기준이 변경됐습니다.');
  }
  try {
    await merger.call('/pulls/' + s.pullNumber + '/merge', 'PUT', {
      sha: s.head,
      merge_method: 'squash',
      commit_title: s.title,
    });
  } catch {}
  const merged = await ctx.pull();
  requireThat(merged.merged, 'uncertain_merge', '머지 요청 결과를 대조하세요.');
  delete s.pending;
  await finish(ctx, merged, hooks.pause);
}
async function advance(ctx: Session, stage: 'develop' | 'complete', hooks: Hooks) {
  const { s, config: c, rt } = ctx;
  requireThat(
    s.policy === rt.policySHA && s.repo === c.repository,
    'policy_changed',
    '이전 실행과 정책이 다릅니다.',
  );
  await ctx.reconcile(rt.resume);
  if (s.pullNumber) {
    const pr = await ctx.pull();
    if (pr.merged) return finish(ctx, pr, hooks.pause);
    requireThat(pr.state === 'open', 'pr_closed', '미머지 상태로 닫힌 PR입니다.');
  }
  if (s.status === 'merged') throw new Halt('merge_changed', '머지 기록과 현재 상태가 다릅니다.');
  const issue = await ctx.repo.call('/issues/' + s.issue);
  if (has(issue, 'ai:stop') || !developmentLabel(issue) || issue.state !== 'open')
    return ctx.save('stopped', 'preflight', 'stopped');
  if (rt.sequence) {
    const candidate = { ...s };
    const result = await planFor(ctx.repo, c, rt.key, candidate, issue, rt.sequence);
    requireThat(result.ready, 'sequence_changed', '모든 선행 작업의 완료 근거를 확인하세요.');
    s.parentOrder = candidate.parentOrder;
    s.confirmedOrder = candidate.confirmedOrder;
    s.plan = result.plan;
  }
  const plan = await ctx.plan(issue);
  s.plan = plan.plan;
  if (!plan.ready) return ctx.save('waiting_dependency', 'preflight', 'predecessor', plan.reason);
  await ctx.guard();
  if (stage === 'complete') return complete(ctx, hooks);
  if (
    !rt.ciAttempt &&
    !rt.reviewHead &&
    s.head &&
    s.pullNumber &&
    s.reviewed === proof(s.base!, s.head) &&
    s.validated === s.reviewed &&
    !(await ctx.pull()).draft
  ) {
    if (rt.resume || !['waiting_ci', 'waiting_merge'].includes(s.status))
      await ctx.save('waiting_merge', 'ci', rt.resume ? 'manual_resume' : 'queued');
    return;
  }
  requireThat(await ctx.pub.access(c.base, true), 'token', 'AI_GITHUB_TOKEN을 확인하세요.');

  await ctx.pub.call('/pulls?state=open&per_page=1');
  // A confirmed comment write probes issue permissions before the first paid request.
  let failure;
  if (rt.ciAttempt) {
    requireThat(s.status === 'ci_failed', 'ci_candidate', 'CI 실패 상태를 확인하세요.');
    requireThat(
      requestsLeft(s, c.limits) >= repairRequests,
      'ci_candidate',
      '남은 모델 요청 ' +
        requestsLeft(s, c.limits) +
        '회로는 CI 보완과 이후 필수 독립 리뷰에 필요한 최소 ' +
        repairRequests +
        '회를 채울 수 없습니다.',
    );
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
      failedJobs.length || rt.note,
      'ci_candidate',
      '실패한 작업을 확인할 수 없으면 개발 메모에 실패 요약을 입력하세요.',
    );
    failure = { ...failed, failedJobs };
    charge(s, 'manual_ci', 1);
  } else if (rt.reviewHead) {
    requireThat(
      s.head === rt.reviewHead && canRetryReview(s, c.limits),
      'review_candidate',
      '한도를 소진한 미승인 후보의 전체 HEAD를 확인하세요.',
    );
    charge(s, 'manual_review', 1);
  } else if (rt.developmentAttempt) {
    charge(s, 'manual_development', 1);
    s.manualDevelopment = { source: rt.developmentAttempt, runId: rt.runId };
  } else charge(s, 'development_runs', c.limits.attempts);
  ctx.manualStarted = true;
  await ctx.save('developing', 'preflight');
  const dev = new Development(ctx, hooks);
  try {
    await dev.source();
    if (failure) {
      s.lastRepair = { phase: 'ci_repair', reason: 'required_ci_failed', result: 'pending' };
      await dev.develop('ci_repair', { failedCI: failure });
    } else if (!s.head) await dev.develop('development');
    await dev.draft();
    await dev.review();
  } finally {
    dev.dispose();
  }
}
export async function run(
  rt: Runtime,
  stage: 'develop' | 'complete',
  hooks: Hooks = {},
): Promise<State | undefined> {
  const ctx = await start(rt, stage);
  if (!ctx) return;
  try {
    await advance(ctx, stage, hooks);
  } catch (error) {
    const halt = error instanceof Halt;
    const code = halt || error instanceof GithubUnavailable ? error.code : 'execution_error';
    if (!halt) reportError(error, stage, ctx.s.phase);
    // Reject a bad dispatch without replacing the recoverable checkpoint.
    if (
      halt &&
      ['ci_attempt', 'ci_candidate', 'review_candidate', 'sequence_changed'].includes(code) &&
      (rt.ciAttempt || rt.reviewHead || rt.sequence) &&
      !ctx.manualStarted
    )
      throw error;
    const closePending = ctx.s.pending?.kind === 'close' && code === 'close_unconfirmed';
    const state = closePending
      ? 'merged'
      : code === 'stopped'
        ? 'stopped'
        : halt
          ? 'needs_human'
          : 'failed';
    if (halt)
      reportHalt({
        stage,
        phase: ctx.s.phase,
        issue: ctx.s.issue,
        status: state,
        code,
        budget: error.budget,
        limit: error.limit,
        size: error.size,
      });
    ctx.s.status = state;
    ctx.s.reasonCode = code || 'unknown';
    ctx.s.failureKind = failureKind(error, code, ctx.s.phase);
    if (ctx.s.lastRepair?.result === 'pending') ctx.s.lastRepair.result = 'interrupted';
    if (error instanceof ModelHold) ctx.s.reasonDetailCode = error.reasonDetailCode;
    else delete ctx.s.reasonDetailCode;
    ctx.s.reason =
      halt && !code.startsWith('check_') && code !== 'anchor' ? error.message : undefined;
    await ctx.save();
    if (!halt) throw error;
  } finally {
    ctx.summary();
    await publishReview(ctx);
  }
  return ctx.s;
}

// Separate experimental entry point. Standard callers keep using run().
