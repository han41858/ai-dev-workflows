import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stageNamePattern, type Policy, type Stage } from './policy.ts';
import type { Runner } from './workspace.ts';

type ValidationScope = 'format' | 'candidate' | 'baseline' | 'regression' | 'regression_baseline';

export type MeasureValidation = (
  scope: ValidationScope,
  stage: Stage,
  check: () => ReturnType<Runner>,
  identify?: () => string | undefined,
) => ReturnType<Runner>;

export const withoutValidationTiming: MeasureValidation = (_scope, _stage, check) => check();

type Measurement = {
  scope: ValidationScope;
  name: string;
  runs: number;
  failures: number;
  ms: number;
};

type ConflictKind =
  | 'candidate_failed'
  | 'candidate_baseline_failed'
  | 'overlay_failed'
  | 'historical_baseline_failed'
  | 'historical_suite_mismatch';

type Basis = 'same' | 'base_changed' | 'approval_changed' | 'base_and_approval_changed';

export function validationConflict(kind: ConflictKind, stage?: Stage, basis: Basis = 'same') {
  const name = stage && stageNamePattern.test(stage.name) ? stage.name.slice(0, 64) : undefined;
  const evidence = { kind, name, basis };
  console.error(JSON.stringify({ event: 'validation_conflict', ...evidence }));
  return evidence;
}

// Content, modes, empty directories and the ordered command arguments all matter.
// Measure only the default readonly Docker runner with a digest-pinned image.
export function validationIdentity(
  dir: string,
  c: Policy,
  stage: Stage,
  args: readonly string[],
  knownRunner: boolean,
) {
  return () => {
    if (!knownRunner || !/@sha256:[a-f0-9]{64}$/.test(c.image)) return;
    try {
      const digest = createHash('sha256');
      const record = (value: unknown) => digest.update(JSON.stringify(value) + '\n');
      record([
        'validation-docker-readonly-v1',
        process.platform,
        process.arch,
        process.getuid?.(),
        process.getgid?.(),
        c,
        stage,
        args,
      ]);
      let files = 0;
      let bytes = 0;
      function visit(path: string): boolean {
        const file = join(dir, path);
        const stat = lstatSync(file);
        if (++files > 20000) return false;
        if (stat.isDirectory()) {
          record([path, 'directory', stat.mode, stat.uid, stat.gid]);
          return readdirSync(file)
            .sort()
            .every((name) => visit(path ? path + '/' + name : name));
        }
        if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > 64 * 1024 * 1024)
          return false;
        const content = readFileSync(file);
        if (content.length !== stat.size) return false;
        record([path, 'file', stat.mode, stat.uid, stat.gid, content.length]);
        digest.update(content);
        return true;
      }
      if (visit('')) return digest.digest('hex');
    } catch {
      // An unreadable or unsupported tree is unmeasured and must still be checked.
    }
  };
}

type Sample = { runs: number; failures: number; repeatedMs: number };
type Repetition = {
  scope: Exclude<ValidationScope, 'format'>;
  unknown: number;
  inputs: Map<string, Sample>;
};

// These aggregates live for one Job. No commands, paths or tool output are retained.
export function validationTimings(now = () => performance.now()) {
  const rows = new Map<string, Measurement>();
  const repetition = new Map<Repetition['scope'], Repetition>();
  const measure: MeasureValidation = (scope, stage, check, identify) => {
    const identity = scope === 'format' ? undefined : identify?.();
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
      const ms = Math.max(0, now() - start);
      row.ms += ms;
      rows.set(key, row);
      if (scope !== 'format') {
        const group = repetition.get(scope) ?? { scope, unknown: 0, inputs: new Map() };
        if (!identity) group.unknown++;
        else {
          const sample = group.inputs.get(identity) ?? { runs: 0, failures: 0, repeatedMs: 0 };
          if (sample.runs) sample.repeatedMs += ms;
          sample.runs++;
          if (!ok) sample.failures++;
          group.inputs.set(identity, sample);
        }
        repetition.set(scope, group);
      }
    }
  };
  return {
    measure,
    repetitions: () =>
      [...repetition.values()].map(({ scope, unknown, inputs }) => {
        const groups = [...inputs.values()];
        const repeated = groups.filter(({ runs }) => runs > 1);
        return {
          scope,
          unknown,
          observed: groups.reduce((sum, { runs }) => sum + runs, 0),
          repeated: repeated.reduce((sum, { runs }) => sum + runs - 1, 0),
          repeatedMs: Math.round(repeated.reduce((sum, item) => sum + item.repeatedMs, 0)),
          mixed: repeated.filter(({ runs, failures }) => failures > 0 && failures < runs).length,
          successful: repeated.filter(({ failures }) => failures === 0).length,
        };
      }),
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
