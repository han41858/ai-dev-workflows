import { escalationModes } from '../model/profile.ts';
import { matchesGrantBase } from '../repair-context.ts';
import { RateLimitError } from '../github/rate-limit.ts';
import { unconditional } from '../github/client.ts';
import type { EngineTrace, Versions } from './engine-trace.ts';
import { stored } from '../outcome.ts';
import {
  confirmed,
  identify,
  reconcileWrite,
  verifyUnapplied,
  singleWriter,
  type Context,
  type Operation,
  type Reservation,
} from './operation.ts';
import { limitFacts, limitMessage, type LimitInput } from './checkpoint-limit.ts';
import { CommentStore, readSigned, signedComment } from './journal.ts';
import {
  charge,
  hash,
  interrupted,
  isSha,
  positive,
  proof,
  requireThat,
  stageNamePattern,
  summaryStatus,
  type Intent,
  type Policy,
  type State,
} from '../policy.ts';
import { publicModelText } from '../review-report.ts';
import { holdMessage, reasonDetail } from '../model/hold.ts';
import { authorPattern, modelId, steps } from '../model/profile.ts';
import {
  editDiagnostics,
  editMessage,
  resultError,
  resultErrorMessage,
  type ResultError,
  type EditDiagnostics,
} from '../model/result-error.ts';

type Interruption = Pick<
  State,
  'runId' | 'attempt' | 'status' | 'pullNumber' | 'base' | 'head' | 'reasonCode'
> & { at: string };
type Snapshot = {
  versions?: Versions;
  request: Pick<State, 'repo' | 'issue' | 'scope' | 'plan' | 'parentOrder'>;
  approval: Pick<State, 'developer' | 'policy' | 'confirmedStop' | 'confirmedOrder' | 'models'> & {
    event: number;
    previous?: { event: number; runId: number; attempt: number }[];
  };
  execution: Pick<
    State,
    | 'status'
    | 'phase'
    | 'reasonCode'
    | 'reasonDetailCode'
    | 'failureKind'
    | 'lastRepair'
    | 'lastFinding'
    | 'ciScopeHold'
    | 'ciGrant'
    | 'regressions'
    | 'priorReview'
    | 'comparison'
    | 'runId'
    | 'attempt'
    | 'updatedAt'
    | 'pending'
    | 'model'
    | 'actors'
    | 'escalation'
    | 'authors'
    | 'headHandoffs'
    | 'queueAt'
    | 'manualDevelopment'
  > & {
    retryAt?: number;
    refused?: string;
    reservation?: Reservation;
    receipts?: string[];
    abandoned?: string[];
  };
  evidence: Pick<
    State,
    'formatProof' | 'base' | 'head' | 'pullNumber' | 'validated' | 'reviewed' | 'mergedSha'
  > & {
    preview?: {
      head: string;
      identityHash?: string;
      urlHash?: string;
      published?: string;
      confirmed?: number;
    };
  };
  interruptions: Interruption[];
  limit?: ReturnType<typeof limitFacts>;
  resultError?: ResultError;
  editDiagnostics?: EditDiagnostics;
  usage: State['counts'];
};
export type Checkpoint = Snapshot & { version: 3 };

export function awaitingFirstDevelopment(c: Checkpoint) {
  const { execution, evidence, usage } = c;
  // Reject unknown or durable work evidence too, rather than treating it as a fresh approval.
  const preflightFields = [
    'status',
    'phase',
    'reasonCode',
    'runId',
    'attempt',
    'updatedAt',
    'retryAt',
  ];
  return (
    execution.status === 'waiting_dependency' &&
    execution.phase === 'preflight' &&
    execution.reasonCode === 'predecessor' &&
    Object.entries(execution).every(
      ([key, value]) => value === undefined || preflightFields.includes(key),
    ) &&
    Object.values(evidence).every((value) => value === undefined) &&
    Object.values(usage).every((value) => value === 0) &&
    c.interruptions.length === 0
  );
}

