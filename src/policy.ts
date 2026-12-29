import type { ReasonDetailCode } from './model/hold.ts';
import type { Actor, AppliedProfile, Step } from './model/profile.ts';
import { createHash } from 'node:crypto';
import { isAbsolute, matchesGlob } from 'node:path';

import { Halt } from './halt.mjs';
export { Halt };
export function requireThat(ok: unknown, code: string, message: string): asserts ok {
  if (!ok) throw new Halt(code, message);
}

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const isSha = (v: unknown): v is string =>
  typeof v === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
export const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
export function safePath(p: string) {
  return (
    typeof p === 'string' &&
    !!p &&
    !isAbsolute(p) &&
    !/[\\:\x00-\x1f\x7f]/.test(p) &&
    p.split('/').every((s) => !!s && s !== '.' && s !== '..' && !/^\.git$/i.test(s))
  );
}
export type Agent = 'claude' | 'codex';
export const other = (a: Agent): Agent => (a === 'codex' ? 'claude' : 'codex');
export type Stage = { name: string; command: string; timeoutSeconds: number };
export const publisherEvents = ['workflow_run', 'repository_dispatch', 'issues'] as const;
export type PreviewPublisher = { workflow: string; projectId: string };
export interface Policy {
  version: 2;
  repository: string;
  base: string;
  preview?:
    | { artifact: string }
    | { environment: string; host: string }
    | {
        environment: string;
        vercel: { project: string; scope: string; publisher?: PreviewPublisher };
      };
  modelProfile?: 'legacy' | 'balanced' | 'fast' | 'quality' | 'adaptive';
  dependencies?: { body?: boolean; githubCompletion?: boolean; previousBases?: string[] };
  edits?: {
    extensions?: string[];
    existingOnly?: string[];
    patterns?: Record<string, string[]>;
    extraFiles?: string[];
    excludeHidden?: boolean;
    excludePatterns?: string[];
    strictNames?: boolean;
    maxPathLength?: number;
  };
  allow: string[];
  protect: string[];
  reviewReadOnly?: string[];
  developmentReadOnly?: string[];
  boundaryChecks?: boolean;
  boundaryRuntime?: { modules: string; import?: string; files?: string[] };
  image: string;
  format: Stage;
  checks: Stage[];
  ci: { workflow: string; jobs: string[] };

  sequential: boolean;
  limits: {
    turns: number;
    reviewTurns: number;
    outputTokens: number;
    inputBytes: number;
    edits: number;
    idleTimeout: number;
    requestTimeout: number;
    requests: number;
    repairs: number;
    progressRepairs?: number;
    stageRepairs: number;
    refreshes: number;
    attempts: number;
    minutes: number;
  };
}
const validList = (xs: unknown, min = 1): xs is string[] =>
  Array.isArray(xs) &&
  xs.length >= min &&
  xs.every((x) => typeof x === 'string' && x.trim().length > 0 && !/[\r\n]/.test(x)) &&
  new Set(xs).size === xs.length;
export const stageNamePattern = /^[a-z][a-z0-9_-]*$/;
function stage(s: Stage) {
  return (
    s &&
    typeof s.name === 'string' &&
    stageNamePattern.test(s.name) &&
    typeof s.command === 'string' &&
    !!s.command.trim() &&
    positive(s.timeoutSeconds) &&
    s.timeoutSeconds <= 3600
  );
}
function validSlug(value: unknown) {
  return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value);
}

function validPublisher(p?: PreviewPublisher) {
  return (
    p &&
    Object.keys(p).length === 2 &&
    typeof p.workflow === 'string' &&
    /^[a-zA-Z0-9_-]+[.]ya?ml$/.test(p.workflow) &&
    typeof p.projectId === 'string' &&
    /^prj_[a-zA-Z0-9]+$/.test(p.projectId)
  );
}

