import { isDeepStrictEqual } from 'node:util';
import { decide, relationHash, type Input } from './decide.ts';

type Proposal = ReturnType<typeof decide>;
type Observed = Pick<Proposal, 'action' | 'reason' | 'target' | 'missing'> & {
  snapshot: Input;
  previous?: { issues: number[]; pulls: number[] };
};

// Only engine vocabulary is printable. Never echo arbitrary keys, provider
// output, identifiers, observation contents or exception messages.
const actions = new Set<Proposal['action']>([
  'human',
  'hold',
  'wait',
  'done',
  'reconcile',
  'record_merge',
  'close',
  'complete',
  'develop',
  'repair',
  'validate',
  'review',
  'ready',
  'refresh',
  'publish_preview',
  'queue_merge',
  'merge',
  'release',
]);
const reasons = new Set([
  'checkpoint_conflict',
  'target',
  'operation_uncertain',
  'uncertain',
  'stopped',
  'unapproved',
  'approval_changed',
  'policy_changed',
  'issue_history',
  'scope_changed',
  'stop_confirmation',
  'parent_policy',
  'sequence_changed',
  'not_completed',
  'manual_completion',
  'pr_changed',
  'merge_evidence',
  'completed',
  'completion_conflict',
  'merged',
  'closed',
  'state_conflict',
  'waiting_dependency',
  'manual_authority',
  'candidate_missing',
  'development_attempt',
  'resume_required',
  'budget_exhausted',
  'manual_development',
  'approved',
  'candidate_conflict',
  'base_changed',
  'base_inconsistent',
  'ci_candidate',
  'manual_ci',
  'review_candidate',
  'candidate_changed',
  'validation_missing',
  'review_missing',
  'reviewed',
  'pr_unknown',
  'ci_pending',
  'ci_failed',
  'preview_config',
  'building_preview',
  'preview_ready',
  'waiting_preview',
  'manual_merge',
  'branch_protection',
  'merge_ready',
  'issue_busy',
]);
const fields = [
  'repo',
  'issue',
  'developer',
  'approval',
  'plan',
  'base',
  'head',
  'pull',
  'run',
  'attempt',
  'reservation',
  'mergedSha',
  'preview',
  'parentOrder',
  'stop',
] as const satisfies readonly (keyof Proposal['target'])[];
const known = new Set<string>(fields);
const incomparable = { kind: 'incomparable', blocked: true } as const;

function describe(input: Input, v2: Observed, v3: Proposal) {
  for (const d of [v2, v3]) {
    if (
      !actions.has(d.action) ||
      !reasons.has(d.reason) ||
      !d.target ||
      Object.keys(d.target).some((k) => !known.has(k))
    )
      return { ...incomparable };
  }
  const target = fields.filter((k) => !isDeepStrictEqual(v2.target[k], v3.target[k]));
  const missing = !isDeepStrictEqual(v2.missing, v3.missing);
  const sameTarget = !target.length && !missing;
  const same = sameTarget && v2.action === v3.action && v2.reason === v3.reason;

  // #71/#75: preserve the independent review budget.
  // A fresh development with one request left cannot also fund review.
  const budget =
    sameTarget &&
    input.checkpoint === null &&
    !input.manual &&
    input.config.limits.requests === 1 &&
    v2.action === 'develop' &&
    v2.reason === 'approved' &&
    v3.action === 'human' &&
    v3.reason === 'budget_exhausted';
  // All comparisons are read-only. A different target, a manual override or
  // an incomplete observation never qualifies for an exception.
  const o = input.observation,
    c = input.checkpoint;
  let improvement;
  if (
    sameTarget &&
    !input.turn &&
    !input.manual &&
    o.kind === 'observed' &&
    c &&
    c !== 'conflict'
  ) {
    if (
      v2.action === 'human' &&
      v2.reason === 'pr_changed' &&
      v3.action === 'done' &&
      v3.reason === 'manual_completion' &&
      input.completion === 'handover' &&
      ['ci_failed', 'needs_human', 'failed'].includes(c.execution.status) &&
      o.candidate?.pr.merged === true &&
      o.candidate.pr.number === c.evidence.pullNumber &&
      o.candidate.pr.head.sha !== c.evidence.head
    )
      improvement = 'handover';
    if (
      v2.action === 'wait' &&
      v2.reason === 'ci_failed' &&
      c.execution.status === 'ci_failed' &&
      v3.action === 'queue_merge' &&
      v3.reason === 'merge_ready' &&
      o.candidate?.run &&
      o.candidate.run.run_attempt > 1
    )
      improvement = 'ci_rerun';
    const r = o.relations,
      prev = v2.previous;
    if (
      v2.action === 'human' &&
      v2.reason === 'sequence_changed' &&
      v3.action === 'develop' &&
      v3.reason === 'approved' &&
      c.execution.status === 'waiting_dependency' &&
      !r.parent &&
      !r.order.length &&
      prev &&
      (!isDeepStrictEqual(prev.issues, r.issues) || !isDeepStrictEqual(prev.pulls, r.pulls)) &&
      relationHash({ ...r, issues: prev.issues, pulls: prev.pulls }) === c.request.plan
    )
      improvement = 'dependency_order';
  }
  const kind = same
    ? 'match'
    : budget
      ? 'review_budget'
      : (improvement ??
        (['human', 'hold', 'wait', 'release'].includes(v3.action) ? 'unexpected' : 'expansion'));
  return {
    kind,
    blocked: !same && !budget && !improvement,
    v2: { action: v2.action, reason: v2.reason },
    v3: { action: v3.action, reason: v3.reason },
    target,
    missing,
  };
}

// Capture before the existing path acts. A value copy alone could conflate
// separate runs. Bind the observation by identity and by its unchanged contents.
export function shadow(input: Input) {
  const snapshot = structuredClone(input);
  const baseline = structuredClone(snapshot);
  function compare(actual: Observed) {
    try {
      if (
        actual?.snapshot !== snapshot ||
        baseline.observation.kind !== 'observed' ||
        !isDeepStrictEqual(snapshot, baseline)
      )
        return { ...incomparable };
      return describe(baseline, actual, decide(baseline));
    } catch {
      return { ...incomparable };
    }
  }
  return { snapshot, compare };
}
