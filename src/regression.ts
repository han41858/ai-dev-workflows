import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { exercise, type Probe } from './boundary.ts';
import { approved, open, seal } from './repair-context.ts';
import { boundaryHolds } from './boundary-reasons.ts';
import { allowed, hash, Halt, proof, requireThat, type Policy, type State } from './policy.ts';
import { regularFiles } from './tree.ts';
import { docker, type Runner, type Snapshot } from './workspace.ts';

type History = {
  scope: string;
  suites: { head: string; digest: string }[];
  probes: Probe[];
  // Conditions a review of an earlier candidate declared without a usable check, by digest of
  // function and input. '' stands for one that names neither, which only a person can settle.
  open?: string[];
};
function history(s: State, key: string): History {
  if (!s.regressions) return { scope: s.scope, suites: [], probes: [] };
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
export function remember(
  s: State,
  key: string,
  c: Policy,
  work: Snapshot,
  required: Probe[],
  review: { open?: string[]; answered?: string[]; passed?: boolean } = {},
) {
  requireThat(
    s.head && s.base && s.validated === proof(s.base, s.head),
    'candidate_changed',
    '검증된 후보가 필요합니다.',
  );
  const h = history(s, key);
  const { paths, digest } = suite(work.dir, c);
  if (paths.length && !h.suites.some((x) => x.digest === digest))
    h.suites.push({ head: s.head, digest });
  for (const probe of required) {
    const old = h.probes.find(
      (p) =>
        p.path === probe.path &&
        p.entry === probe.entry &&
        JSON.stringify(p.args) === JSON.stringify(probe.args),
    );
    if (old)
      requireThat(
        isDeepStrictEqual(old.expected, probe.expected),
        'regression_unclear',
        '기대값이 바뀌어 계약 확인이 필요합니다.',
      );
    else h.probes.push(probe);
  }
  // Only the same function and input answers a condition. Another input does not, however many
  // of them pass, and neither does repairing another defect or a review that says nothing.
  const answered = new Set(review.answered);
  const left = [...new Set([...(h.open ?? []), ...(review.open ?? [])])].filter(
    (id) => !id || !answered.has(id),
  );
  // Beyond the stored limit the conditions are no longer told apart.
  if (left.length) h.open = left.length > 12 ? [''] : left;
  else delete h.open;
  if (h.open && review.passed)
    throw Object.assign(new Halt('boundary_unverified', boundaryHolds.condition_unresolved), {
      detail: 'condition_unresolved',
    });
  if (!h.suites.length && !h.probes.length && !h.open) return;
  const data = seal(key, s, 'regression', h);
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
) {
  if (!s.regressions) return [];
  const h = history(s, key);
  const grant = approved(key, s);
  const current = suite(candidate, c);
  function failed(): never {
    if (grant || base !== s.base)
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
      { replayed: true },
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
      requireThat(
        previous.digest === entry.digest,
        'regression_unclear',
        '이전 검증 파일을 복원할 수 없습니다.',
      );
      const overlay = fs.mkdtempSync(join(tmpdir(), 'ai-regression-'));
      try {
        fs.cpSync(candidate, overlay, { recursive: true });
        for (const p of previous.paths) {
          fs.mkdirSync(dirname(join(overlay, p)), { recursive: true });
          fs.copyFileSync(join(old, p), join(overlay, p));
        }
        for (const stage of stages) {
          s.counts.regression_checks = (s.counts.regression_checks ?? 0) + 1;
          if (!runner(overlay, c.image, stage, previous.paths).ok) {
            // A broken or flaky historical suite cannot establish a new regression.
            s.counts.regression_checks++;
            requireThat(
              runner(old, c.image, stage, previous.paths).ok,
              'regression_unclear',
              '이전 후보의 검사도 실패했습니다.',
            );
            failed();
          }
        }
      } finally {
        fs.rmSync(overlay, { recursive: true, force: true });
      }
    });
  }
  // Run every stored condition. A reproduced regression must reach the repair even when
  // another condition cannot run on this candidate.
  let broken = false;
  let unavailable: unknown;
  for (const p of h.probes) {
    try {
      if (!exercise(candidate, c, s, p, runner)) broken = true;
    } catch (error) {
      if (
        !(error instanceof Halt) ||
        !['validation_timeout', 'validation_unavailable'].includes(error.code)
      )
        throw error;
      unavailable ??= error;
    }
  }
  if (broken) failed();
  if (unavailable) throw unavailable;
  return h.probes;
}

// Keep the sealed test history out of model prompts. Replay is authoritative even
// if only a subset of the public entry points fits into the handoff.
export function preservation(s: State, key: string) {
  const h = history(s, key);
  return {
    publicSuites: h.suites.length,
    probes: h.probes.length,
    entries: [...new Set(h.probes.map((p) => p.path + '#' + p.entry))].slice(0, 12),
  };
}