export function parsePolicy(raw: string): Policy {
  const c: Policy = JSON.parse(raw);

  requireThat(c?.version === 2, 'policy_version', '설정 형식 version: 2를 확인하세요.');
  requireThat(
    /^[\w.-]+\/[\w.-]+$/.test(c.repository) &&
      typeof c.base === 'string' &&
      /^[a-zA-Z0-9][\w./-]*$/.test(c.base) &&
      safePath(c.base),
    'target',
    '저장소와 기준 브랜치를 지정하세요.',
  );
  requireThat(
    !Object.hasOwn(c, 'developer') &&
      !Object.hasOwn(c, 'merge') &&
      typeof c.sequential === 'boolean',
    'policy',
    '개발자·머지·순차 처리 설정을 확인하세요.',
  );
  requireThat(
    c.modelProfile === undefined ||
      ['legacy', 'balanced', 'fast', 'quality', 'adaptive'].includes(c.modelProfile),
    'model_profile',
    'modelProfile에는 legacy, balanced, fast, quality 또는 adaptive를 지정하세요.',
  );
  const deps = c.dependencies;
  if (deps !== undefined)
    requireThat(
      deps &&
        typeof deps === 'object' &&
        !Array.isArray(deps) &&
        Object.keys(deps).every((k) => ['body', 'githubCompletion', 'previousBases'].includes(k)) &&
        [deps.body, deps.githubCompletion].every(
          (v) => v === undefined || typeof v === 'boolean',
        ) &&
        (deps.previousBases === undefined ||
          (validList(deps.previousBases) &&
            deps.previousBases.every((v) => safePath(v) && /^[a-zA-Z0-9][\w./-]*$/.test(v)))),
      'dependency_config',
      '선행 작업 설정을 확인하세요.',
    );
  const e = c.edits;
  if (e !== undefined)
    requireThat(
      e &&
        typeof e === 'object' &&
        !Array.isArray(e) &&
        Object.keys(e).every((k) =>
          [
            'extensions',
            'existingOnly',
            'patterns',
            'extraFiles',
            'excludeHidden',
            'excludePatterns',
            'strictNames',
            'maxPathLength',
          ].includes(k),
        ) &&
        [e.excludeHidden, e.strictNames].every((v) => v === undefined || typeof v === 'boolean') &&
        (e.maxPathLength === undefined || positive(e.maxPathLength)) &&
        (e.existingOnly === undefined ||
          (validList(e.existingOnly) && e.existingOnly.every(directory))) &&
        (e.patterns === undefined ||
          (e.patterns &&
            typeof e.patterns === 'object' &&
            !Array.isArray(e.patterns) &&
            Object.keys(e.patterns).length > 0 &&
            Object.keys(e.patterns).every(
              (dir, _, dirs) => !dirs.some((other) => other !== dir && dir.startsWith(other)),
            ) &&
            Object.entries(e.patterns).every(
              ([dir, patterns]) =>
                directory(dir) &&
                validList(patterns) &&
                patterns.every((x: string) => /^[a-zA-Z0-9_.*-]+$/.test(x) && !x.includes('**')),
            ))) &&
        (e.extensions === undefined ||
          (validList(e.extensions) && e.extensions.every((x) => /^\.[a-zA-Z0-9]+$/.test(x)))) &&
        (e.extraFiles === undefined ||
          (e.extensions && validList(e.extraFiles) && e.extraFiles.every(safePath))) &&
        (e.excludePatterns === undefined ||
          (validList(e.excludePatterns) &&
            e.excludePatterns.every((x) => /^[a-zA-Z0-9_.*-]+$/.test(x) && !x.includes('**')))),
      'edit_config',
      '편집 범위 설정을 확인하세요.',
    );
  const p = c.preview;
  if (p !== undefined)
    requireThat(
      p &&
        typeof p === 'object' &&
        ('artifact' in p
          ? Object.keys(p).length === 1 &&
            typeof p.artifact === 'string' &&
            /^[a-zA-Z0-9_.-]+$/.test(p.artifact)
          : Object.keys(p).length === 2 &&
            typeof p.environment === 'string' &&
            !!p.environment.trim() &&
            ('vercel' in p
              ? p.vercel &&
                typeof p.vercel === 'object' &&
                ('publisher' in p.vercel
                  ? Object.keys(p.vercel).length === 3 && validPublisher(p.vercel.publisher)
                  : Object.keys(p.vercel).length === 2) &&
                validSlug(p.vercel.project) &&
                validSlug(p.vercel.scope) &&
                // DNS label includes two separators and the nine-character build ID.
                p.vercel.project.length + p.vercel.scope.length + 2 + 9 <= 63
              : typeof p.host === 'string' &&
                p.host !== 'vercel.app' &&
                /^[a-z0-9-]+(?:[.][a-z0-9-]+)+$/.test(p.host))),
      'preview_config',
      '산출물 이름 또는 배포 환경과 호스트를 확인하세요.',
    );
  requireThat(
    validList(c.allow) &&
      validList(c.protect, 0) &&
      [...c.allow, ...c.protect].every((x) => safePath(x.replace(/\/$/, ''))),
    'paths',
    '허용·보호 경로를 확인하세요.',
  );
  requireThat(
    c.boundaryChecks === undefined || typeof c.boundaryChecks === 'boolean',
    'boundary_checks',
    'boundaryChecks에는 true 또는 false를 지정하세요.',
  );
  const runtime = c.boundaryRuntime;
  // The approved policy alone names the dependency directory, the preloaded package and the
  // project files. Each value is later placed in a fixed command, so its characters are restricted.
  requireThat(
    runtime === undefined ||
      (!!runtime &&
        typeof runtime === 'object' &&
        !Array.isArray(runtime) &&
        Object.keys(runtime).every((k) => ['modules', 'import', 'files'].includes(k)) &&
        typeof runtime.modules === 'string' &&
        runtime.modules.length <= 200 &&
        /^(\/[A-Za-z0-9_][A-Za-z0-9._-]*)+\/node_modules$/.test(runtime.modules) &&
        (runtime.import === undefined ||
          (typeof runtime.import === 'string' &&
            runtime.import.length <= 100 &&
            /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/.test(
              runtime.import,
            ))) &&
        (runtime.files === undefined ||
          (validList(runtime.files, 0) &&
            runtime.files.length <= 20 &&
            runtime.files.every(
              (p: string) =>
                safeSource(p) &&
                !/[*?]/.test(p) &&
                !p.startsWith('.probe.') &&
                // A file the model may edit could redirect the loader or an alias.
                !!editDenial(p, c),
            )))),
    'boundary_runtime',
    'boundaryRuntime의 modules, import, files를 확인하세요.',
  );
  requireThat(
    c.reviewReadOnly === undefined ||
      (validList(c.reviewReadOnly, 0) &&
        c.reviewReadOnly.every((p) => exactSource(p) && c.protect.some(matchesPath(p)))),
    'review_read_only',
    '리뷰 전용 파일은 내장 보호 대상이 아닌 protect 아래의 정확한 경로로 지정하세요.',
  );
  // Reading must never overlap writing: a registered path has to be outside the editable set.
  requireThat(
    c.developmentReadOnly === undefined ||
      (validList(c.developmentReadOnly, 0) &&
        c.developmentReadOnly.length <= 32 &&
        c.developmentReadOnly.every(
          (p) => exactSource(p) && !allowed(p, { ...c, developmentReadOnly: undefined }),
        )),
    'development_read_only',
    '개발 조회 전용 파일은 내장 보호 대상이 아니고 편집할 수 없는 정확한 경로로 32개까지 지정하세요.',
  );
  requireThat(
    typeof c.image === 'string' &&
      /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(c.image) &&
      stage(c.format) &&
      Array.isArray(c.checks) &&
      c.checks.length &&
      c.checks.every(stage) &&
      validList([c.format, ...c.checks].map((x) => x.name)),
    'validation_missing',
    '고정 이미지, 포맷, 게시 전 필수 검사를 모두 지정하세요.',
  );
  requireThat(
    c.ci &&
      typeof c.ci.workflow === 'string' &&
      /^[\w-]+\.ya?ml$/.test(c.ci.workflow) &&
      validList(c.ci.jobs),
    'required_ci',
    '필수 CI 워크플로와 Job을 지정하세요.',
  );
  const fields: (keyof Policy['limits'])[] = [
    'turns',
    'reviewTurns',
    'outputTokens',
    'inputBytes',
    'edits',
    'idleTimeout',
    'requestTimeout',
    'requests',
    'repairs',
    'stageRepairs',
    'refreshes',
    'attempts',
    'minutes',
  ];
  requireThat(
    c.limits &&
      [undefined, 0, 1, 2].includes(c.limits.progressRepairs) &&
      fields.every((k) => positive(c.limits[k])) &&
      c.limits.minutes <= 85 &&
      c.limits.idleTimeout <= c.limits.requestTimeout &&
      c.limits.requestTimeout <= 2_147_483_647,
    'budget',
    '실행 및 복구 한도를 확인하세요.',
  );
  return c;
}