const failureKinds = new Set(['environment', 'timeout', 'validation', 'model_step', 'unknown']);
const repairPhases = new Set(['ci_repair', 'validation', 'review']);
const repairResults = new Set(['pending', 'passed', 'failed', 'repeated', 'interrupted']);
// Static engine-owned reason text only. Free-form caller reasons never enter signed checkpoints.
const fixedReasons: Record<string, string> = {
  manual_merge_path:
    '수동 머지 대상 경로가 포함됐습니다. PR의 검토 댓글에서 해당 경로를 확인하세요.',
  merge_paths_unknown: '현재 PR의 전체 변경 경로를 확인할 수 없어 자동 머지를 보류했습니다.',
  protected_path: '보호된 경로 또는 허용 범위 밖의 편집을 차단했습니다.',
  existing_only: '기준 커밋의 일반 파일만 수정할 수 있습니다.',
  baseline_failed: '기준 브랜치에서 검증 명령이 이미 실패했습니다.',
  validation_timeout: '격리 검증 제한 시간을 초과했습니다.',
  regression_unclear: '변경된 계약·기준과 과거 검사 근거를 확인하세요.',
  regression_capacity: '누적 검사 근거 저장 한도를 확인하세요.',
  boundary_unverified: '이전 엔진의 별도 검사에서 보류된 후보입니다. 독립 리뷰를 다시 요청하세요.',
  validation_unavailable: '격리 검증 환경을 실행할 수 없습니다.',
  format_scope: '포매터가 변경 대상 외 파일을 수정했습니다.',
  repeated_validation: '같은 검증 실패가 반복되어 자동 보완을 중단했습니다.',
  repeated_review: '같은 리뷰 지적이 반복되어 자동 보완을 중단했습니다.',
  invalid_result: '모델 응답 형식이 스키마 또는 상태 보존 규칙과 일치하지 않습니다.',
  no_change:
    '실제 변경 없음 · 편집을 적용한 결과가 이전 후보 또는 기준과 같아 게시하지 않았습니다.',
  empty_diff: '실제 변경 없음 · 후보가 기준 브랜치와 같아 게시하지 않았습니다.',
  provider_quota: '모델 공급자 할당량 또는 한도를 초과했습니다.',
  provider_timeout: '모델 공급자 응답 제한 시간을 초과했습니다.',
  provider_transport: '모델 공급자 통신 오류가 발생했습니다.',
  base_conflict: '최신 기준 브랜치와 충돌하여 자동 갱신을 중단했습니다.',
  missing_key: '적용할 모델 구성에 필요한 API 키 Secret이 없습니다.',
  missing_model: '적용할 모델 이름의 Actions 변수가 없습니다.',
  model_profile_changed:
    '승인 당시와 현재 엔진의 모델 구성이 달라 새 구성으로 전환하지 않고 중단했습니다.',
  self_review: '후보를 작성하거나 보완한 모델이 리뷰를 맡아 승인으로 인정하지 않았습니다.',
  model_unconfirmed: '응답한 모델을 확인할 수 없어 작성자와 리뷰어가 다른지 판단하지 못했습니다.',
  strict_checks: '기준 브랜치의 최신 반영 필수 검사 보호 규칙을 확인하세요.',
  merged_head_changed:
    '엔진이 검증·리뷰한 후보와 다른 커밋이 머지됐습니다. 실제 머지와 이슈 상태를 확인하세요.',
  required_ci_failed: '필수 CI가 실패했습니다. 실패한 작업을 확인한 뒤 재개하세요.',
  github_unavailable: 'GitHub API 연결에 실패했습니다.',
  api_contract: 'GitHub 응답의 필수 값을 확인하지 못했습니다.',
  github_rate_limit: 'GitHub API 호출 한도에 도달했습니다.',
  execution_error: '실행 중 예기치 않은 오류가 발생했습니다.',
  scope_changed: '승인 후 이슈 제목·본문 또는 승인 범위가 변경됐습니다.',
  policy_changed: '실행 중 저장소 자동 개발 설정이 변경됐습니다.',
  sequence_changed: '순차 또는 선행 작업 구성이 변경됐습니다.',
  dependency_changed: '선행 작업의 완료 근거가 변경됐습니다.',
  pr_changed: '연결된 PR의 상태·대상 브랜치 또는 HEAD가 변경됐습니다.',
  head_changed: '작업 브랜치가 외부에서 변경됐습니다.',
  time_limit: '전체 실행 제한 시간을 초과했습니다.',
};
function valid(ok: unknown): asserts ok {
  requireThat(ok, 'checkpoint_invalid', '기록할 실행 상태와 증빙을 확인하세요.');
}
function compatible(ok: unknown): asserts ok {
  requireThat(ok, 'checkpoint_conflict', '기존 승인·완료 기록과 누적 사용량을 확인하세요.');
}
function code(value: string, pattern: RegExp) {
  valid(typeof value === 'string' && pattern.test(value) && publicModelText(value) === value);
}
function validRepair(value: State['lastRepair']) {
  if (value === undefined) return undefined;
  valid(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => ['phase', 'reason', 'result'].includes(k)) &&
      repairPhases.has(value.phase) &&
      repairResults.has(value.result),
  );
  if (value.phase === 'ci_repair') valid(value.reason === 'required_ci_failed');
  else if (value.phase === 'review') valid(value.reason === 'changes_requested');
  else if (value.reason !== 'anchor') {
    valid(
      typeof value.reason === 'string' &&
        value.reason.startsWith('check_') &&
        stageNamePattern.test(value.reason.slice('check_'.length)),
    );
    code(value.reason, stageNamePattern);
  }
  return { phase: value.phase, reason: value.reason, result: value.result };
}
function timestamp(value: string) {
  valid(typeof value === 'string' && Number.isFinite(Date.parse(value)) && value.endsWith('Z'));
  return value;
}
function transition(value: State['escalation'], models: State['models'], usage: State['counts']) {
  if (value === undefined) return;
  valid(
    models?.profile === 'adaptive' &&
      value &&
      Object.hasOwn(escalationModes, value.reason) &&
      escalationModes[value.reason] === value.mode &&
      isSha(value.base) &&
      (value.head === undefined || isSha(value.head)) &&
      positive(value.requests) &&
      value.requests <= usage.requests,
  );
  return {
    reason: value.reason,
    mode: value.mode,
    base: value.base,
    head: value.head,
    requests: value.requests,
  };
}
function models(value: State['models']) {
  if (value === undefined) return undefined;
  valid(['balanced', 'fast', 'quality', 'adaptive'].includes(value?.profile) && isSha(value.id));
  return { profile: value.profile, id: value.id };
}
function actors(value: State['actors']) {
  if (value === undefined) return undefined;
  valid(value && typeof value === 'object' && !Array.isArray(value));
  const result: State['actors'] = {};
  for (const step of steps) {
    const actor = value[step];
    if (!actor) continue;
    valid(['codex', 'claude'].includes(actor.agent));
    const name = (id?: string) => (id && publicModelText(id) === id ? modelId(id) : undefined);
    result[step] = {
      agent: actor.agent,
      requested: name(actor.requested),
      response: name(actor.response),
    };
  }
  return result;
}
function authors(value: State['authors']) {
  if (value === undefined) return undefined;
  valid(Array.isArray(value) && value.every((id) => authorPattern.test(id)));
  return value.slice();
}
function headHandoffs(value: State['headHandoffs']) {
  if (value === undefined) return;
  valid(Array.isArray(value) && value.length > 0);
  return value.map(({ actor, runId, pull, from, head, base, authors: models }, i) => {
    valid(
      /^[a-zA-Z0-9-]{1,39}$/.test(actor) &&
        positive(runId) &&
        positive(pull) &&
        isSha(head) &&
        isSha(base) &&
        isSha(from?.head) &&
        isSha(from?.base) &&
        from.head !== head &&
        (from.validated === undefined || from.validated === proof(from.base, from.head)) &&
        (from.reviewed === undefined || (from.validated && from.reviewed === from.validated)) &&
        (i === 0 || runId > value[i - 1].runId) &&
        Array.isArray(models) &&
        models.length <= 8,
    );
    return {
      actor,
      runId,
      pull,
      head,
      base,
      authors: authors(models)!,
      from: {
        head: from.head,
        base: from.base,
        validated: from.validated,
        reviewed: from.reviewed,
      },
    };
  });
}
function pending(intent: Intent): Intent {
  const { kind, sha } = intent;
  valid(isSha(sha));
  if (kind === 'push') {
    valid(isSha(intent.base) && (intent.previous === null || isSha(intent.previous)));
    return { kind, sha, base: intent.base, previous: intent.previous };
  }
  valid(['pr', 'ready', 'merge', 'close'].includes(kind));
  return { kind, sha };
}

