import { charge, decide, Halt, isSha, proof, requireThat, type State } from './policy.ts';
import { developmentLabel, has, type Json } from './github/client.ts';
import { Development, type Hooks } from './development.ts';
import { start, type Runtime, type Session } from './session.ts';

import { previewReady } from './preview.ts';
async function finish(ctx: Session, pr: Json) {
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
  if (!s.mergedSha)
    requireThat(
      s.pullNumber && (await repo.ci(ctx.config, s.head, s.pullNumber)) === 'pass',
      'merge_ci',
      '머지된 HEAD의 필수 검사를 확인하세요.',
    );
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
  if (pr.merged) return finish(ctx, pr);
  requireThat(pr.state === 'open' && !pr.draft, 'draft', '열린 검토 준비 PR만 처리합니다.');
  const issue = await ctx.guard();
  const auto = !has(issue, 'ai:manual-merge');
  const latest = await repo.head(c.base);
  requireThat(latest, 'missing_base', '대상 브랜치를 확인하세요.');
  const ci = await repo.ci(c, s.head, s.pullNumber);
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
  const merger = ctx.rt.merge;
  requireThat(decision === 'merge' && merger, 'merge_blocked', '승인·검증·머지 권한을 확인하세요.');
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
    (await repo.ci(c, s.head, s.pullNumber)) === 'pass' &&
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
  await finish(ctx, merged);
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
    if (pr.merged) return finish(ctx, pr);
    requireThat(pr.state === 'open', 'pr_closed', '미머지 상태로 닫힌 PR입니다.');
  }
  if (s.status === 'merged') throw new Halt('merge_changed', '머지 기록과 현재 상태가 다릅니다.');
  const issue = await ctx.repo.call('/issues/' + s.issue);
  if (has(issue, 'ai:stop') || !developmentLabel(issue) || issue.state !== 'open')
    return ctx.save('stopped', 'preflight', 'stopped');
  const plan = await ctx.plan(issue);
  s.plan = plan.plan;
  if (!plan.ready) return ctx.save('waiting_dependency', 'preflight', 'predecessor');
  await ctx.guard();
  if (stage === 'complete') return complete(ctx, hooks);
  if (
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
  requireThat(await ctx.pub.access(c.base, true), 'token', '게시 토큰을 확인하세요.');

  await ctx.pub.call('/pulls?state=open&per_page=1');
  // A confirmed comment write probes issue permissions before the first paid request.
  charge(s, 'development_runs', c.limits.attempts);
  await ctx.save('developing', 'preflight');
  const dev = new Development(ctx, hooks);
  try {
    await dev.source();
    if (!s.head) await dev.develop();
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
    const code = halt ? error.code : 'execution_error';
    const closePending = ctx.s.pending?.kind === 'close' && code === 'close_unconfirmed';
    const state = closePending
      ? 'merged'
      : code === 'stopped'
        ? 'stopped'
        : halt
          ? 'needs_human'
          : 'failed';
    ctx.s.status = state;
    ctx.s.reasonCode = code;
    // Only engine-owned messages, never raw provider, command or GitHub output.
    ctx.s.reason =
      halt && !code.startsWith('check_') && code !== 'anchor' ? error.message : undefined;
    await ctx.save();
    if (!halt) throw error;
  } finally {
    ctx.summary();
  }
  return ctx.s;
}