function directory(value: string) {
  return value.endsWith('/') && safePath(value.slice(0, -1));
}
export function existingOnly(p: string, c: Policy) {
  return c.edits?.existingOnly?.some((dir) => p.startsWith(dir)) ?? false;
}
function withinEditRules(p: string, e: Policy['edits']) {
  if (!e) return true;
  for (const [dir, patterns] of Object.entries(e.patterns ?? {})) {
    if (p.startsWith(dir) && !patterns.some((pattern) => matchesGlob(p.slice(dir.length), pattern)))
      return false;
  }
  if (e.maxPathLength && p.length > e.maxPathLength) return false;
  if (e.extensions && !e.extensions.some((x) => p.endsWith(x)) && !e.extraFiles?.includes(p))
    return false;
  return p
    .split('/')
    .every(
      (part) =>
        !(e.excludeHidden && part.startsWith('.')) &&
        (!e.strictNames || /^[\p{L}\p{N}_.-]+$/u.test(part)) &&
        !e.excludePatterns?.some((pattern) =>
          matchesGlob(part.toLowerCase(), pattern.toLowerCase()),
        ),
    );
}

function matchesPath(p: string) {
  return (v: string) => (v.endsWith('/') ? p.startsWith(v) : p === v);
}
function safeSource(p: string) {
  return (
    safePath(p) &&
    !/(^|\/)(?:\.github|\.git[^/]*|\.env[^/]*|\.ssh|\.aws|\.npmrc|\.netrc|\.yarnrc[^/]*|node_modules|AGENTS\.md|[^/]*\.(?:key|pem|p12|pfx))($|\/)/i.test(
      p,
    )
  );
}
// An exact file outside the built-in protection, without wildcards or credential-like names.
function exactSource(p: string) {
  return (
    safeSource(p) &&
    !/[*?]/.test(p) &&
    !/(^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|(?:secrets?|credentials)\.(?:json|ya?ml|toml))$/i.test(
      p,
    )
  );
}
function editDenial(p: string, c: Policy) {
  const matches = matchesPath(p);
  if (!safeSource(p)) return '안전 경로';
  if (c.developmentReadOnly?.includes(p)) return '읽기 전용 목록(developmentReadOnly)';
  if (c.protect.some(matches)) return '보호 목록(protect)';
  if (!c.allow.some(matches)) return '허용 목록(allow)';
  if (!withinEditRules(p, c.edits)) return '파일 편집 제한(edits)';
}
export function allowed(p: string, c: Policy) {
  return !editDenial(p, c);
}
export function requireEditable(p: string, c: Policy) {
  const rule = editDenial(p, c);
  if (!rule) return;
  // Only echo fixed, publicly documented filenames explicitly protected by policy.
  const target =
    c.protect.includes(p) &&
    ['AGENTS.md', 'package.json', 'package-lock.json', '.github/ai-development.json'].includes(p)
      ? '`' + p + '`'
      : '파일';
  throw new Halt(
    'protected_path',
    '엔진이 ' + rule + ' 규칙에 따라 ' + target + ' 편집을 차단했습니다.',
  );
}

