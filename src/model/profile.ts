import { hash, other, type Agent, type Policy, type State } from '../policy.ts';
import { undated } from './model-usage.mjs';

// One entry per model call the engine makes on its own. Lookups, partial submissions and
// format corrections inside a call stay with the model that started it.
export const stepLabels = {
  development: '최초 개발',
  validation_repair: '로컬 검사 보완',
  review: '독립 리뷰',
  revision: '리뷰 반영',
  ci_repair: 'CI 보완',
};
export type Step = keyof typeof stepLabels;
export const steps = Object.keys(stepLabels) as Step[];
export type Assignment = { agent: Agent; model?: string };
export type Actor = { agent: Agent; requested?: string; response?: string };
// Kept with the approval. Its absence means the legacy pair of providers.
export type AppliedProfile = { profile: 'balanced'; id: string };

export const codexEffort = 'medium';
const terra = 'gpt-6.1-terra';
const balanced: Record<Step, Required<Assignment>> = {
  development: { agent: 'codex', model: terra },
  validation_repair: { agent: 'codex', model: terra },
  review: { agent: 'codex', model: 'gpt-6.2-sol' },
  revision: { agent: 'codex', model: 'gpt-6-luna' },
  ci_repair: { agent: 'codex', model: terra },
};
const balancedId = hash(
  JSON.stringify([
    codexEffort,
    ...steps.map((step) => [step, balanced[step].agent, balanced[step].model]),
  ]),
);

// The Claude label keeps its own pair whatever the profile says.
export function profileFor(
  c: Pick<Policy, 'modelProfile'>,
  developer: Agent,
): AppliedProfile | undefined {
  return c.modelProfile === 'balanced' && developer === 'codex'
    ? { profile: 'balanced', id: balancedId }
    : undefined;
}
// Without a model, the caller uses the Actions variable of that provider.
export function assignment(s: Pick<State, 'models' | 'developer'>, step: Step): Assignment {
  if (s.models) return balanced[step];
  return { agent: step === 'review' ? other(s.developer) : s.developer };
}
export const reviewer = (s: Pick<State, 'models' | 'developer' | 'actors'>): Agent =>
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
  s: Pick<State, 'models' | 'developer' | 'authors'>,
  answers: (string | undefined)[] = [],
) {
  const { agent, model } = assignment(s, 'review');
  const wrote = (name?: string) => !!name && !!s.authors?.includes(authorId(agent, name));
  if (wrote(model) || answers.some(wrote)) return 'self_review';
  // Both providers differ in the legacy pair. Within one provider the name is the only evidence.
  if (s.models && (wrote(unconfirmed) || answers.some((name) => !name))) return 'model_unconfirmed';
}