// Only project structured fields. Never serialize a caller's State or a provider report wholesale.
function formatEvidence(s: State) {
  const f = s.formatProof;
  if (!f || f.scope !== s.validated) return;
  const { total, files, skipped } = f.run;
  valid(skipped === undefined || typeof skipped === 'boolean');
  valid(
    Number.isSafeInteger(total) &&
      total >= 0 &&
      Array.isArray(files) &&
      files.length === Math.min(total, 32),
  );
  return {
    scope: f.scope,
    run: {
      total,
      skipped,
      files: files.map(({ id, targeted, printWidth, source }) => {
        valid(targeted === undefined || typeof targeted === 'boolean');
        valid(
          typeof id === 'string' &&
            /^[a-f0-9]{64}$/.test(id) &&
            (source === 'unknown'
              ? printWidth === null
              : ['command', 'json'].includes(source) &&
                positive(printWidth) &&
                printWidth <= 99999),
        );
        return { id, targeted, printWidth, source };
      }),
    },
  };
}
function project(s: State): Snapshot {
  const {
    repo,
    issue,
    scope,
    plan,
    parentOrder,
    policy,
    approval,
    developer,
    confirmedStop,
    confirmedOrder,
    runId,
    attempt,
    updatedAt,
    status,
    phase,
    base,
    head,
    pullNumber,
    mergedSha,
    validated,
    reviewed,
    preview,
    manualDevelopment,
  } = s;
  valid(
    positive(approval) &&
      positive(runId) &&
      positive(attempt) &&
      ['codex', 'claude'].includes(developer),
  );
  valid(typeof s.status === 'string' && typeof summaryStatus(s) === 'string');
  code(phase, /^[a-z_]+$/);
  valid(isSha(scope) && isSha(policy));
  for (const sha of [base, head, plan, parentOrder, confirmedOrder, mergedSha, preview?.head])
    if (sha !== undefined) valid(isSha(sha));
  for (const id of [pullNumber, confirmedStop, preview?.confirmed])
    if (id !== undefined) valid(positive(id));
  if (validated !== undefined) valid(base && head && validated === proof(base, head));
  if (reviewed !== undefined) valid(validated && reviewed === validated);
  if (manualDevelopment)
    valid(
      typeof manualDevelopment.source === 'string' &&
        /^\d+\/\d+$/.test(manualDevelopment.source) &&
        positive(manualDevelopment.runId),
    );
  valid(s.counts && typeof s.counts === 'object' && !Array.isArray(s.counts));
  const usage = Object.fromEntries(
    Object.entries(s.counts).map(([k, v]) => {
      code(k, /^[a-z][a-z0-9_-]*$/);
      valid(Number.isSafeInteger(v) && v >= 0);
      return [k, v];
    }),
  );
  const reasonCode = s.reasonCode ?? (interrupted(status) ? 'unknown' : undefined);
  if (reasonCode !== undefined) code(reasonCode, /^[a-z][a-z0-9_-]*$/);
  const reasonDetailCode =
    reasonCode === 'developer_blocked' || reasonCode === 'review_blocked'
      ? reasonDetail(s.reasonDetailCode)
      : undefined;
  if (s.failureKind !== undefined) valid(failureKinds.has(s.failureKind));
  const lastRepair = validRepair(s.lastRepair);
  if (s.ciScopeHold !== undefined)
    valid(typeof s.ciScopeHold === 'string' && /^[a-f0-9]{64}$/.test(s.ciScopeHold));
  const grant = s.ciGrant;
  if (grant) {
    valid(
      Object.keys(grant).every((k) =>
        [
          'actor',
          'base',
          'pr',
          'head',
          'source',
          'runId',
          'attempt',
          'stop',
          'digest',
          'sealed',
        ].includes(k),
      ) &&
        typeof grant.actor === 'string' &&
        /^[a-zA-Z0-9_-]{1,100}$/.test(grant.actor) &&
        isSha(grant.base) &&
        matchesGrantBase(grant, base, head, usage) &&
        isSha(grant.head) &&
        positive(grant.pr) &&
        grant.pr === pullNumber &&
        positive(grant.runId) &&
        grant.attempt === 1 &&
        grant.stop === confirmedStop &&
        /^[1-9]\d*\/[1-9]\d*$/.test(grant.source) &&
        /^[a-f0-9]{64}$/.test(grant.digest) &&
        /^[a-zA-Z0-9_-]{40,12000}$/.test(grant.sealed) &&
        usage.manual_ci === 1,
    );
  }
  if (s.lastFinding !== undefined) valid(/^[a-f0-9]{64}$/.test(s.lastFinding));
  if (s.regressions !== undefined) valid(/^[a-zA-Z0-9_-]{40,10000}$/.test(s.regressions));
  if (s.priorReview !== undefined) valid(/^[a-zA-Z0-9_-]{40,40000}$/.test(s.priorReview));
  const compared = s.comparison;
  if (compared)
    valid(
      Object.keys(compared).every((k) =>
        ['remaining', 'absent', 'added', 'repeated', 'states'].includes(k),
      ) &&
        typeof compared.repeated === 'boolean' &&
        [compared.remaining, compared.absent, compared.added].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ) &&
        Array.isArray(compared.states) &&
        compared.states.length <= 12 &&
        compared.states.every((v) => ['partial', 'open', 'absent', 'resolved'].includes(v)),
    );
  if (s.model !== undefined) code(s.model, /^[\w.:-]{1,128}$/);
  return {
    request: { repo, issue, scope, plan, parentOrder },
    approval: {
      event: approval,
      policy,
      developer,
      confirmedStop,
      confirmedOrder,
      models: models(s.models),
    },
    execution: {
      runId,
      attempt,
      updatedAt: timestamp(updatedAt),
      status,
      phase,
      reasonCode,
      reasonDetailCode,
      failureKind: interrupted(status) ? s.failureKind : undefined,
      lastRepair,
      lastFinding: s.lastFinding,
      ciScopeHold: s.ciScopeHold,
      ciGrant: s.ciGrant,
      regressions: s.regressions,
      priorReview: s.priorReview,
      comparison: s.comparison,
      model: s.model,
      actors: actors(s.actors),
      escalation: transition(s.escalation, s.models, usage),
      authors: authors(s.authors),
      headHandoffs: headHandoffs(s.headHandoffs),
      queueAt: s.queueAt === undefined ? undefined : timestamp(s.queueAt),
      manualDevelopment: manualDevelopment && {
        source: manualDevelopment.source,
        runId: manualDevelopment.runId,
      },
      pending: s.pending && pending(s.pending),
    },
    evidence: {
      base,
      head,
      pullNumber,
      mergedSha,
      validated,
      formatProof: formatEvidence(s),
      reviewed,
      preview: preview && {
        head: preview.head,
        identityHash: preview.identity ? hash(preview.identity) : undefined,
        urlHash: preview.url ? hash(preview.url) : undefined,
        published: preview.published === undefined ? undefined : timestamp(preview.published),
        confirmed: preview.confirmed,
      },
    },
    interruptions: [],
    usage,
  };
}

