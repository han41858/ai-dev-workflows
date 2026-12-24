import { isDeepStrictEqual } from 'node:util';
import { decide, type Input } from './decide.ts';

type Proposal = ReturnType<typeof decide>;
type Observed = Pick<Proposal, 'action' | 'reason' | 'target' | 'missing'> & { snapshot: Input };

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

  // #71/#75: the only permitted deviation is consuming *less* authority.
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
  const kind = same
    ? 'match'
    : budget
      ? 'review_budget'
      : ['human', 'hold', 'wait', 'release'].includes(v3.action)
        ? 'unexpected'
        : 'expansion';
  return {
    kind,
    blocked: !same && !budget,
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