export type Status =
  | 'queued'
  | 'waiting_dependency'
  | 'developing'
  | 'reviewing'
  | 'waiting_ci'
  | 'waiting_merge'
  | 'recovering_base'
  | 'needs_human'
  | 'failed'
  | 'stopped'
  | 'merged'
  | 'completed'
  | 'ci_failed';
export type Intent =
  | { kind: 'push'; sha: string; previous: string | null; base: string }
  | { kind: 'pr' | 'ready' | 'merge' | 'close'; sha: string };
export interface State {
  version: 1;
  repo: string;
  issue: number;
  policy: string;
  scope: string;
  approval: number;
  confirmedStop?: number;
  runId: number;
  attempt: number;
  updatedAt: string;
  status: Status;
  phase: string;
  reasonCode?: string;
  reasonDetailCode?: ReasonDetailCode;
  // Why a boundary check ended without a verdict: one of the fixed codes, never free text.
  boundaryHold?: string;
  reason?: string;
  developer: Agent;
  model?: string;
  models?: AppliedProfile;
  escalation?: import('./model/profile.ts').Escalation;
  actors?: Partial<Record<Step, Actor>>;
  authors?: string[];
  base?: string;
  head?: string;
  validated?: string;
  formatProof?: { scope: string; run: import('./format-proof.ts').FormatRun };
  reviewed?: string;
  pullNumber?: number;
  mergedSha?: string;
  pending?: Intent;
  title?: string;
  summary?: string;
  counts: Record<string, number>;
  lastFinding?: string;
  ciScopeHold?: string;
  ciGrant?: ReturnType<typeof import('./repair-context.ts').grant>;
  boundaryProof?: { head: string; base: string; checks: number; failures: number; covered: number };
  regressions?: string;
  priorReview?: string;
  comparison?: {
    states: ('partial' | 'open' | 'absent' | 'resolved')[];
    remaining: number;
    absent: number;
    added: number;
    repeated: boolean;
  };
  failureKind?: 'environment' | 'timeout' | 'validation' | 'model_step' | 'unknown';
  lastRepair?: {
    phase: string;
    reason: string;
    result: 'pending' | 'passed' | 'failed' | 'repeated' | 'interrupted';
  };
  // Display only. Never evidence for approval, resumption, or merge.
  reviewReport?: {
    structuredHolds?: true;
    proof: string;
    pr: number;
    body: string;
    brief: string;
    history: string[];
  };
  plan?: string;
  queueAt?: string;
  preview?: {
    head: string;
    url?: string;
    published?: string;
    identity?: string;
    confirmed?: number;
  };
  parentOrder?: string;
  confirmedOrder?: string;
  manualDevelopment?: { source: string; runId: number };
  lastNote?: { runId: number; digest: string };
}
export const proof = (base: string, head: string) => base + ':' + head;
export function canRetryReview(s: State & { abandoned?: string[] }, limits: Policy['limits']) {
  return Boolean(
    s.head &&
    requestsLeft(s, limits) >= reviewRequests(s.models) &&
    s.base &&
    s.pullNumber &&
    s.validated === proof(s.base, s.head) &&
    s.reviewed !== s.validated &&
    s.counts.development_runs === limits.attempts &&
    s.status === 'needs_human' &&
    // An unpublished candidate cannot authorize another review of the old HEAD.
    (s.reasonCode === 'review_blocked' ||
      s.reasonCode === 'boundary_unverified' ||
      (s.reasonCode === 'operation_abandoned' && s.phase === 'review' && !!s.abandoned?.length) ||
      (s.reasonCode === 'budget_exhausted' &&
        !['development', 'ci_repair', 'revision', 'validation'].includes(s.phase))),
  );
}
export function canExtendDevelopment(s: State, limits: Policy['limits']) {
  return (
    ['needs_human', 'failed'].includes(s.status) &&
    !s.head &&
    !s.pullNumber &&
    !s.pending &&
    !s.manualDevelopment &&
    !s.counts.manual_development &&
    s.counts.development_runs === limits.attempts &&
    requestsLeft(s, limits) >= requiredRepairRequests(s.models)
  );
}
const budgetLabels: Record<string, string> = {
  requests: '모델 요청',
  development_runs: '기본 개발 실행',
  repairs: '전체 보완',
  progress_repairs: '진전 추가 보완',
  progress_unconfirmed: '이전 차단 해결·신규 결함 근거 부족',
  ci: 'CI 보완',
  base_refresh: '기준 갱신',
  manual_ci: 'CI 보완 추가 승인',
  manual_review: '독립 리뷰 재요청',
  manual_development: '추가 개발 승인',
  anchor: '편집 위치 보완',
};
// Stage names come from the project's configuration. Keep them out of markup.
const stageName = (key: string) =>
  key
    .slice('check_'.length)
    .replace(/[^\p{L}\p{N} ._-]/gu, '')
    .slice(0, 40);
