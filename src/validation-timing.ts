import { stageNamePattern } from './policy.ts';
import type { Runner, ValidationScope } from './workspace.ts';

type Measurement = {
  scope: ValidationScope;
  name: string;
  runs: number;
  failures: number;
  ms: number;
};

// These aggregates live for one Job. No commands, paths or tool output are retained.
export function validationTimings(runner: Runner, now = () => performance.now()) {
  const rows = new Map<string, Measurement>();
  const run: Runner = (dir, image, stage, paths, format, scope) => {
    if (!scope) return runner(dir, image, stage, paths, format);
    const name = stageNamePattern.test(stage.name) ? stage.name.slice(0, 64) : 'unknown';
    const key = scope + ':' + name;
    const row = rows.get(key) ?? { scope, name, runs: 0, failures: 0, ms: 0 };
    const start = now();
    let ok = false;
    try {
      const result = runner(dir, image, stage, paths, format, scope);
      ok = result.ok;
      return result;
    } finally {
      row.runs++;
      if (!ok) row.failures++;
      row.ms += Math.max(0, now() - start);
      rows.set(key, row);
    }
  };
  return {
    run,
    measurements: () => [...rows.values()].map((row) => ({ ...row, ms: Math.round(row.ms) })),
  };
}
