import { ciScopeId, matchesGrantBase } from '../repair-context.ts';
import type { observe } from './observe.ts';
import { identify } from '../github/operation.ts';
import { awaitingFirstDevelopment, type Checkpoint } from '../github/checkpoint.ts';
import { handoffAuthors, type HeadHandoff } from './head-handoff.ts';
import { dependence, profileFor } from '../model/profile.ts';
import { developmentLabel, has, matchesPull, type Json } from '../github/client.ts';
import { branch, scope } from '../dependencies.ts';
import {
  hash,
  isSha,
  positive,
  proof,
  requiredRepairRequests,
  reviewRequests,
  type Policy,
} from '../policy.ts';

type Observation = Awaited<ReturnType<typeof observe>>;
type Facts = Extract<Observation, { kind: 'observed' }>;
export type MergePaths =
  | { proof: string; kind: 'clear' | 'protected' }
  | { proof: string; kind: 'manual'; paths: string[]; count: number };
type Manual = { actor: string } & (
  | { kind: 'resume' }
  | { kind: 'develop'; source: string }
  | {
      kind: 'ci';
      head: string;
      source: string;
      contract?: import('../repair-context.ts').Contract | false;
      failureVerified: boolean;
    }
  | { kind: 'review'; head: string }
  | { kind: 'handoff'; transfer: HeadHandoff | false }
);

// Only pass independently verified facts from this observation. A signal is
// never a substitute for a writer check, a completion proof or a release.
export interface Input {
  observation: Observation;
  config: Policy;
  policy: string;
  checkpoint: Checkpoint | null | 'conflict';
  writers: readonly string[];
  trigger?: number;
  untouchedBranch?: boolean;
  lastEditedAt?: string | null;
  manual?: Manual;
  issues: readonly number[];
  pulls: readonly number[];
  reachable?: string;
  completion?: 'direct' | 'handover' | 'github';
  preview?: { head: string; identityHash: string; urlHash: string };
  protectedChecks: boolean;
  mergePaths?: MergePaths;
  owned: boolean;
  turn: boolean;
}
type Action =
  | 'human'
  | 'hold'
  | 'wait'
  | 'done'
  | 'reconcile'
  | 'record_merge'
  | 'close'
  | 'complete'
  | 'develop'
  | 'reapprove'
  | 'repair'
  | 'validate'
  | 'handoff'
  | 'review'
  | 'ready'
  | 'refresh'
  | 'publish_preview'
  | 'queue_merge'
  | 'merge'
  | 'release';
type Wake =
  | 'operator'
  | 'observation'
  | 'dependency'
  | 'approval'
  | 'result'
  | 'ci'
  | 'preview'
  | 'turn'
  | 'none';
const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
export function relationHash(r: Facts['relations'], parentGrant?: number) {
  return hash(JSON.stringify([r.parent, r.order, sorted(r.issues), sorted(r.pulls), parentGrant]));
}
function latest(events: Json[], name: string) {
  return events
    .filter((e) => e.label?.name === name && ['labeled', 'unlabeled'].includes(e.event))
    .sort((a, b) => b.id - a.id)[0];
}
function granted(events: Json[], name: string, writers: readonly string[]) {
  const e = latest(events, name);
  return e?.event === 'labeled' && positive(e.id) && writers.includes(e.actor?.login)
    ? e.id
    : undefined;
}

function ci(o: Facts, c: Policy) {
  const { run, pr, jobs } = o.candidate!;
  if (
    !run ||
    run.status !== 'completed' ||
    run.head_sha !== pr.head.sha ||
    run.event !== 'pull_request' ||
    run.path !== '.github/workflows/' + c.ci.workflow ||
    run.head_repository?.full_name !== c.repository ||
    !positive(run.id) ||
    !positive(run.run_attempt)
  )
    return 'waiting';
  if (run.conclusion !== 'success') return run.conclusion === 'failure' ? 'failure' : 'blocked';
  for (const name of c.ci.jobs) {
    const matching = jobs.filter(
      (j) => j.name === name && j.run_attempt === run.run_attempt && j.head_sha === pr.head.sha,
    );
    if (matching.length !== 1 || matching[0].conclusion !== 'success') return 'waiting';
  }
  return 'pass';
}