function next(previous: Checkpoint | undefined, s: State): Checkpoint {
  const result: Checkpoint = { version: 3, ...project(s) };
  const { execution: e, request: r, approval: a, evidence: f } = result;
  if (previous) {
    const old = previous.execution;
    compatible(
      old.status !== 'completed' &&
        previous.request.scope === r.scope &&
        previous.request.plan === r.plan &&
        previous.request.parentOrder === r.parentOrder &&
        previous.approval.event === a.event &&
        previous.approval.policy === a.policy &&
        previous.approval.developer === a.developer &&
        previous.approval.models?.id === a.models?.id,
    );
    compatible(e.runId > old.runId || (e.runId === old.runId && e.attempt >= old.attempt));
    // Resolution needs a verified result. Ordinary progress saves cannot clear a reservation.
    compatible(!old.reservation);
    if (!s.preview && previous.evidence.head === f.head && previous.evidence.base === f.base)
      f.preview = previous.evidence.preview;
    e.receipts = old.receipts;
    e.abandoned = old.abandoned;
    if (old.pending) compatible(JSON.stringify(e.pending) === JSON.stringify(old.pending));
    if (old.escalation) compatible(JSON.stringify(old.escalation) === JSON.stringify(e.escalation));
    if (old.ciGrant) compatible(JSON.stringify(old.ciGrant) === JSON.stringify(e.ciGrant));
    if (old.manualDevelopment)
      compatible(
        old.manualDevelopment.source === e.manualDevelopment?.source &&
          old.manualDevelopment.runId === e.manualDevelopment.runId,
      );
    for (const [k, v] of Object.entries(previous.usage)) compatible(result.usage[k] >= v);
    for (const id of old.authors ?? []) compatible(e.authors?.includes(id));
    const history = old.headHandoffs ?? [];
    const recorded = e.headHandoffs ?? [];
    compatible(
      recorded.length >= history.length &&
        recorded.length <= history.length + 1 &&
        history.every((entry, i) => JSON.stringify(entry) === JSON.stringify(recorded[i])),
    );
    if (recorded.length > history.length) {
      const transfer = recorded.at(-1)!;
      const before = previous.evidence;
      compatible(
        interrupted(old.status) &&
          transfer.runId === e.runId &&
          transfer.head === f.head &&
          transfer.base === f.base &&
          transfer.pull === f.pullNumber &&
          transfer.pull === before.pullNumber &&
          transfer.from.head === before.head &&
          transfer.from.base === before.base &&
          transfer.from.validated === before.validated &&
          transfer.from.reviewed === before.reviewed &&
          f.validated === proof(transfer.base, transfer.head) &&
          f.reviewed === undefined &&
          result.usage.development_runs === (previous.usage.development_runs ?? 0) + 1,
      );
    }
    if (previous.evidence.mergedSha) compatible(previous.evidence.mergedSha === f.mergedSha);
    result.interruptions = previous.interruptions.slice();
    a.previous = previous.approval.previous;
  }
  // A failed wake-up is not a fresh interruption. A new active attempt must be
  // journaled before another stop can become evidence for a subsequent handover.
  if (interrupted(e.status) && (!previous || !interrupted(previous.execution.status))) {
    result.interruptions.push({
      runId: e.runId,
      attempt: e.attempt,
      status: e.status,
      reasonCode: e.reasonCode,
      at: e.updatedAt,
      pullNumber: f.pullNumber,
      base: f.base,
      head: f.head,
    });
  }
  if (e.status === 'completed')
    compatible(f.mergedSha && f.head && f.pullNumber && f.reviewed && !e.pending);
  return result;
}

