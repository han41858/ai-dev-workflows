import { stageNamePattern, type Stage } from './policy.ts';
import type { Runner } from './workspace.ts';

type ValidationScope = 'format' | 'candidate' | 'baseline' | 'regression' | 'regression_baseline';

export type MeasureValidation = (
  scope: ValidationScope,
  stage: Stage,
  check: () => ReturnType<Runner>,
) => ReturnType<Runner>;

export const withoutValidationTiming: MeasureValidation = (_scope, _stage, check) => check();

type Measurement = {
  scope: ValidationScope;
  name: string;
  runs: number;
  failures: number;
  ms: number;
};

// These aggregates live for one Job. No commands, paths or tool output are retained.
export function validationTimings(now = () => performance.now()) {
  const rows = new Map<string, Measurement>();
  const measure: MeasureValidation = (scope, stage, check) => {
    const name = stageNamePattern.test(stage.name) ? stage.name.slice(0, 64) : 'unknown';
    const key = scope + ':' + name;
    const row = rows.get(key) ?? { scope, name, runs: 0, failures: 0, ms: 0 };
    const start = now();
    let ok = false;
    try {
      const result = check();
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
    measure,
    measurements: () => [...rows.values()].map((row) => ({ ...row, ms: Math.round(row.ms) })),
  };
}