export const budgetLabel = (key: string) =>
  budgetLabels[key] ??
  (key.startsWith('check_')
    ? '단계별 보완(' + stageName(key) + ')'
    : key.startsWith('write_')
      ? '쓰기 재시도'
      : '누적 횟수');
// The run log gets a fixed category instead of a project-defined stage name.
const budgetKind = (key: string) =>
  key in budgetLabels && key !== 'anchor'
    ? key
    : key.startsWith('check_') || key === 'anchor'
      ? 'stage_repairs'
      : key.startsWith('write_')
        ? 'writes'
        : 'other';
const used = (s: State, key: string) => s.counts[key] ?? 0;
const within = (n: number, max: number) => Number.isSafeInteger(n) && n >= 0 && n < max;
const usage = (s: State, key: string, max: number) =>
  budgetLabel(key) + ' ' + used(s, key) + '/' + max + '회';
const countsOnly = ' 횟수 한도이며 토큰·비용 한도가 아닙니다.';
function exhausted(s: State, key: string, max: number, message: string) {
  const n = used(s, key);
  return Object.assign(new Halt('budget_exhausted', message), {
    budget: budgetKind(key),
    limit: max,
    size: Number.isSafeInteger(n) && n >= 0 ? n : undefined,
  });
}
export function charge(s: State, key: string, max: number) {
  const n = used(s, key);
  if (!within(n, max))
    throw exhausted(
      s,
      key,
      max,
      usage(s, key, max) +
        '를 모두 사용했습니다(잔여 0회)' +
        (s.phase ? ' · 단계 ' + s.phase : '') +
        '.' +
        countsOnly,
    );
  s.counts[key] = n + 1;
}
// One repair needs its own model request and the independent review that must follow it.
export const reviewRequests = (models?: AppliedProfile) => (models?.profile === 'quality' ? 2 : 1);
export const requiredRepairRequests = (models?: AppliedProfile) => 1 + reviewRequests(models);
// Legacy callers have one reviewer.
export const repairRequests = requiredRepairRequests();
export const requestsLeft = (s: State, limits: Policy['limits']) =>
  Math.max(0, limits.requests - used(s, 'requests'));
