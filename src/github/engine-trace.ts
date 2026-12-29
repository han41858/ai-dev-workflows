import { adaptiveSummary } from '../model/adaptive-metrics.ts';
import { limitMessage } from './checkpoint-limit.ts';
import { repairSummary, type Policy, interrupted, isSha, positive } from '../policy.ts';
import { editMessage } from '../model/result-error.ts';
import type { Checkpoint } from './checkpoint.ts';

type Run = { runId: number; attempt: number; sha?: string };
export type Versions = {
  current: Run;
  firstStop?: Run;
  lastKnown?: Run;
  // `unverified` marks a run without a known SHA between the two known runs.
  changes: { from: Run; to: Run; unverified?: true }[];
};
function label(run: Run) {
  if (!positive(run.runId) || !positive(run.attempt)) return '미확인';
  return (
    '실행 ' +
    run.runId +
    ' · 시도 ' +
    run.attempt +
    ' · ' +
    (isSha(run.sha) ? '`' + run.sha + '`' : '미확인')
  );
}
export function engineLines(v: Versions) {
  const lines = ['엔진 SHA · ' + label(v.current)];
  if (v.firstStop) lines.push('최초 중단 · ' + label(v.firstStop));
  for (const { from, to, unverified } of v.changes)
    lines.push(
      '엔진 변경 · ' +
        label(from) +
        ' → ' +
        label(to) +
        (unverified ? ' · 사이에 미확인 실행 있음' : ''),
    );
  return lines.join('  \n');
}

// Only the executing action's repository and full ref identify the engine.
export class EngineTrace {
  readonly current: Run;
  private record?: Checkpoint;
  constructor(runId: number, attempt: number, repo?: string, ref?: string) {
    this.current = {
      runId,
      attempt,
      sha:
        repo === 'han41858/ai-dev-workflows' && isSha(ref) && !/^0+$/.test(ref) ? ref : undefined,
    };
  }
  observe(record: Checkpoint) {
    this.record = record;
  }
  limits?: Policy['limits'];
  // Same projection as a save, so a run that saves nothing still reports its own transition.
  summary() {
    const usage = this.record?.usage;
    const edits = editMessage(this.record?.editDiagnostics);
    const stop =
      this.record &&
      limitMessage(
        this.record.execution.reasonCode,
        this.record.execution.phase,
        this.record.limit && { ...this.record.limit, progress: undefined },
      );
    return (
      engineLines(this.project(this.record, false)) +
      (this.record
        ? adaptiveSummary(this.record.approval?.models, this.record.execution, this.record.usage)
        : '') +
      (stop ? '  \n' + stop : '') +
      (edits ? '  \n' + edits : '') +
      (usage && this.limits
        ? '  \n요청 ' +
          (usage.requests ?? 0) +
          '/' +
          this.limits.requests +
          '회 · ' +
          repairSummary(usage, this.limits)
        : '')
    );
  }
  project(previous: Checkpoint | undefined, stopped: boolean): Versions {
    const old = previous?.versions;
    const prior = old?.current.sha ? old.current : old?.lastKnown;
    const current = this.current;
    const changes = old?.changes.slice() ?? [];
    if (prior?.sha && current.sha && prior.sha !== current.sha)
      changes.push({ from: prior, to: current, ...(!old?.current.sha && { unverified: true }) });
    // An uncertain operation stops a run without adding an interruption entry.
    const first =
      previous?.interruptions[0] ??
      (previous && interrupted(previous.execution.status) ? previous.execution : undefined);
    const firstStop =
      old?.firstStop ??
      (first ? { runId: first.runId, attempt: first.attempt } : stopped ? current : undefined);
    return { current, firstStop, lastKnown: current.sha ? undefined : prior, changes };
  }
}
