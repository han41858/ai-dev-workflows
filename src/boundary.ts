import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { allowed, Halt, type State, type Policy } from './policy.ts';
import { randomUUID } from 'node:crypto';
import {
  observe,
  witness,
  type Witnessed,
  type Snapshot,
  type Runner,
  type ProbeEnvironment,
} from './workspace.ts';
import { assertion, candidates, imported } from './boundary-evidence.ts';
import { boundaryHolds, type BoundaryHold } from './boundary-reasons.ts';
export { boundaryHolds };
import type { Json } from './github/client.ts';

// One instruction per approved environment, so that it never names a case as both
// unsupported and allowed.
export function boundaryGuideFor(c: Pick<Policy, 'boundaryRuntime'>) {
  const runtime = c.boundaryRuntime;
  const strip =
    'TS는 타입 제거만으로 실행되고 상대 import에 확장자를 쓴 모듈만 가능하며 enum·namespace·매개변수 프로퍼티·경로 별칭·TSX는 unclear입니다. ';
  const scope = !runtime
    ? '엔진은 외부 의존성 없는 함수(비동기 포함)만 격리 호출합니다. ' + strip
    : !runtime.import
      ? '엔진은 함수(비동기 포함)를 격리 호출하며 검사 이미지에 미리 설치된 패키지를 import하는 모듈도 가능합니다. ' +
        strip +
        'DOM·가상 시계·네트워크가 필요한 동작도 unclear입니다. '
      : '엔진은 함수(비동기 포함)를 격리 호출하며 기본 Node가 불러오지 못한 모듈은 승인된 프로젝트 실행기로 다시 실행합니다. 미리 설치된 패키지, 경로 별칭, 확장자 없는 import, enum처럼 타입 제거로 실행되지 않는 문법, TSX·JSX 모듈도 probe로 선언할 수 있습니다. DOM·가상 시계·네트워크가 필요한 동작은 unclear입니다. ';
  return (
    '시간 전환·비동기·상태 전이·데이터 변환 등 변경분의 필수 고위험 경계를 이슈 본문과 대조해 boundaries에 최대 3건 쓰세요. 저위험이면 []입니다. requirement는 본문의 정확한 연속 인용, entry는 공개 함수 이름, args는 JSON 인수 배열 문자열, expected는 반환값의 JSON 문자열입니다. 기존 검사에서 확인한 경우 kind=covered, check는 통과한 검사 이름, path와 line은 Node 내장 테스트(node:test) 파일에서 entry(args)를 직접 호출해 expected와 비교하는 단언문의 첫 줄입니다. entry는 그 파일이 변경된 모듈에서 상대 경로로 가져온 이름이어야 하고, 단언은 assert의 equal·strictEqual·deepEqual·deepStrictEqual 또는 expect의 toBe·toEqual·toStrictEqual이며 여러 줄과 await를 쓸 수 있습니다. 엔진이 그 테스트를 격리 실행해 단언이 실제로 실행되어 판정에 반영되는지 확인하고, 확인되지 않으면 같은 입력을 직접 호출합니다. Jest·Vitest 테스트와 실행 여부가 불명확한 단언에는 covered를 쓰지 마세요. ' +
    '미검증이면 kind=probe, check는 빈 문자열, path와 line은 변경된 JS·TS 모듈(.js·.mjs·.cjs·.ts·.mts·.cts' +
    (runtime?.import ? '·.tsx·.jsx' : '') +
    ') 위치입니다. ' +
    scope +
    '계약·근거가 불명확하거나 지원 불가·상한 초과면 unclear로 보류하고 미사용 필드는 빈 문자열 또는 0으로 두세요. 명령·코드·비밀을 넣지 마세요.\n'
  );
}
// Modules the isolated call can load. A TypeScript declaration file has no implementation,
// while a JavaScript file may be named anything, including a.d.js.
export function probeTarget(path: string, jsx = false) {
  if (/[.][cm]?js$/.test(path)) return true;
  if (/[.][cm]?ts$/.test(path)) return !/[.]d[.][cm]?ts$/.test(path);
  return jsx && /[.][jt]sx$/.test(path);
}
export type Probe = {
  path: string;
  line: number;
  entry: string;
  args: unknown[];
  expected: unknown;
};
// Line wrapping and repeated spaces do not change which sentence was quoted.
function quoted(body: string | undefined, requirement: string) {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const wanted = flat(requirement);
  return !!wanted && !!body && flat(body).includes(wanted);
}
function deny(detail: BoundaryHold = 'declaration_invalid'): never {
  throw Object.assign(new Halt('boundary_unverified', boundaryHolds[detail]), { detail });
}
// A fault of the environment itself, as opposed to a target this environment cannot run.
const faults = ['environment_failed'];
type Refused = Halt & { detail?: string; environment?: ProbeEnvironment };
function unsupported(error: unknown): error is Refused {
  return (
    error instanceof Halt &&
    error.code === 'validation_unavailable' &&
    'detail' in error &&
    !faults.includes(String(error.detail))
  );
}
const add = (n: State['counts'], key: string, by = 1) => {
  n[key] = (n[key] ?? 0) + by;
};
function parse(raw: string) {
  try {
    return JSON.parse(raw, (_, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) deny();
      return v;
    });
  } catch {
    deny();
  }
}
export function exercise(dir: string, c: Policy, s: State, p: Probe, runner?: Runner) {
  const n = s.counts;
  add(n, 'boundary_checks');
  n.boundary_calls = 0;
  const start = Date.now();
  const trace: { environment?: ProbeEnvironment } = {};
  try {
    const observed = observe(dir, c, p.path, p.entry, p.args, runner, trace);
    const ok = isDeepStrictEqual(observed, p.expected);
    if (!ok) {
      add(n, 'boundary_failures');
      if (trace.environment === 'project') add(n, 'boundary_project_failures');
    }
    return ok;
  } catch (error) {
    // Neither outcome is a reproduced defect. A target that cannot be loaded or called here
    // differs from an environment that did not work: only the latter may recover by itself.
    if (unsupported(error)) add(n, 'boundary_unsupported');
    else if (error instanceof Halt) add(n, 'boundary_environment');
    throw error;
  } finally {
    const ms = Date.now() - start;
    add(n, 'boundary_ms', ms);
    // The default Node could not load the module, so the approved project environment ran it.
    if (trace.environment === 'project') {
      add(n, 'boundary_project');
      add(n, 'boundary_project_ms', ms);
    }
  }
}
// An existing assertion counts only when the engine sees it decide the test. The file must pass
// as written while importing the changed module itself. With the expected value replaced in
// place, a test must then fail in an assertion that expected the replacement and saw the declared
// value. A comment, a skipped test, a branch not taken, a swallowed failure, an assertion nobody
// awaits, another test failing for its own reason and a namesake module all fall short of that.
export function witnessed(
  dir: string,
  c: Policy,
  s: State,
  test: Witnessed,
  text: string,
  expected: [number, number],
  value: unknown,
  runner?: Runner,
) {
  const n = s.counts;
  const start = Date.now();
  const run = (replaced?: { text: string; sentinel: string; actual: unknown }) => {
    add(n, 'boundary_evidence');
    const trace: { environment?: ProbeEnvironment } = {};
    try {
      return witness(dir, c, test, replaced, runner, trace);
    } finally {
      if (trace.environment === 'project') add(n, 'boundary_project');
    }
  };
  try {
    const original = run();
    if (original.fail || !original.pass || !original.loaded) return false;
    const sentinel = 'boundary-' + randomUUID();
    const changed = run({
      text: text.slice(0, expected[0]) + ' ' + JSON.stringify(sentinel) + text.slice(expected[1]),
      sentinel,
      actual: value,
    });
    return changed.hit > 0 && changed.loaded;
  } catch (error) {
    // Without a completed run there is no evidence. The caller then calls the function itself.
    if (
      error instanceof Halt &&
      ['validation_timeout', 'validation_unavailable'].includes(error.code)
    )
      return false;
    throw error;
  } finally {
    const ms = Date.now() - start;
    add(n, 'boundary_ms', ms);
    add(n, 'boundary_evidence_ms', ms);
  }
}
type Declared = Probe & {
  // An assertion of an existing test that may stand in when the function cannot be called here.
  test?: { at: Witnessed; text: string; expected: [number, number] };
};
// Stored with the approval, so only a digest: the declaration itself is reviewer text.
const named = (key: string) => key && createHash('sha256').update(key).digest('hex').slice(0, 16);
export function verifyBoundaries(
  r: Json,
  s: State,
  c: Policy,
  work: Snapshot,
  body: string,
  runner?: Runner,
  required: Probe[] = [],
  replayed: readonly Probe[] = [],
  // What this review leaves for later candidates of the same approval. `open` names each
  // declaration that could not be turned into a check, by function and input; `answered` names
  // the ones this review verified. One whose function or input cannot be read is named ''.
  outcome: { open?: string[]; answered?: string[] } = {},
) {
  const failed: Probe[] = [];
  if (r.status === 'needs_human') return failed;
  const head = s.head!,
    base = s.base!;
  // Counts for one candidate accumulate, so an observed failure outlives a halt and a later review.
  const earlier = s.boundaryProof;
  const same = !!earlier && earlier.base === base && earlier.head === head;
  const carried = same ? earlier.failures : 0;
  const proof = same
    ? { ...earlier }
    : { base, head, checks: replayed.length, failures: 0, covered: 0 };
  s.boundaryProof = proof;
  // Resolve inconsistent reviewer expectations before any code runs.
  const checked = new Map(replayed.map((p) => [JSON.stringify([p.path, p.entry, p.args]), p]));
  const probes = new Map<string, Declared>();
  const conflicts = new Set<string>();
  // Run every usable probe first. A reproduced violation must reach the repair even when
  // another declaration is unusable or a later probe cannot run.
  let unusable: unknown;
  let unavailable: unknown;
  const open = new Set<string>();
  const declared = new Set<string>();
  for (const b of r.boundaries) {
    let id = '';
    try {
      const { path, line, entry, requirement, kind, check } = b;
      try {
        const input = parse(b.args);
        if (typeof path === 'string' && typeof entry === 'string' && Array.isArray(input))
          id = JSON.stringify([path, entry, input]);
      } catch {}
      // The reviewer could not tie the condition to the issue: a person decides the contract.
      if (kind === 'unclear' || !quoted(body, requirement)) deny('requirement_unclear');
      if (
        JSON.stringify(b).length > 2048 ||
        !allowed(path, c) ||
        !/^[$a-zA-Z_][$\w]*$/.test(entry) ||
        !Number.isSafeInteger(line) ||
        line < 1
      )
        deny();
      const text = work.reviewText(head, path);
      if (!text?.split('\n')[line - 1]?.trim()) deny();
      const args = parse(b.args),
        expected = parse(b.expected);
      if (!Array.isArray(args)) deny();
      const jsx = !!c.boundaryRuntime?.import;
      let target: Omit<Declared, 'args' | 'expected'> = { path, line, entry };
      if (kind === 'covered') {
        if (
          !c.checks.some((x) => x.name === check) ||
          !/(^|\/)(__tests__|tests?)\/|\.(test|spec)\./.test(path)
        )
          deny();
        // The name must come from a module this candidate changed, not from a namesake.
        const source = imported(text, entry);
        // Several files can answer one specifier, for instance a source beside its build output.
        // Which one a runner loads depends on that runner, so the declaration must name one.
        const found = source
          ? candidates(path, source.specifier, jsx).filter(
              (p) => work.reviewText(head, p) !== undefined,
            )
          : [];
        const module = found.length === 1 && allowed(found[0], c) ? found[0] : undefined;
        if (!source || !module || work.reviewText(base, module) === work.reviewText(head, module))
          deny();
        // One direct call is cheaper than running the test twice, so the call comes first.
        // The assertion is consulted only when the function cannot be called in isolation.
        const stated = assertion(text, line, entry, args, expected);
        target = {
          path: module,
          line: 1,
          entry: source.name,
          ...(stated
            ? {
                test: {
                  at: { path, specifier: source.specifier, module },
                  text,
                  expected: stated.expected,
                },
              }
            : {}),
        };
      } else if (kind !== 'probe' || check) deny();
      if (
        !probeTarget(target.path, jsx) ||
        work.reviewText(base, target.path) === work.reviewText(head, target.path)
      )
        deny();
      const key = JSON.stringify([target.path, target.entry, args]);
      id = key;
      declared.add(key);
      const prior = checked.get(key) ?? probes.get(key);
      if (prior && !isDeepStrictEqual(prior.expected, expected)) conflicts.add(key);
      else if (!prior) probes.set(key, { ...target, args, expected });
      else if (target.test && !('test' in prior && prior.test))
        probes.set(key, { ...prior, ...target });
    } catch (error) {
      if (!(error instanceof Halt) || error.code !== 'boundary_unverified') throw error;
      add(s.counts, 'boundary_unclear');
      unusable ??= error;
      open.add(id);
      continue;
    }
  }
  for (const key of conflicts) open.add(key);
  if (conflicts.size) {
    add(s.counts, 'boundary_unclear', conflicts.size);
    try {
      deny('expectation_conflict');
    } catch (error) {
      unusable ??= error;
    }
  }
  const unrun: Probe[] = [];
  for (const [key, declaration] of probes) {
    const { test, ...p } = declaration;
    if (conflicts.has(key)) continue;
    proof.checks++;
    let ok;
    try {
      ok = exercise(work.dir, c, s, p, runner);
    } catch (error) {
      proof.checks--;
      if (
        !(error instanceof Halt) ||
        !['validation_timeout', 'validation_unavailable'].includes(error.code)
      )
        throw error;
      // The function cannot be called here, yet an existing test may run it in its own setup.
      if (
        test &&
        unsupported(error) &&
        witnessed(work.dir, c, s, test.at, test.text, test.expected, p.expected, runner)
      ) {
        proof.covered++;
        add(s.counts, 'boundary_covered');
        continue;
      }
      unavailable ??= error;
      unrun.push(p);
      continue;
    }
    // Only completed observations establish a replay obligation, including mismatches.
    required.push(p);
    if (ok) continue;
    proof.failures++;
    failed.push(p);
    r.status = 'changes_requested';
    if (r.verdict === 'approve') r.verdict = 'minor';
    r.summary = '독립 경계 검사에서 계약 위반을 재현했습니다.';
    // The reviewer's own blockers already request the repair when the list is full.
    if (r.findings.filter((f: Json) => f.level === 'blocker').length < 12)
      r.findings.push({
        level: 'blocker',
        path: p.path,
        line: p.line,
        defect: '공개 함수 경계 결과 불일치',
        evidence: '격리 실행에서 기대값과 다른 결과 확인',
        impact: '요구사항의 경계 동작 위반',
        fix: 'boundaryFailures에 있는 입력과 기대값을 확인해 구현을 수정하세요.',
      });
  }
  // A reproduced violation goes to the repair first. What stayed unverified is not dropped with
  // it: a condition that could not run is replayed on the repaired candidate like a verified one,
  // and a declaration that named no usable check keeps the approval closed until a later review
  // declares its conditions in a usable form.
  if (failed.length) {
    required.push(...unrun);
    outcome.open = [...open].map(named);
    return failed;
  }
  if (unavailable) throw unavailable;
  if (unusable) throw unusable;
  // The same candidate already broke a contract. Another review alone cannot clear that.
  if (carried && r.status === 'pass') deny('violation_unresolved');
  // Everything declared here ran, was witnessed, or was replayed on this candidate.
  outcome.answered = [...declared].map(named);
  return failed;
}