function displayState(c: Checkpoint): State {
  const { request, approval, execution, evidence, usage } = c;
  const { reasonCode, reasonDetailCode } = execution;
  const reason =
    execution.reservation && reasonCode === 'operation_uncertain'
      ? '동작 결과를 확인하지 못했습니다. 예약과 사용량을 보존합니다. 예약 ID `' +
        execution.reservation.id +
        '`'
      : reasonCode === 'operation_abandoned'
        ? '담당자가 예약을 포기했습니다. 새 시도 전 권한과 사용량을 확인하세요.'
        : reasonCode === 'developer_blocked' || reasonCode === 'review_blocked'
          ? holdMessage(reasonCode, reasonDetailCode)
          : [limitMessage(reasonCode, execution.phase, c.limit), resultErrorMessage(c.resultError)]
              .filter(Boolean)
              .join(' · 교정하지 못한 응답 · ') ||
            (reasonCode ? fixedReasons[reasonCode] : undefined);
  const { preview, ...candidate } = evidence;
  return {
    version: 1,
    ...request,
    ...execution,
    ...candidate,
    policy: approval.policy,
    approval: approval.event,
    developer: approval.developer,
    models: approval.models,
    counts: usage,
    reason: [reason, editMessage(c.editDiagnostics)].filter(Boolean).join(' · ') || undefined,
  };
}