// A development result still needs an independent review. The review can use the last call.
export function modelTurnsLeft(s: State, limits: Policy['limits'], role: string) {
  return Math.max(0, requestsLeft(s, limits) - (role === 'review' ? 0 : reviewRequests(s.models)));
}

// Retry attempts reuse the original request body. If it permits tools, allow room for
// a subsequent submission too, even when the previous attempt got an HTTP rejection.
export function requireModelBudget(
  s: State,
  limits: Policy['limits'],
  role: string,
  tools: boolean,
  minimum = tools ? 2 : 1,
) {
  const remaining = modelTurnsLeft(s, limits, role);
  if (remaining >= minimum) return;
  throw exhausted(
    s,
    'requests',
    limits.requests,
    usage(s, 'requests', limits.requests) +
      ' 사용(잔여 ' +
      requestsLeft(s, limits) +
      '회). ' +
      (tools ? '도구 사용 요청과 그 뒤의 ' : '') +
      (role === 'review' ? '최종 리뷰 판정' : '최종 제출 및 필수 독립 리뷰') +
      '에 필요한 요청이 부족해 전송하지 않았습니다.' +
      countsOnly,
  );
}

// Old checkpoints charged anchors to both counters. Preserve those charges on resume.
function repairLedger(counts: State['counts']) {
  const total = counts.repairs ?? 0;
  const anchors = counts.anchor ?? 0;
  const excluded = counts.stage_only_anchor ?? 0;
  const legacy = anchors - excluded;
  const entries = Object.entries(counts)
    .filter(([k, n]) => n > 0 && k.startsWith('check_'))
    .sort(([a], [b]) => a.localeCompare(b));
  const local = entries.reduce((n, [, v]) => n + v, 0);
  const review = total - local - legacy - (counts.ci ?? 0);
  const known =
    !counts.unknown_repairs &&
    legacy >= 0 &&
    review >= 0 &&
    (counts.review_repairs !== undefined
      ? counts.review_repairs === review
      : local + legacy + (counts.ci ?? 0) > 0 || total === 0);
  return { entries, total, local, review, known, anchors, legacy, excluded };
}
export function repairSummary(counts: State['counts'], limits?: Policy['limits']) {
  const { entries, total, local, review, known, anchors, legacy, excluded } = repairLedger(counts);
  const stage = entries.reduce((max, [, n]) => Math.max(max, n), anchors);
  const byStage = entries.map(([k, v]) => stageName(k) + ' ' + v + '회').join(', ');
  const anchorDetails = known
    ? [legacy && '기존 전체 차감 ' + legacy + '회', excluded && '전체 제외 ' + excluded + '회']
        .filter(Boolean)
        .join(', ')
    : '차감 미확인';
  return (
    '전체 보완 ' +
    total +
    (limits ? '/' + (limits.repairs + (limits.progressRepairs ?? 0)) : '') +
    '회' +
    (limits?.progressRepairs || counts.progress_repairs
      ? ' (기본 ' +
        (total - (counts.progress_repairs ?? 0)) +
        '/' +
        (limits?.repairs ?? '?') +
        '회 · 진전 추가 ' +
        (counts.progress_repairs ?? 0) +
        '/' +
        (limits?.progressRepairs ?? 0) +
        '회)'
      : '') +
    (counts.ci ? ' · CI 보완 ' + counts.ci + '/' + (limits?.stageRepairs ?? '?') + '회' : '') +
    (limits && stage ? ' · 단계별 보완 최대 ' + stage + '/' + limits.stageRepairs + '회' : '') +
    ' · 리뷰 반영 ' +
    (known ? review + '회' : '미확인') +
    ' · 로컬 검사 보완 ' +
    (known ? local + '회' : '미확인') +
    (byStage ? ' (' + byStage + ')' : '') +
    (anchors ? ' · 편집 위치 anchor ' + anchors + '회 (' + anchorDetails + ')' : '') +
    ' · 수동 CI 보완 ' +
    (counts.manual_ci ?? 0) +
    '/1회 (별도)' +
    (counts.boundary_checks || counts.boundary_evidence
      ? ' · 경계 검사 ' +
        (counts.boundary_checks ?? 0) +
        '회 / 실패 ' +
        (counts.boundary_failures ?? 0) +
        '회 / ' +
        (counts.boundary_unsupported ? '실행 불가 ' + counts.boundary_unsupported + '회 / ' : '') +
        (counts.boundary_environment ? '환경 장애 ' + counts.boundary_environment + '회 / ' : '') +
        (counts.boundary_unclear ? '판단 보류 ' + counts.boundary_unclear + '건 / ' : '') +
        (counts.boundary_project ? '프로젝트 환경 ' + counts.boundary_project + '회 / ' : '') +
        (counts.boundary_evidence
          ? '기존 테스트 실행 ' +
            counts.boundary_evidence +
            '회(인정 ' +
            (counts.boundary_covered ?? 0) +
            '건) / '
          : '') +
        counts.boundary_ms +
        'ms / 추가 모델 호출 0회'
      : '') +
    (counts.manual_ci_scope ? ' · 범위 보류 후 명시 승인 1/1회' : '')
  );
}

