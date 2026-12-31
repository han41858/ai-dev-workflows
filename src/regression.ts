import * as fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { approved, open, seal } from './repair-context.ts';
import {
  allowed,
  hash,
  Halt,
  proof,
  requireThat,
  type Policy,
  type Stage,
  type State,
} from './policy.ts';
import { regularFiles } from './tree.ts';
import {
  validationConflict,
  validationIdentity,
  withoutValidationTiming,
} from './validation-timing.ts';
import { docker, type Runner, type Snapshot } from './workspace.ts';

type History = {
  scope: string;
  suites: { head: string; digest: string }[];
};
function history(s: State, key: string): History {
  if (!s.regressions) return { scope: s.scope, suites: [] };
  const h = open<History>(key, s, 'regression', s.regressions);
  requireThat(h.scope === s.scope, 'scope_changed', '기존 검사 승인 범위를 확인하세요.');
  return h;
}
function suite(dir: string, c: Policy) {
  const paths = regularFiles(dir, false)
    .filter(
      (p) =>
        allowed(p, c) &&
        (/(^|\/)(__tests__|tests?|specs?|fixtures?)\/|[.](?:test|spec)[.]|(^|\/)(?:test|spec)[.]/i.test(
          p,
        ) ||
          c.checks.some((check) => check.command.includes(p))),
    )
    .sort();
  const digest = hash(
    JSON.stringify(paths.map((p) => [p, hash(fs.readFileSync(join(dir, p), 'base64'))])),
  );
  return { paths, digest };
}
export function remember(s: State, key: string, c: Policy, work: Snapshot) {
  requireThat(
    s.head && s.base && s.validated === proof(s.base, s.head),
    'candidate_changed',
    '검증된 후보가 필요합니다.',
  );
  const h = history(s, key);
  const { paths, digest } = suite(work.dir, c);
  if (paths.length && !h.suites.some((x) => x.digest === digest))
    h.suites.push({ head: s.head, digest });
  if (!h.suites.length) {
    delete s.regressions;
    return;
  }
  // Older engines iterate probes when replaying a candidate after a rollback.
  const data = seal(key, s, 'regression', { scope: h.scope, suites: h.suites, probes: [] });
  requireThat(
    data.length <= 10000,
    'regression_capacity',
    '누적 검증 근거의 저장 한도를 확인하세요.',
  );
  s.regressions = data;
}

// Replay only on disposable trees. The checked-out index and last published HEAD remain intact.
export function replay(
  s: State,
  key: string,
  c: Policy,
  work: Snapshot,
  candidate: string,
  runner: Runner = docker,
  base = s.base,
  measure = withoutValidationTiming,
) {
  if (!s.regressions) return;
  const h = history(s, key);
  const grant = approved(key, s);
  const current = suite(candidate, c);
  const basis =
    base !== s.base
      ? grant
        ? 'base_and_approval_changed'
        : 'base_changed'
      : grant
        ? 'approval_changed'
        : 'same';
  function failed(stage: Stage): never {
    const validation = validationConflict('overlay_failed', stage, basis);
    if (basis !== 'same')
      throw new Halt(
        'regression_unclear',
        '변경된 기준·추가 승인과 기존 검사의 충돌을 확인하세요.',
      );
    // A configured check may also be named regression. Only this origin marks a replayed suite.
    throw Object.assign(
      new Halt(
        'check_regression',
        '직전 통과 후보에서 기존 조건과 원래 지적을 함께 만족하도록 회귀를 수정하세요. 원래 지적이 기존 검사의 기대값 변경을 요구해 둘을 함께 만족할 수 없으면 needs_human으로 보류하세요.',
      ),
      { replayed: true, validation },
    );
  }
  for (const entry of h.suites) {
    // With positional arguments, identical files can still mean a different test selection.
    const stages =
      entry.digest === current.digest
        ? c.checks.filter((stage) => /\$(?:\{)?[@*#1-9]/.test(stage.command))
        : c.checks;
    if (!stages.length) continue;
    work.withBaseline(entry.head, (old) => {
      const previous = suite(old, c);
      if (previous.digest !== entry.digest) {
        validationConflict('historical_suite_mismatch', undefined, basis);
        throw new Halt('regression_unclear', '이전 검증 파일을 복원할 수 없습니다.');
      }
      const overlay = fs.mkdtempSync(join(tmpdir(), 'ai-regression-'));
      try {
        fs.cpSync(candidate, overlay, { recursive: true });
        for (const p of previous.paths) {
          fs.mkdirSync(dirname(join(overlay, p)), { recursive: true });
          fs.copyFileSync(join(old, p), join(overlay, p));
        }
        for (const stage of stages) {
          s.counts.regression_checks = (s.counts.regression_checks ?? 0) + 1;
          const attempt = measure(
            'regression',
            stage,
            () => runner(overlay, c.image, stage, previous.paths),
            validationIdentity(overlay, c, stage, previous.paths, runner === docker),
          );
          if (attempt.ok) continue;
          // A broken or flaky historical suite cannot establish a new regression.
          s.counts.regression_checks++;
          const baseline = measure(
            'regression_baseline',
            stage,
            () => runner(old, c.image, stage, previous.paths),
            validationIdentity(old, c, stage, previous.paths, runner === docker),
          );
          if (!baseline.ok) {
            validationConflict('historical_baseline_failed', stage, basis);
            throw new Halt('regression_unclear', '이전 후보의 검사도 실패했습니다.');
          }
          failed(stage);
        }
      } finally {
        fs.rmSync(overlay, { recursive: true, force: true });
      }
    });
  }
}

// Keep the sealed test history out of model prompts.
export function preservation(s: State, key: string) {
  const h = history(s, key);
  return { publicSuites: h.suites.length };
}