export function parseCheckpoint(body: string, repo: string, issue: number, key: string) {
  const prefix = '<!-- ' + repo.split('/')[1] + '-ai-state:';
  requireThat(body.split(prefix).length === 2, 'duplicate_state', '중복 상태 표식을 확인하세요.');
  const signed = readSigned(body, repo, issue, key);
  valid(signed);
  requireThat(signed.version === 3, 'checkpoint_legacy', '이전 기록은 수동으로 확인하세요.');
  const at = signed.execution.retryAt;
  valid(at === undefined || (Number.isSafeInteger(at) && at > 0 && at <= 8640000000000000));
  valid(signed.execution.refused === undefined || isSha(signed.execution.refused));
  const { previous, event } = signed.approval;
  if (previous !== undefined)
    valid(
      Array.isArray(previous) &&
        previous.every(
          (r, i) =>
            r &&
            Object.keys(r).length === 3 &&
            positive(r.event) &&
            positive(r.runId) &&
            positive(r.attempt) &&
            r.event < (previous[i + 1]?.event ?? event),
        ),
    );
  models(signed.approval.models);
  headHandoffs(signed.execution.headHandoffs);
  transition(signed.execution.escalation, signed.approval.models, signed.usage);
  return signed;
}

export class CheckpointJournal extends CommentStore {
  trace?: EngineTrace;
  #prior?: Checkpoint;
  #received?: string;

  // Only the live consumer can settle its response with the next decision.
  // Reloading the signed comment in another process cannot recreate this fact.
  received(c: Checkpoint) {
    return !!this.#received && this.#received === c.execution.reservation?.id;
  }