// Check every counter before charging any, so a refused repair leaves all of them unchanged.
export function chargeRepair(s: State, limits: Policy['limits'], stage?: string, progress = false) {
  const items: [string, number][] = [];
  if (stage) items.push([stage, limits.stageRepairs]);
  const extra = limits.progressRepairs ?? 0;
  const exhaustedBase = used(s, 'repairs') >= limits.repairs;
  const atReviewLimit = extra > 0 && exhaustedBase && !stage;
  const extend = atReviewLimit && progress && repairLedger(s.counts).known;
  if (atReviewLimit && !extend && used(s, 'progress_repairs') < extra)
    throw exhausted(
      s,
      'progress_unconfirmed',
      extra,
      '이전 차단 해결과 새 결함을 모두 확인할 수 없어 추가 보완을 허용하지 않았습니다. ' +
        repairSummary(s.counts, limits),
    );
  if (atReviewLimit) items.push(['progress_repairs', extra]);
  if (stage !== 'anchor')
    items.push(['repairs', limits.repairs + (atReviewLimit ? extra : used(s, 'progress_repairs'))]);
  const spent = items.filter(([key, max]) => !within(used(s, key), max));
  const left = requestsLeft(s, limits);
  if (spent.length || left < requiredRepairRequests(s.models)) {
    const [key, max] = spent[0] ?? ['requests', limits.requests];
    throw exhausted(
      s,
      key,
      max,
      '보완을 시작하지 않았습니다' +
        (s.phase ? ' · 단계 ' + s.phase : '') +
        '. ' +
        [
          ...spent.map(([k, m]) => usage(s, k, m) + '를 모두 사용했습니다(잔여 0회).'),
          ...(left < requiredRepairRequests(s.models)
            ? [
                usage(s, 'requests', limits.requests) +
                  ' 사용으로 ' +
                  left +
                  '회가 남아, 보완 요청과 이후 필수 독립 리뷰에 필요한 최소 ' +
                  requiredRepairRequests(s.models) +
                  '회에 못 미칩니다.',
              ]
            : []),
        ].join(' ') +
        countsOnly +
        ' 사용 내역 · ' +
        repairSummary(s.counts, limits) +
        '.' +
        ' 이슈를 나누어 새로 승인하거나 현재 후보를 직접 확인하세요. 승인된 이슈의 제목과 본문은 고치지 마세요.',
    );
  }
  const old = repairLedger(s.counts);
  for (const [key, max] of items) charge(s, key, max);
  if (stage === 'anchor') s.counts.stage_only_anchor = old.excluded + 1;
  if (!old.known) s.counts.unknown_repairs = 1;
  else if (!stage) s.counts.review_repairs = old.review + 1;
}