export function decide(x: Input) {
  const { observation: o, checkpoint: record, config: c, writers, manual } = x;
  const target: {
    repo: string;
    issue?: number;
    developer?: 'claude' | 'codex';
    approval?: number;
    plan?: string;
    base?: string;
    head?: string;
    pull?: number;
    run?: number;
    attempt?: number;
    reservation?: string;
    mergedSha?: string;
    preview?: string;
    parentOrder?: string;
    stop?: number;
  } = { repo: c.repository };
  let otherModels = false;
  function result(
    action: Action,
    reason: string,
    recheck: Wake,
    missing?: { legacyIssue?: number; issues: number[]; pulls: number[] },
  ) {
    // Branch ownership is short-lived. Only a conditional merge runs inside it.
    if (x.turn && !['merge', 'hold', 'wait', 'human', 'done', 'release'].includes(action)) {
      action = 'release';
      recheck = 'observation';
    }
    if (!x.owned && !['human', 'hold', 'wait', 'done', 'release'].includes(action)) {
      action = 'wait';
      reason = 'issue_busy';
      recheck = 'turn';
    }
    // The approved models cannot be replaced by an engine update. Steps without a call go on.
    if (
      otherModels &&
      ['develop', 'repair', 'validate', 'handoff', 'review', 'refresh'].includes(action)
    ) {
      action = 'human';
      reason = 'model_profile_changed';
      recheck = 'operator';
    }
    return { action, target, reason, recheck, ...(missing && { missing }) };
  }
  const human = (reason: string) => result('human', reason, 'operator');
  const hold = (reason: string) => result('hold', reason, 'approval');
  if (record === 'conflict' || (record !== null && record?.version !== 3))
    return human('checkpoint_conflict');
  if (o.kind !== 'observed')
    return o.kind === 'invalid' ? human(o.code) : result('wait', o.code, 'observation');
  const { issue, relations: r, parent, candidate } = o;
  const { execution: e, evidence: f, approval: a, usage = {} } = record ?? {};
  const n = issue.number,
    base = o.base.commit.sha,
    pr = candidate?.pr,
    head = pr?.head.sha;
  Object.assign(target, {
    issue: n,
    base,
    head,
    pull: pr?.number,
    run: candidate?.run?.id,
    attempt: candidate?.run?.run_attempt,
  });
  if (
    issue.repository_url !== 'https://api.github.com/repos/' + c.repository ||
    o.base.name !== c.base ||
    !isSha(base) ||
    !isSha(x.policy) ||
    (record && (record.request.repo !== c.repository || record.request.issue !== n))
  )
    return human('target');
  if (e?.reservation || e?.pending) {
    if (manual?.kind === 'handoff') return human('operation_uncertain');
    target.reservation = e.reservation?.id;
    target.head = e.pending?.sha ?? f?.head ?? head;
    if (e.reasonCode === 'operation_uncertain' && !e.pending) return human('operation_uncertain');
    return result('reconcile', 'uncertain', 'result');
  }
  if (has(issue, 'ai:stop') || (parent && has(parent, 'ai:stop'))) return hold('stopped');
  const label = developmentLabel(issue);
  const grant = label && granted(o.events, label, writers);
  if (!grant || (!record && x.trigger !== grant)) return hold('unapproved');
  const developer = 'codex';
  Object.assign(target, { developer, approval: grant });
  const renewed = a && a.event !== grant;
  const earlier = renewed
    ? o.events.find((v) => v.id === a.event && v.event === 'labeled' && v.label?.name === label)
    : undefined;
  if (a && a.developer !== developer) return hold('approval_changed');
  if (renewed) {
    const history = o.events
      .filter((v) => v.label?.name === label && ['labeled', 'unlabeled'].includes(v.event))
      .sort((v, w) => w.id - v.id);
    if (
      !record ||
      !awaitingFirstDevelopment(record) ||
      issue.state !== 'open' ||
      !o.base.protected ||
      candidate ||
      grant <= a.event ||
      !earlier ||
      new Set(history.map((v) => v.id)).size !== history.length ||
      history[1]?.event !== 'unlabeled' ||
      history[1].id <= a.event
    )
      return hold('approval_changed');
  }
  otherModels = !!a?.models && a.models.id !== profileFor(c).id;
  const terminal =
    e?.status === 'completed' && issue.state === 'closed' && issue.state_reason === 'completed';
  if (a && a.policy !== x.policy && !terminal) return human('policy_changed');
  if (!f?.base && x.lastEditedAt !== null) {
    const at = (earlier ?? latest(o.events, label!))?.created_at;
    if (
      !x.lastEditedAt ||
      !Number.isFinite(Date.parse(x.lastEditedAt)) ||
      !Number.isFinite(Date.parse(at))
    )
      return human('issue_history');
    if (Date.parse(x.lastEditedAt) >= Date.parse(at)) return human('scope_changed');
  }
  if (record && record.request.scope !== scope(issue)) return human('scope_changed');
  const stop = latest(
    o.events.filter((v) => v.event === 'labeled'),
    'ai:stop',
  );
  if (stop && stop.id > (renewed ? a.event : grant)) target.stop = stop.id;
  const ciGrant = e?.ciGrant;
  if (
    ciGrant &&
    !f?.mergedSha &&
    (!writers.includes(ciGrant.actor) ||
      ciGrant.stop !== target.stop ||
      !matchesGrantBase(ciGrant, f?.base, f?.head, usage) ||
      (!pr?.merged && f?.base !== base && ciGrant.head === f?.head) ||
      (f?.pullNumber !== undefined && ciGrant.pr !== pr?.number) ||
      usage.manual_ci !== 1)
  )
    return hold('approval_changed');
  const authorized = manual && writers.includes(manual.actor);
  // A stop may arrive and be removed between observations, with the original
  // wait still recorded. Confirmation never replaces approval or plan checks.
  const resume = authorized && manual.kind === 'resume';
  const abandonedMerge =
    e?.status === 'needs_human' &&
    e.phase === 'merge' &&
    e.reasonCode === 'operation_abandoned' &&
    !!e.abandoned?.length;
  // Nothing else stopped this work, so restoring the engine lets the same step continue.
  const restored = resume && e?.reasonCode === 'model_profile_changed';
  const confirmingStop = target.stop && target.stop !== a?.confirmedStop;
  if (
    confirmingStop &&
    !(
      authorized &&
      e &&
      ((manual.kind === 'handoff' && e.status === 'stopped') ||
        (resume &&
          ['stopped', 'waiting_dependency', 'waiting_ci', 'waiting_merge'].includes(e.status)) ||
        (['needs_human', 'failed', 'ci_failed'].includes(e.status) &&
          ['resume', 'ci', 'review', 'develop', 'handoff'].includes(manual.kind)))
    )
  )
    return hold('stop_confirmation');
  const sequential = parent && has(parent, 'ai:sequential');
  const parentGrant = sequential ? granted(o.parentEvents, 'ai:sequential', writers) : undefined;
  if (
    sequential &&
    (!parentGrant ||
      !c.sequential ||
      parent.state !== 'open' ||
      developmentLabel(parent) ||
      !r.order.includes(n) ||
      o.parentEvents.some(
        (v) => v.label?.name === 'ai:stop' && v.event === 'labeled' && v.id > parentGrant,
      ))
  )
    return hold('parent_policy');
  if (
    !sequential &&
    (r.order.length ||
      o.parentEvents.some((v) => v.label?.name === 'ai:sequential' && v.event === 'unlabeled'))
  )
    return hold('parent_policy');
  target.plan = relationHash(r, parentGrant);
  if (sequential) target.parentOrder = hash(JSON.stringify([parent.number, r.order]));
  if (
    record &&
    (record.request.plan !== target.plan || record.request.parentOrder !== target.parentOrder)
  )
    return human('sequence_changed');

  // A verified manual completion never grants a transition of the original issue.
  if (issue.state === 'closed' && issue.state_reason !== 'completed') return hold('not_completed');
  if (
    x.completion &&
    issue.state === 'closed' &&
    e?.status !== 'completed' &&
    c.dependencies?.githubCompletion
  )
    return result('done', 'manual_completion', 'none');
  if (renewed) {
    if (otherModels) return human('model_profile_changed');
    if (manual && !(authorized && manual.kind === 'resume')) return hold('manual_authority');
    if (x.untouchedBranch === undefined) return result('wait', 'approval_evidence', 'observation');
    if (!x.untouchedBranch) return hold('approval_changed');
    return result('reapprove', 'approval_renewed', 'approval');
  }
  if (pr?.number !== f?.pullNumber) return human('pr_changed');
  const linked =
    pr &&
    isSha(head) &&
    matchesPull(pr, c.repository, branch(n), c.base, head) &&
    pr.body?.includes('<!-- ai-dev-workflows ' + c.repository + ' issue ' + n + ' -->');
  const sameHead = head === f?.head;
  const checked = f?.base && isSha(f.base) && f.head && f.validated === proof(f.base, f.head);
  const reviewed = checked && f.reviewed === f.validated;
  if (manual?.kind === 'handoff') {
    const h = manual.transfer;
    if (!authorized) return hold('manual_authority');
    if (
      !h ||
      !linked ||
      pr.state !== 'open' ||
      pr.merged !== false ||
      issue.state !== 'open' ||
      h.pull !== pr.number ||
      h.head !== head ||
      pr.base.sha !== base ||
      !f ||
      !isSha(f.head) ||
      !isSha(f.base) ||
      f.mergedSha
    )
      return human('handoff_candidate');
    if (e?.headHandoffs?.some((entry) => entry.head === h.head))
      return result('wait', 'handoff_recorded', 'none');
    if (sameHead || !e || !['needs_human', 'failed', 'ci_failed', 'stopped'].includes(e.status))
      return human('handoff_candidate');
    if (!a?.models || !e.authors?.length) return human('model_unconfirmed');
    const independence = dependence({
      models: a.models,
      developer,
      escalation: e.escalation,
      authors: handoffAuthors(e.authors, h.authors),
    });
    if (independence) return human(independence);
    if (
      c.limits.requests - (usage.requests ?? 0) < reviewRequests(a?.models) ||
      (usage.development_runs ?? 0) >= c.limits.attempts
    )
      return human('budget_exhausted');
    if (ciGrant && !matchesGrantBase(ciGrant, base, h.head, usage)) return hold('approval_changed');
    return result('handoff', 'manual_handoff', 'result');
  }
  if (pr?.merged) {
    target.mergedSha = pr.merge_commit_sha;
    if (
      !linked ||
      !reviewed ||
      pr.state !== 'closed' ||
      !isSha(pr.merge_commit_sha) ||
      x.reachable !== pr.merge_commit_sha ||
      (f?.mergedSha && f.mergedSha !== pr.merge_commit_sha) ||
      ci(o, c) !== 'pass'
    )
      return hold('merge_evidence');
    if (!sameHead) {
      if (
        !f?.mergedSha &&
        (['waiting_merge', 'waiting_ci'].includes(e!.status) ||
          (e!.status === 'needs_human' && e!.reasonCode === 'merged_head_changed'))
      )
        return human('merged_head_changed');
      return hold('merge_evidence');
    }
    if (!['waiting_merge', 'waiting_ci', 'merged', 'completed'].includes(e!.status))
      return hold('merge_evidence');
    if (e!.status === 'completed')
      return issue.state === 'closed' && f?.mergedSha
        ? result('done', 'completed', 'none')
        : human('completion_conflict');
    if (!f?.mergedSha) return result('record_merge', 'merged', 'result');
    return issue.state === 'open'
      ? result('close', 'merged', 'result')
      : result('complete', 'closed', 'result');
  }
  if (
    issue.state !== 'open' ||
    f?.mergedSha ||
    e?.status === 'completed' ||
    e?.status === 'merged' ||
    (pr && (!linked || !sameHead || pr.state !== 'open'))
  )
    return human('state_conflict');
  const missing = {
    issues: sorted(r.issues).filter((i) => !x.issues.includes(i)),
    pulls: sorted(r.pulls).filter((i) => !x.pulls.includes(i)),
  };
  if (missing.issues.length || missing.pulls.length)
    return result('wait', 'waiting_dependency', 'dependency', missing);
  if (
    manual &&
    (!authorized || !record || !['resume', 'review', 'develop', 'ci'].includes(manual.kind))
  )
    return hold('manual_authority');
  const left = c.limits.requests - (usage.requests ?? 0);
  const runs = usage.development_runs ?? 0;
  const stopped = e && ['needs_human', 'failed', 'ci_failed', 'stopped'].includes(e.status);
  if (!candidate) {
    // A confirmed push can outlive the worker that was going to validate and open its PR.
    // Only the matching receipt from this approval can recover a published candidate.
    if (
      resume &&
      e?.status === 'developing' &&
      e.phase === 'publication' &&
      isSha(f?.base) &&
      isSha(f?.head) &&
      !f.pullNumber &&
      positive(usage.write_push) &&
      e.receipts?.includes(
        identify(record!, { kind: 'push', sha: f.head, sequence: usage.write_push }).id,
      )
    ) {
      target.head = f.head;
      if (
        left < reviewRequests(a?.models) ||
        (f.base !== base && (usage.base_refresh ?? 0) >= c.limits.refreshes)
      )
        return human('budget_exhausted');
      return result(f.base === base ? 'validate' : 'refresh', 'publication_resume', 'result');
    }
    if (
      !manual &&
      e?.retryAt &&
      e.status === 'developing' &&
      f?.base === base &&
      isSha(f.head) &&
      !f.pullNumber
    ) {
      target.head = f.head;
      return left >= reviewRequests(a?.models)
        ? result('validate', 'validation_missing', 'result')
        : human('budget_exhausted');
    }
    if (f?.head || (manual && manual.kind !== 'resume' && manual.kind !== 'develop'))
      return human('candidate_missing');
    const extra = manual?.kind === 'develop';
    if (extra) {
      if (
        !e ||
        !['needs_human', 'failed'].includes(e.status) ||
        manual.source !== e.runId + '/' + e.attempt ||
        runs !== c.limits.attempts ||
        usage.manual_development ||
        e.manualDevelopment
      )
        return human('development_attempt');
    } else if (
      e &&
      !['queued', 'waiting_dependency'].includes(e.status) &&
      !(e.retryAt && e.status === 'developing') &&
      !(stopped && manual?.kind === 'resume' && e.status !== 'ci_failed')
    )
      return human('resume_required');
    if (
      left < requiredRepairRequests(a ? a.models : profileFor(c)) ||
      (!extra && runs >= c.limits.attempts)
    )
      return human('budget_exhausted');
    return result('develop', extra ? 'manual_development' : 'approved', 'result');
  }
  if (!f?.base || !isSha(f.base) || !e || manual?.kind === 'develop')
    return human('candidate_conflict');
  if (
    !['waiting_ci', 'waiting_merge', 'reviewing', 'developing', 'recovering_base'].includes(
      e.status,
    ) &&
    !stopped
  )
    return human('state_conflict');
  if (
    resume &&
    pr!.draft === true &&
    (pr!.base.sha === base || pr!.base.sha === f.base) &&
    !reviewed &&
    !ciGrant &&
    e.status === 'needs_human' &&
    e.phase === 'revision' &&
    e.reasonCode === 'developer_blocked' &&
    e.reasonDetailCode === 'missing_context'
  ) {
    const moved = f.base !== base;
    if (
      left < reviewRequests(a?.models) * (moved ? 2 : 1) ||
      runs >= c.limits.attempts ||
      (moved && (usage.base_refresh ?? 0) >= c.limits.refreshes)
    )
      return human('budget_exhausted');
    return result('validate', 'revision_resume', 'result');
  }
  if (f.base !== base) {
    if (x.turn) return result('release', 'base_changed', 'observation');
    const exhausted =
      (usage.base_refresh ?? 0) >= c.limits.refreshes || left < reviewRequests(a?.models);
    if (exhausted && e.phase === 'base_refresh' && e.reasonCode === 'budget_exhausted')
      return human('budget_exhausted');
    const restart =
      resume &&
      reviewed &&
      pr!.draft === false &&
      pr!.base.sha === base &&
      (e.status === 'stopped' || (confirmingStop && !stopped) || abandonedMerge);
    const manualMerge = has(issue, 'ai:manual-merge');
    const refreshManual =
      resume &&
      manualMerge &&
      reviewed &&
      pr!.draft === false &&
      (pr!.base.sha === base || pr!.base.sha === f.base) &&
      ['waiting_ci', 'waiting_merge'].includes(e.status);
    if (
      ((stopped || manual) && !restart && !restored && !refreshManual) ||
      (manualMerge && !refreshManual) ||
      has(issue, 'preview')
    )
      return hold('base_changed');
    if (exhausted) return human('budget_exhausted');
    return result('refresh', 'base_changed', 'result');
  }
  if (pr!.base.sha !== base) return result('wait', 'base_inconsistent', 'observation');
  const checks = ci(o, c);
  if (manual?.kind === 'ci') {
    const v = manual.contract;
    if (
      v === false ||
      (v &&
        (v.issue !== n ||
          v.pr !== pr?.number ||
          v.head !== head ||
          v.base !== base ||
          v.source !== manual.source))
    )
      return human('ci_candidate');
    const afterHold =
      v &&
      e.status === 'needs_human' &&
      e.phase === 'ci_repair' &&
      e.reasonCode === 'developer_blocked' &&
      (e.reasonDetailCode === 'edit_scope' || e.reasonDetailCode === 'human_decision') &&
      usage.manual_ci === 1 &&
      !usage.manual_ci_scope &&
      !ciGrant &&
      e.ciScopeHold === ciScopeId(v, target.stop);
    if (
      (!afterHold && (e.status !== 'ci_failed' || usage.manual_ci)) ||
      !reviewed ||
      checks !== 'failure' ||
      manual.head !== head ||
      !manual.failureVerified ||
      manual.source !== candidate.run!.id + '/' + candidate.run!.run_attempt
    )
      return human('ci_candidate');
    return left >= requiredRepairRequests(a?.models)
      ? result('repair', afterHold ? 'manual_ci_scope' : 'manual_ci', 'result')
      : human('budget_exhausted');
  }
  // A retired response is never a verdict. Only its verified candidate may be reviewed again.
  const retryReview =
    ['review_blocked', 'model_profile_changed', 'boundary_unverified'].includes(
      e.reasonCode ?? '',
    ) ||
    (e.reasonCode === 'operation_abandoned' &&
      e.phase === 'review' &&
      record &&
      checked &&
      positive(usage.requests) &&
      e.abandoned?.at(-1) ===
        identify(record, {
          kind: 'review',
          sha: f.head!,
          sequence: usage.requests,
        }).id);
  if (manual?.kind === 'review') {
    if (
      manual.head !== head ||
      !checked ||
      reviewed ||
      usage.manual_review ||
      e.status !== 'needs_human' ||
      runs !== c.limits.attempts ||
      !(
        retryReview ||
        (e.reasonCode === 'budget_exhausted' &&
          !['development', 'ci_repair', 'revision', 'validation'].includes(e.phase))
      )
    )
      return human('review_candidate');
  } else if (
    stopped &&
    !(e.status === 'ci_failed' && checks === 'pass' && reviewed) &&
    !(
      manual?.kind === 'resume' &&
      (reviewed ||
        (e.status === 'needs_human' &&
          retryReview &&
          (checked || restored) &&
          runs < c.limits.attempts))
    )
  )
    return human('resume_required');
  if (x.turn && (!reviewed || pr!.draft !== false))
    return result('release', 'candidate_changed', 'observation');
  if (!checked) return result('validate', 'validation_missing', 'result');
  if (!reviewed)
    return left >= reviewRequests(a?.models)
      ? result('review', 'review_missing', 'result')
      : human('budget_exhausted');
  if (pr!.draft === true) return result('ready', 'reviewed', 'result');
  if (pr!.draft !== false) return human('pr_unknown');
  if (checks === 'waiting') return result('wait', 'ci_pending', 'ci');
  if (checks !== 'pass') return result('human', 'ci_failed', 'ci');
  const release = latest(o.events, 'preview'),
    old = f.preview;
  if (has(issue, 'preview') || release || old) {
    if (!c.preview) return human('preview_config');
    const p = x.preview;
    if (!p || p.head !== head || !isSha(p.identityHash) || !isSha(p.urlHash))
      return result('wait', 'building_preview', 'preview');
    target.preview = p.identityHash;
    if (
      !old?.published ||
      old.head !== head ||
      old.identityHash !== p.identityHash ||
      old.urlHash !== p.urlHash
    )
      return result('publish_preview', 'preview_ready', 'result');
    if (
      has(issue, 'preview') ||
      !o.events.some((v) => v.event === 'labeled' && v.label?.name === 'preview') ||
      release?.event !== 'unlabeled' ||
      !writers.includes(release.actor?.login) ||
      !(Date.parse(release.created_at) > Date.parse(old.published))
    )
      return result('wait', 'waiting_preview', 'preview');
  }
  if (c.manualMerge?.length) {
    const paths = x.mergePaths;
    if (paths?.proof !== proof(o.base.commit.sha, head!)) return hold('merge_paths_unknown');
    if (paths.kind === 'protected') return human('protected_path');
    if (paths.kind === 'manual') return hold('manual_merge_path');
  }
  // A maintainer can publish with their own PAT. Never let the engine merge its successor.
  if (c.repository.toLowerCase() === 'han41858/ai-dev-workflows') return hold('manual_merge');
  const manualLabel = latest(o.events, 'ai:manual-merge');
  if (
    has(issue, 'ai:manual-merge') ||
    (manualLabel &&
      (manualLabel.event !== 'unlabeled' || !writers.includes(manualLabel.actor?.login)))
  )
    return hold('manual_merge');
  if (!o.base.protected || !x.protectedChecks) return hold('branch_protection');
  return x.turn
    ? result('merge', 'merge_ready', 'result')
    : result('queue_merge', 'merge_ready', 'turn');
}
