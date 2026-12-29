import { allowed, budgetLabel, positive, requireThat, type Policy, type State } from '../policy.ts';
import { publicModelText } from '../review-report.ts';
import type { ResultError, EditDiagnostics } from '../model/result-error.ts';

export type LimitInput = {
  budget?: string;
  size?: number;
  limit?: number;
  resultError?: ResultError;
  editDiagnostics?: EditDiagnostics;
  progress?: {
    submissions: number;
    edits: number;
    paths: string[];
    policy: Policy;
    tracked: ReadonlySet<string>;
  };
};
export function limitFacts(s: State, limits?: Policy['limits'], input: LimitInput = {}) {
  if (!['budget_exhausted', 'input_limit', 'output_limit'].includes(s.reasonCode ?? '')) return;
  const count = s.reasonCode === 'budget_exhausted';
  const budget = count
    ? (input.budget ??
      (limits && (s.counts.requests ?? 0) >= limits.requests ? 'requests' : undefined))
    : undefined;
  const size = input.size ?? (budget ? s.counts[budget] : undefined);
  const limit = input.limit ?? (budget === 'requests' ? limits?.requests : undefined);
  const p = input.progress;
  const natural = (v: number) => Number.isSafeInteger(v) && v >= 0;
  requireThat(
    (!budget || (/^[a-z][a-z0-9_-]*$/.test(budget) && publicModelText(budget) === budget)) &&
      (limit === undefined || positive(limit)) &&
      (size === undefined || natural(size)) &&
      (!p || (p.policy.repository === s.repo && natural(p.submissions) && natural(p.edits))),
    'checkpoint_invalid',
    '한도와 중간 제출 근거를 확인하세요.',
  );
  const paths = p?.paths
    .filter(
      (path) =>
        path.length <= 120 &&
        publicModelText(path) === path &&
        p.tracked.has(path) &&
        allowed(path, p.policy),
    )
    .slice(0, 5);
  return {
    budget,
    size,
    limit,
    progress: p && { submissions: p.submissions, edits: p.edits, paths },
  };
}

export function limitMessage(
  code: string | undefined,
  phase: string,
  facts: ReturnType<typeof limitFacts>,
) {
  if (!facts) return;
  const { budget, size, limit, progress } = facts;
  let text;
  if (code === 'input_limit') {
    text = '입력 한도 초과';
    if (limit && size && size > limit)
      text += ' · ' + size + '/' + limit + '바이트 · ' + (size - limit) + '바이트 초과';
  } else if (code === 'output_limit')
    text =
      '출력 한도 중단 · ' +
      (phase === 'review'
        ? '잘린 리뷰는 판정에서 제외했습니다.'
        : '잘린 응답은 적용하지 않았습니다.');
  else
    text =
      (budget ? budgetLabel(budget) : '횟수 한도') +
      (size !== undefined && limit ? ' ' + size + '/' + limit + '회' : '') +
      ' · 추가 요청 중단';
  text += ' · 단계 ' + phase;
  if (progress)
    text +=
      ' · 중간 제출 ' +
      progress.submissions +
      '회, 편집 ' +
      progress.edits +
      '개 ' +
      progress.paths?.map((p) => '`' + p + '`').join(', ') +
      ' · 미적용, 남은 범위 미확인';
  return text;
}