export type Ci = 'pass' | 'waiting' | 'failed' | 'cancelled' | 'unknown';
export interface Evidence {
  currentHead: string;
  latestBase: string;
  ci: Ci;
  manual: boolean;
  autoApproved: boolean;
  stopped: boolean;
  merged?: string;
  closed?: string;
}
export function decide(s: State, e: Evidence) {
  if (e.merged) return e.closed === 'completed' ? 'completed' : e.closed ? 'needs_human' : 'close';
  if (e.stopped || e.closed) return 'stopped';
  if (['failed', 'needs_human', 'stopped'].includes(s.status)) return 'hold';
  if (!s.base || !s.head || e.currentHead !== s.head || s.validated !== proof(s.base, s.head))
    return 'needs_human';
  if (s.reviewed !== s.validated) return 'review';
  if (e.ci === 'failed') return 'ci_failed';
  if (e.ci === 'cancelled') return 'needs_human';
  if (e.manual || !e.autoApproved) return e.ci === 'pass' ? 'manual' : 'waiting_ci';
  if (e.latestBase !== s.base) return 'refresh';
  return e.ci === 'pass' ? 'merge' : 'waiting_ci';
}
export const interrupted = (status: State['status']) =>
  ['failed', 'ci_failed', 'stopped', 'needs_human'].includes(status);
export function summaryStatus(s: State) {
  return {
    queued: '실행 대기',
    waiting_dependency: '선행 작업 대기',
    developing: '개발 및 검증 중',
    reviewing: '독립 리뷰 중',
    waiting_ci: '필수 CI 대기',
    waiting_merge:
      s.phase === 'preview'
        ? '프리뷰 대기'
        : s.reasonCode === 'manual_merge'
          ? '수동 머지 대기'
          : '머지 차례 대기',
    recovering_base: '최신 기준 재검증 중',
    needs_human: '사람 확인 필요',
    failed: '실행 오류',
    stopped: '중단됨',
    merged: '머지 완료 · 이슈 종료 확인 중',
    completed: '머지 및 이슈 종료 확인',
    ci_failed: '필수 CI 실패',
  }[s.status];
}
