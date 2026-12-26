import { isSha, positive } from '../policy.ts';
import type { Checkpoint } from './checkpoint.ts';

type Run = { runId: number; attempt: number; sha?: string };
export type Versions = {
  current: Run;
  firstStop?: Run;
  lastKnown?: Run;
  changes: { from: Run; to: Run }[];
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
  for (const { from, to } of v.changes)
    lines.push('엔진 변경 · ' + label(from) + ' → ' + label(to));
  return lines.join('  \n');
}

// Only the executing action's repository and full ref identify the engine.
export class EngineTrace {
  readonly current: Run;
  private saved?: Versions;
  constructor(runId: number, attempt: number, repo?: string, ref?: string) {
    this.current = {
      runId,
      attempt,
      sha:
        repo === 'han41858/ai-dev-workflows' && isSha(ref) && !/^0+$/.test(ref) ? ref : undefined,
    };
  }
  observe(record: Checkpoint) {
    this.saved = record.versions;
  }
  summary() {
    return engineLines({ changes: [], ...this.saved, current: this.current });
  }
  project(previous: Checkpoint | undefined, stopped: boolean): Versions {
    const old = previous?.versions;
    const prior = old?.current.sha ? old.current : old?.lastKnown;
    const current = this.current;
    const changes = old?.changes.slice() ?? [];
    if (prior?.sha && current.sha && prior.sha !== current.sha)
      changes.push({ from: prior, to: current });
    const first = previous?.interruptions[0];
    const firstStop =
      old?.firstStop ??
      (first ? { runId: first.runId, attempt: first.attempt } : stopped ? current : undefined);
    return { current, firstStop, lastKnown: current.sha ? undefined : prior, changes };
  }
}
