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
    const name = stageNamePattern.test(stage.name) ? stage.name : 'unknown';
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
    measurements: () => {
      const longNameIds = new Map<string, number>();
      return [...rows.values()].map((row) => {
        let name = row.name;
        if (name.length > 64) {
          const id = longNameIds.get(name) ?? longNameIds.size + 1;
          longNameIds.set(name, id);
          // The separator cannot appear in a valid stage name.
          const suffix = `~${id}`;
          name = name.slice(0, 64 - suffix.length) + suffix;
        }
        return { ...row, name, ms: Math.round(row.ms) };
      });
    },
  };
}
