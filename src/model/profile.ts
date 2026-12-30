import { hash, other, type Agent, type Policy, type State } from '../policy.ts';
import { undated } from './model-usage.mjs';

// One entry per model call the engine makes on its own. Lookups, partial submissions and
// format corrections inside a call stay with the model that started it.
export const stepLabels = {
  development: '최초 개발',
  validation_repair: '로컬 검사 보완',
  review: '독립 리뷰',
  second_review: '추가 독립 리뷰',
  revision: '리뷰 반영',
  ci_repair: 'CI 보완',
};
export type Step = keyof typeof stepLabels;
export const steps = Object.keys(stepLabels) as Step[];
export type Assignment = { agent: Agent; model?: string };
export type Actor = { agent: Agent; requested?: string; response?: string };
// Kept with the approval. Its absence means the legacy pair of providers.
export type AppliedProfile = { profile: 'balanced' | 'fast' | 'quality' | 'adaptive'; id: string };

export const codexEffort = 'medium';
const terra = 'gpt-6.1-terra';
const sol = 'gpt-6.2-sol';
const luna = 'gpt-6-luna';
const astra = 'gpt-6.3-astra';
type Routes = Record<Exclude<Step, 'second_review'>, string> & { second_review?: string };
const elevated: Routes = {
  development: terra,
  validation_repair: terra,
  review: astra,
  revision: terra,
  ci_repair: terra,
};
export const escalationModes = {
  repeated_review: 'handoff',
  revision_evidence_hold: 'handoff',
  repeated_validation: 'handoff',
  repeated_regression: 'rebuild',
  repeated_design: 'rebuild',
} as const;
export type Escalation = {
  reason: keyof typeof escalationModes;
  mode: 'handoff' | 'rebuild';
  base: string;
  head?: string;
  requests: number;
};
const profiles: Record<AppliedProfile['profile'], Routes> = {
  balanced: {
    development: terra,
    validation_repair: terra,
    review: sol,
    revision: luna,
    ci_repair: terra,
  },
  adaptive: {
    development: sol,
    validation_repair: sol,
    review: terra,
    revision: luna,
    ci_repair: sol,
  },
  fast: { development: sol, validation_repair: sol, review: terra, revision: luna, ci_repair: sol },
  quality: {
    development: terra,
    validation_repair: terra,
    review: sol,
    second_review: astra,
    revision: terra,
    ci_repair: terra,
  },
};
export const activeSteps = (models?: AppliedProfile) =>
  steps.filter((step) => step !== 'second_review' || models?.profile === 'quality');

// The Claude label keeps its own pair whatever the profile says.
export function profileFor(
  c: Pick<Policy, 'modelProfile'>,
  developer: Agent,
): AppliedProfile | undefined {
  const profile = c.modelProfile ?? 'adaptive';
  if (profile === 'legacy' || developer !== 'codex') return;
  // Exclude absent slots to preserve the original balanced checkpoint digest.
  const models = profiles[profile];
  const id = hash(
    JSON.stringify([
      codexEffort,
      ...(profile === 'adaptive' ? ['adaptive-v2', elevated, escalationModes, 1] : []),
      ...steps.filter((step) => models[step]).map((step) => [step, 'codex', models[step]]),
    ]),
  );
  return { profile, id };
}
// Without a model, the caller uses the Actions variable of that provider.
export function assignment(
  s: Pick<State, 'models' | 'developer' | 'escalation'>,
  step: Step,
): Assignment {
  if (s.models?.profile === 'adaptive' && s.escalation)
    return { agent: 'codex', model: elevated[step] };
  if (s.models) return { agent: 'codex', model: profiles[s.models.profile][step] };
  return { agent: step === 'review' ? other(s.developer) : s.developer };
}
export const reviewer = (s: Pick<State, 'models' | 'developer' | 'escalation' | 'actors'>): Agent =>
  s.actors?.review?.agent ?? assignment(s, 'review').agent;

export const modelId = (value?: string) =>
  value && /^[\w.:-]{1,128}$/.test(value) ? value : undefined;

// Every model asked for, or seen answering, while the candidate was written. Kept for the whole
// issue: the last actor of a step does not show who sent an earlier partial submission.
const unconfirmed = 'unconfirmed';
const authorId = (agent: Agent, model: string) => agent + ':' + undated(model).toLowerCase();
export const authorPattern = /^(?:codex|claude):[\w.:-]{1,128}$/;
export function recordAuthor(s: Pick<State, 'authors'>, agent: Agent, model = unconfirmed) {
  s.authors = [...new Set([...(s.authors ?? []), authorId(agent, model)])];
}
// Why the assigned reviewer, or any model that answered in its conversation, cannot approve.
export function dependence(
  s: Pick<State, 'models' | 'developer' | 'escalation' | 'authors'>,
  answers: (string | undefined)[] = [],
) {
  const { agent, model } = assignment(s, 'review');
  const second = s.models && profiles[s.models.profile].second_review;
  if (second && model && authorId(agent, second) === authorId(agent, model))
    return 'model_unconfirmed';
  const wrote = (name?: string) => !!name && !!s.authors?.includes(authorId(agent, name));
  if (wrote(model) || wrote(second) || answers.some(wrote)) return 'self_review';
  // Both providers differ in the legacy pair. Within one provider the name is the only evidence.
  if (s.models && (wrote(unconfirmed) || answers.some((name) => !name))) return 'model_unconfirmed';
}

// Planning is pure. Commit the transition only after the existing repair ledger accepts it.
export function planEscalation(s: State, reason: Escalation['reason']): Escalation | undefined {
  if (s.models?.profile !== 'adaptive' || s.escalation || !s.base || !s.counts.requests) return;
  return {
    reason,
    mode: escalationModes[reason],
    base: s.base,
    head: s.head,
    requests: s.counts.requests,
  };
}