  async load() {
    return singleWriter(this.api.repo, this.issue, () => this.#read());
  }
  async #read() {
    const c = await this.find();
    if (!c) {
      compatible(!this.#prior);
      return;
    }
    const signed = parseCheckpoint(c.body, this.api.repo, this.issue, this.key);
    this.trace?.observe(signed);
    this.#prior = signed;
    this.id = c.id;
    this.node = c.node_id;
    this.last = c.body;
    return structuredClone(this.#prior);
  }
  #prepare(state: State, limits?: Policy['limits'], input?: LimitInput) {
    valid(state.repo === this.api.repo && positive(this.issue) && state.issue === this.issue);
    const prior = structuredClone(this.#prior);
    if (prior && this.received(prior)) {
      const e = prior.execution;
      (e.receipts ??= []).push(e.reservation!.id);
      delete e.reservation;
    }
    const record = next(prior, { ...state, updatedAt: new Date().toISOString() });
    record.limit = limitFacts(state, limits, input);
    if (record.execution.reasonCode === 'invalid_result' || record.limit) {
      record.resultError = resultError(input?.resultError);
      record.editDiagnostics = editDiagnostics(input?.editDiagnostics);
    }
    return record;
  }

  async save(state: State, limits?: Policy['limits'], input?: LimitInput) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const record = this.#prepare(state, limits, input);
      await this.#persist(record, limits);
      this.#received = undefined;
    });
  }

  async renewApproval(
    rt: Context & Pick<State, 'runId' | 'attempt'>,
    event: number,
    verify: (record: Checkpoint) => Promise<{ confirmedStop?: number } | false>,
  ) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const last = this.last;
      const c = await this.#read();
      if (!c || last !== this.last) return false;
      const { execution: e, approval: a } = c;
      compatible(
        awaitingFirstDevelopment(c) &&
          rt.config.repository === c.request.repo &&
          rt.policySHA === a.policy &&
          a.developer === 'codex' &&
          positive(event) &&
          event > a.event &&
          (rt.runId > e.runId || (rt.runId === e.runId && rt.attempt >= e.attempt)),
      );
      const approval = await verify(c);
      if (!approval) return false;
      (a.previous ??= []).push({ event: a.event, runId: e.runId, attempt: e.attempt });
      a.event = event;
      if (approval.confirmedStop) a.confirmedStop = approval.confirmedStop;
      e.runId = rt.runId;
      e.attempt = rt.attempt;
      e.updatedAt = new Date().toISOString();
      await this.#persist(c, rt.config.limits);
      return true;
    });
  }

  async defer(rt: Context, retryAt: number) {
    if (
      !this.#prior ||
      this.#prior.execution.status === 'completed' ||
      rt.policySHA !== this.#prior.approval.policy
    )
      return;
    await singleWriter(this.api.repo, this.issue, async () => {
      const c = this.#current(rt),
        e = c.execution;
      if (this.received(c)) {
        (e.receipts ??= []).push(e.reservation!.id);
        delete e.reservation;
      }
      e.retryAt = retryAt;
      e.updatedAt = new Date().toISOString();
      await this.#persist(c, rt.config.limits);
    });
  }

  #current(rt: Context) {
    const c = this.#prior;
    compatible(
      c?.version === 3 &&
        c.execution.status !== 'completed' &&
        rt.config.repository === c.request.repo &&
        rt.policySHA === c.approval.policy,
    );
    return structuredClone(c);
  }

  // The transport consumes streamed bodies after fetch resolves. Keep the
  // reservation through transport completion and account for usage before parsing.
  async beginModel(
    rt: Context,
    kind: 'develop' | 'review',
    sha: string,
    sequence: number,
    count = 1,
    state?: State,
  ) {
    return singleWriter(this.api.repo, this.issue, async () => {
      valid(
        count === 1 ||
          (count === 2 &&
            kind === 'review' &&
            this.#current(rt).approval.models?.profile === 'quality'),
      );
      const started = await this.#begin(rt, { kind, sha, sequence }, count, state);
      confirmed(started);
      this.#received = undefined;
      return started.id;
    });
  }
  async endModel(rt: Context, id: string, known: boolean, state: State) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const c = this.#current(rt);
      const e = c.execution;
      confirmed(!e.pending && e.reservation?.id === id);
      if (!known) {
        await this.#hold(rt);
        confirmed(false);
      }
      const snapshot = project({ ...state, updatedAt: e.updatedAt });
      for (const [k, v] of Object.entries(c.usage)) compatible(snapshot.usage[k] >= v);
      c.usage = snapshot.usage;
      e.model = snapshot.execution.model;
      e.actors = snapshot.execution.actors;
      e.authors = snapshot.execution.authors;
      e.updatedAt = new Date().toISOString();
      await this.#persist(c, rt.config.limits);
      this.#received = id;
    });
  }
  async #begin(rt: Context, op: Operation, count = 1, state?: State) {
    const current = this.#current(rt);
    const c = state ? this.#prepare(state, rt.config.limits) : current;
    const e = c.execution,
      f = c.evidence;
    const reservation = identify(c, op);
    const { limits } = rt.config;
    confirmed(!e.pending && !e.reservation);
    if (e.receipts?.includes(reservation.id) || e.abandoned?.includes(reservation.id)) return;
    compatible(!interrupted(e.status) && !['queued', 'waiting_dependency'].includes(e.status));
    const model = op.kind === 'develop' || op.kind === 'review';
    valid(op.kind === 'push' ? op.previous === (f.head ?? null) : op.sha === (f.head ?? f.base));
    if (op.kind === 'pr') valid(f.head && !f.pullNumber);
    if (op.kind === 'merge' || op.kind === 'ready')
      valid(f.reviewed && f.reviewed === f.validated && !e.reasonCode);
    if (op.kind === 'ready' || op.kind === 'merge' || op.kind === 'close')
      valid(f.pullNumber && f.head);
    if (op.kind === 'close') valid(f.mergedSha);
    else valid(!f.mergedSha);
    if (!model) e.pending = pending(op);
    charge(
      displayState(c),
      model ? 'requests' : 'write_' + op.kind,
      model ? limits.requests : limits.attempts,
    );
    if (count === 2) charge(displayState(c), 'requests', limits.requests);
    e.reservation = reservation;
    e.updatedAt = new Date().toISOString();
    await this.#persist(c, limits);
    return { model, id: reservation.id };
  }

  async perform<T>(
    rt: Context,
    op: Operation,
    run: () => Promise<T>,
    preflight?: () => Promise<boolean>,
    // state joins the reservation. settled joins the confirmation of the write.
    record?: { state?: State; settled?: State },
  ) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const started = await this.#begin(rt, op, 1, record?.state);
      if (!started) return { status: 'duplicate' } as const;
      const { model } = started;
      // Cancellation is only possible before the transport is entered.
      let rate: RateLimitError | undefined;
      const cancel = async () => {
        const c = this.#current(rt);
        (c.execution.abandoned ??= []).push(started.id);
        delete c.execution.reservation;
        delete c.execution.pending;
        if (rate) c.execution.retryAt = rate.retryAt;
        c.execution.updatedAt = new Date().toISOString();
        await this.#persist(c, rt.config.limits);
      };
      if (
        preflight &&
        !(await preflight().catch((error) => {
          if (error instanceof RateLimitError) rate = error;
          return false;
        }))
      ) {
        await cancel();
        if (rate) throw rate;
        return { status: 'cancelled' } as const;
      }
      let value: T | undefined;
      if (model) {
        try {
          value = await run();
        } catch {
          await this.#hold(rt);
          confirmed(false);
        }
      } else {
        try {
          await run();
        } catch (error) {
          if (error instanceof RateLimitError) {
            rate = error;
            const c = this.#current(rt);
            const unapplied = await unconditional(() =>
              verifyUnapplied(this.api, rt.config, c),
            ).then(
              () => true,
              async (err) => {
                if (!(err instanceof RateLimitError)) return false;
                const last = err.retryAt > error.retryAt ? err : error;
                // GitHub refused this write, but its absence cannot be read yet.
                if (error.refused) {
                  c.execution.refused = started.id;
                  c.execution.retryAt = last.retryAt;
                  c.execution.updatedAt = new Date().toISOString();
                  await this.#persist(c, rt.config.limits);
                }
                throw last;
              },
            );
            if (unapplied) {
              await cancel();
              throw error;
            }
          }
          /* GitHub may have applied the write. */
        }
      }
      await this.#finish(rt, record?.settled);
      return { status: 'confirmed', value } as const;
    });
  }

  async recover(rt: Context) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const c = this.#current(rt);
      const e = c.execution;
      if (!e.pending && e.reservation) await this.#hold(rt);
      // A recorded refusal still needs live evidence that nothing was applied.
      if (e.pending && e.refused && e.refused === e.reservation?.id) {
        const unapplied = await unconditional(() => verifyUnapplied(this.api, rt.config, c)).then(
          () => true,
          (error) => {
            if (error instanceof RateLimitError) throw error;
            return false;
          },
        );
        if (unapplied) {
          (e.abandoned ??= []).push(e.refused);
          delete e.reservation;
          delete e.pending;
          delete e.refused;
          e.updatedAt = new Date().toISOString();
          await this.#persist(c, rt.config.limits);
          return;
        }
      }
      confirmed(e.pending);
      await this.#finish(rt);
    });
  }

  async #hold(rt: Context) {
    const c = this.#current(rt);
    const e = c.execution;
    if (!e.reservation || e.reasonCode === 'operation_uncertain') return;
    e.status = 'needs_human';
    e.reasonCode = 'operation_uncertain';
    delete e.reasonDetailCode;
    e.updatedAt = new Date().toISOString();
    await this.#persist(c, rt.config.limits);
  }

  // Only a trusted dispatch actor can retire an exact unresolved attempt.
  // Retirement does not grant a new attempt or establish a successful result.
  async abandon(rt: Context, id: string, actor: string) {
    return singleWriter(this.api.repo, this.issue, async () => {
      const c = this.#current(rt);
      const e = c.execution;
      confirmed(
        e.reservation &&
          e.reservation.id === id &&
          e.reasonCode === 'operation_uncertain' &&
          actor &&
          (await this.api.writer(actor)),
      );
      await unconditional(() => verifyUnapplied(this.api, rt.config, c));
      (e.abandoned ??= []).push(id);
      delete e.reservation;
      delete e.pending;
      delete e.refused;
      e.reasonCode = 'operation_abandoned';
      e.updatedAt = new Date().toISOString();
      c.interruptions.push({
        runId: e.runId,
        attempt: e.attempt,
        at: e.updatedAt,
        status: e.status,
        reasonCode: e.reasonCode,
        pullNumber: c.evidence.pullNumber,
        base: c.evidence.base,
        head: c.evidence.head,
      });
      await this.#persist(c, rt.config.limits);
    });
  }

  async #finish(rt: Context, settled?: State) {
    let c = this.#current(rt);
    const e = c.execution;
    if (e.pending) {
      try {
        await unconditional(() => reconcileWrite(this.api, rt.config, c));
      } catch (error) {
        if (error instanceof RateLimitError) throw error;
        await this.#hold(rt);
        throw error;
      }
      if (e.reasonCode === 'operation_uncertain') {
        e.status = c.evidence.mergedSha ? 'merged' : 'developing';
        delete e.reasonCode;
      }
    }
    if (e.reservation) (e.receipts ??= []).push(e.reservation.id);
    delete e.pending;
    delete e.reservation;
    delete e.refused;
    e.updatedAt = new Date().toISOString();
    if (settled) {
      const { head, base, pullNumber } = c.evidence;
      compatible(
        head === settled.head && base === settled.base && pullNumber === settled.pullNumber,
      );
      c = next(c, { ...settled, pending: undefined, updatedAt: e.updatedAt });
      c.limit = limitFacts(settled, rt.config.limits);
    }
    await this.#persist(c, rt.config.limits);
  }

  async publishPreview(
    state: State,
    limits: Policy['limits'],
    item: { identity: string; url: string },
  ) {
    return singleWriter(this.api.repo, this.issue, async () => {
      valid(
        state.repo === this.api.repo &&
          state.issue === this.issue &&
          state.head &&
          this.#prior?.version === 3,
      );
      const preview = { ...item, head: state.head, published: new Date().toISOString() };
      const record = next(this.#prior, { ...state, preview, updatedAt: preview.published });
      await this.#persist(record, limits, preview);
    });
  }
  async #persist(record: Checkpoint, limits?: Policy['limits'], preview?: State['preview']) {
    if (this.trace)
      record.versions = this.trace.project(this.#prior, interrupted(record.execution.status));
    else if (this.#prior?.versions) record.versions = this.#prior.versions;
    // Repeated observations must not move the checkpoint clock or trigger another PATCH.
    if (this.#prior) {
      const unchangedTime = {
        ...record,
        execution: { ...record.execution, updatedAt: this.#prior.execution.updatedAt },
      };
      if (JSON.stringify(unchangedTime) === JSON.stringify(this.#prior))
        record.execution.updatedAt = this.#prior.execution.updatedAt;
    }
    const previous = this.last;
    const state = { ...displayState(record), preview };
    await this.publish(() => {
      const body = signedComment(state, this.key, limits, record);
      requireThat(
        body.length <= 65536,
        'checkpoint_size',
        '증빙을 보존할 수 있는 댓글 크기를 초과했습니다.',
      );
      return body;
    });
    this.trace?.observe(record);
    this.#prior = record;
    stored(this.api, state, this.key, previous, this.last!);
  }
}
