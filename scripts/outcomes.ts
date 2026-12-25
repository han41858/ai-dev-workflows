import { verified, type Transition } from '../src/outcome.ts';

export type Attempt = {
  id: number;
  attempt: number;
  at: number;
  conclusion: string | null;
  lines: string[];
};
function result(t?: Transition) {
  if (!t) return '미확인';
  switch (t.status) {
    case 'completed':
      return t.merged ? '완료' : '미확인';
    case 'waiting_dependency':
      return '선행 대기';
    case 'needs_human':
    case 'stopped':
      return '사람 확인';
    case 'failed':
    case 'ci_failed':
      return '오류';
    default:
      return '진행';
  }
}
function evidence(t?: Transition) {
  return {
    issue: t?.issue,
    status: t?.status,
    phase: t?.phase,
    reason: t?.reason,
    result: result(t),
  };
}
const unique = (t: Pick<Transition, 'id' | 'attempt'>) => t.id + '/' + t.attempt;
function summarize(rows: Transition[], from: number) {
  const last = rows.at(-1)!;
  // A later approval (even with missing logs) cannot revoke a proven first publication.
  const prior = rows.findLast((t) => t.at < from);
  let continuous = true,
    intervention = false,
    uncertain = false;
  let preview: string | undefined,
    first: Transition | undefined,
    merge: Transition | undefined,
    done: Transition | undefined;
  for (const [i, t] of rows.entries()) {
    const prev = rows[i - 1];
    continuous &&= t.prev === (prev?.ref ?? null) && t.repairs >= (prev?.repairs ?? 0);
    intervention ||= t.manual || result(t) === '사람 확인';
    uncertain ||= result(t) === '오류';
    if (t.published && !first) {
      first = t;
      preview = intervention ? '개입' : !continuous || uncertain ? '미확인' : '달성';
    }
    if (continuous && t.merged) merge ??= t;
    if (continuous && result(t) === '완료') done ??= t;
  }
  preview ??= !rows.some((t) => t.target)
    ? continuous
      ? '비대상'
      : '대상 미확인'
    : intervention
      ? '개입'
      : !continuous || uncertain
        ? '미확인'
        : '대기';
  const inPeriod = (t?: Transition) => !!t && t.at >= from;
  return {
    ...evidence(last),
    id: last.id,
    attempt: last.attempt,
    preview,
    merged: rows.some((t) => t.merged),
    repairs: last.repairs,
    increase: continuous ? last.repairs - (prior?.repairs ?? 0) : undefined,
    history: continuous ? '확인' : '미확인',
    newPreview: preview === '달성' && inPeriod(first),
    newMerge: inPeriod(merge),
    newCompletion: inPeriod(done),
  };
}

export function report(repo: string, key: string, runs: Attempt[], from: number, to: number) {
  const attempts: Array<ReturnType<typeof evidence> & Omit<Attempt, 'lines'>> = [];
  const issues: ReturnType<typeof summarize>[] = [];
  const states = new Map<number, Transition[]>();
  const all = new Map<string, Transition>();
  for (const r of runs)
    for (const line of r.lines) {
      const t = verified(line, key, repo, r.id, r.attempt);
      if (t && t.at < to) all.set(t.ref, t);
    }
  // Job logs may arrive out of order. Link confirmed writes before counting first attainment.
  const transitions = [...all.values()].sort(
    (a, b) => a.at - b.at || a.id - b.id || a.attempt - b.attempt,
  );
  const latest = new Map<string, Transition>();
  for (const t of transitions) {
    const rows = states.get(t.issue) ?? [];
    rows.push(t);
    states.set(t.issue, rows);
    latest.set(unique(t), t);
  }
  for (const [k, r] of new Map(runs.map((r) => [unique(r), r]))) {
    if (r.at >= from && r.at < to)
      attempts.push({
        id: r.id,
        attempt: r.attempt,
        at: r.at,
        conclusion: r.conclusion,
        ...evidence(latest.get(k)),
      });
  }
  attempts.sort((a, b) => a.id - b.id || a.attempt - b.attempt);
  for (const rows of states.values())
    if (rows.some((t) => t.at >= from)) issues.push(summarize(rows, from));
  issues.sort((a, b) => a.issue! - b.issue!);
  const totals = (values: string[]) =>
    Object.fromEntries(
      Object.entries(Object.groupBy(values, (v) => v)).map(([k, group]) => [k, group!.length]),
    );
  return {
    repo,
    actions: totals(attempts.map((a) => a.conclusion ?? '미정')),
    results: totals(issues.map((i) => i.result)),
    previews: totals(issues.map((i) => i.preview)),
    from,
    to,
    calls: new Set(attempts.map((a) => a.id)).size,
    attempts,
    issues,
    newPreviews: issues.filter((i) => i.newPreview).length,
    newMerges: issues.filter((i) => i.newMerge).length,
    newCompletions: issues.filter((i) => i.newCompletion).length,
  };
}
