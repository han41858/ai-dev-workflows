import { stored } from '../outcome.ts';
import type { Checkpoint } from './checkpoint.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  requireThat,
  Halt,
  positive,
  other,
  summaryStatus,
  canRetryReview,
  proof,
  canExtendDevelopment,
  repairRequests,
  requestsLeft,
  type Policy,
  type State,
} from '../policy.ts';
import { GitHub, type Json } from './client.ts';

type Limits = Policy['limits'];
function recovery(s: State, limits?: Limits) {
  if (!['failed', 'needs_human', 'ci_failed'].includes(s.status)) return;
  if (s.reasonCode === 'operation_uncertain')
    return {
      resumable: false,
      text: '실제 결과를 대조하거나 쓰기 권한자가 해당 예약을 확인하세요.',
    };
  const extend = limits && canExtendDevelopment(s, limits);
  const approval =
    '쓰기 권한자가 resume을 선택하고 manual_development_attempt에 ' +
    s.runId +
    '/' +
    s.attempt +
    '을 입력하면 개발을 한 번 더 승인할 수 있습니다.';
  const sequence = s.reasonCode === 'sequence_changed';
  const restore = sequence ? '원래 순서와 선행 관계를 복원하세요. ' : '';
  if (
    sequence &&
    !s.base &&
    !s.head &&
    !s.pullNumber &&
    !s.pending &&
    s.status === 'needs_human' &&
    (!limits ||
      ((s.counts.development_runs ?? 0) < limits.attempts &&
        (s.counts.requests ?? 0) < limits.requests))
  )
    return {
      resumable: true,
      text:
        restore +
        '시작 전인 다음 순차 작업은 resume과 confirm_sequence로 전체 순서를 재확정할 수도 있습니다.',
    };
  if (['scope_changed', 'policy_changed', 'head_changed'].includes(s.reasonCode ?? ''))
    return {
      resumable: false,
      text:
        '기존 승인 범위, 정책과 작업 HEAD를 복원한 뒤 다시 확인하세요.' +
        (extend ? ' 복원 후 ' + approval : ''),
    };
  // Reconciliation and completion of a reviewed PR do not require a new model request.
  if (limits && !s.pending) {
    const requests = (s.counts.requests ?? 0) < limits.requests;
    const exhausted = (s.counts.development_runs ?? 0) >= limits.attempts;
    if (
      s.pullNumber &&
      s.head &&
      s.base &&
      s.validated === proof(s.base, s.head) &&
      s.reviewed === s.validated
    ) {
      if (s.status === 'ci_failed')
        return {
          resumable: true,
          text:
            '현재 HEAD의 필수 CI를 다시 실행하고 결과를 대조하세요.' +
            (requestsLeft(s, limits) >= repairRequests && !s.counts.manual_ci
              ? ' 추가 수정은 resume과 manual_ci_attempt에 최신 실패 실행 ID/시도를 지정하세요.'
              : ''),
        };
      return {
        resumable: true,
        text: restore + '현재 PR의 리뷰와 CI를 확인하고 완료 절차를 재개하세요.',
      };
    }
    if (!requests)
      return {
        resumable: false,
        text: '모델 요청 한도를 소진했습니다. 추가 개발이나 리뷰를 실행할 수 없습니다.',
      };
    if (exhausted) {
      const text =
        restore +
        '기본 개발 실행 ' +
        s.counts.development_runs +
        '/' +
        limits.attempts +
        '회를 소진했습니다. ';
      if (extend) return { resumable: true, text: text + approval };
      if (!s.counts.manual_review && canRetryReview(s, limits))
        return {
          resumable: true,
          text:
            text +
            'resume을 선택하고 review_head에 현재 PR의 전체 HEAD SHA를 지정해 독립 리뷰를 다시 요청하세요.',
        };
      return { resumable: false, text: text + '추가 개발이나 리뷰를 실행할 수 없습니다.' };
    }
  }
  return {
    resumable: true,
    text: restore + '원인과 현재 HEAD를 확인한 뒤 권한이 있는 담당자가 수동으로 재개하세요.',
  };
}
export function display(s: State, limits?: Limits) {
  const url = 'https://github.com/' + s.repo;
  const links = [
    '[이슈 #' + s.issue + '](' + url + '/issues/' + s.issue + ')',
    ...(s.pullNumber ? ['[PR #' + s.pullNumber + '](' + url + '/pull/' + s.pullNumber + ')'] : []),
    '[실행 ' +
      s.runId +
      ' · 시도 ' +
      s.attempt +
      '](' +
      url +
      '/actions/runs/' +
      s.runId +
      '/attempts/' +
      s.attempt +
      ')',
  ];
  if (s.preview?.head === s.head && s.preview?.url)
    links.push('[프리뷰 확인](' + s.preview.url + ') · ' + s.head);
  const resume = recovery(s, limits);
  const guidance =
    s.reasonCode === 'waiting_preview'
      ? '\n\n결과물을 확인한 뒤 쓰기 권한자가 preview 라벨을 제거하세요. 이미 제거했다면 다시 붙이고 제거하세요.'
      : s.reasonCode === 'building_preview'
        ? '\n\n프리뷰 생성 대기 중입니다. 현재 HEAD의 CI 산출물 또는 배포 상태를 확인하세요.'
        : resume
          ? '\n\n' + resume.text
          : s.reasonCode === 'manual_merge'
            ? '\n\n현재 HEAD의 검사와 리뷰를 확인하고 수동으로 머지하세요.'
            : '';
  // Counts are limits. Token figures are observations and never stop a run.
  const of = (key: string, max?: number) =>
    (s.counts[key] ?? 0) + (max === undefined ? '' : '/' + max) + '회';
  const stage = Math.max(
    0,
    ...Object.entries(s.counts)
      .filter(([key]) => key.startsWith('check_') || key === 'anchor')
      .map(([, n]) => n),
  );
  const counts =
    '요청 ' +
    of('requests', limits?.requests) +
    (limits ? ' · 개발 실행 ' + of('development_runs', limits.attempts) : '') +
    ' · 보완 ' +
    of('repairs', limits?.repairs) +
    (limits && stage ? ' · 단계별 보완 최대 ' + stage + '/' + limits.stageRepairs + '회' : '') +
    ' · 기준 갱신 ' +
    of('base_refresh', limits?.refreshes) +
    ' · 토큰 관측 ' +
    (s.counts.measured ?? 0) +
    '/' +
    (s.counts.requests ?? 0) +
    '건' +
    (s.counts.measured
      ? ' · 확인된 토큰 ' +
        ((s.counts.codex_observed_tokens ?? 0) + (s.counts.claude_observed_tokens ?? 0))
      : '');
  return (
    '**' +
    summaryStatus(s) +
    '** · ' +
    s.phase +
    (s.model ? ' · ' + s.model : '') +
    (s.reasonCode ? ' · ' + s.reasonCode : '') +
    '\n\n' +
    links.join(' · ') +
    '\n\n' +
    counts +
    (s.failureKind ? '\n\n오류 분류 · ' + s.failureKind : '') +
    (s.lastRepair
      ? '\n\n최근 보완 · ' +
        s.lastRepair.phase +
        ' · ' +
        s.lastRepair.reason +
        ' · ' +
        s.lastRepair.result
      : '') +
    (s.manualDevelopment
      ? '\n\n추가 개발 승인 · 대상 ' +
        s.manualDevelopment.source +
        ' · 실행 ' +
        s.manualDevelopment.runId
      : '') +
    (s.lastNote
      ? '\n\n최근 개발 메모 · 실행 ' + s.lastNote.runId + ' · SHA-256 `' + s.lastNote.digest + '`'
      : '') +
    (s.reason ? '\n\n' + s.reason : '') +
    guidance
  );
}
export function encode(s: State, key: string, limits?: Limits) {
  return signedComment(s, key, limits, s);
}
export function signedComment(
  s: State,
  key: string,
  limits: Limits | undefined,
  engine: State | Checkpoint,
) {
  const common = {
    version: 1,
    issue: s.issue,
    status: s.status,
    runId: s.runId,
    attempt: s.attempt,
    updatedAt: s.updatedAt,
    pullNumber: s.pullNumber,
    base: s.base,
    head: s.head,
    phase: s.phase,
    developer: s.developer,
    reviewer: other(s.developer),
    model: s.model,
    reasonCode: s.reasonCode,
    reasonDetailCode: s.reasonDetailCode,
    reason: s.reason,
    resumable: recovery(s, limits)?.resumable ?? false,
  };
  const signature = createHmac('sha256', key).update(JSON.stringify(engine)).digest('hex');
  const blob = Buffer.from(JSON.stringify({ common, engine, signature })).toString('base64');
  return display(s, limits) + '\n\n<!-- ' + s.repo.split('/')[1] + '-ai-state:' + blob + ' -->';
}
// Only a verified v3 signature can enter the dependency-only adapter.
export class SignedV3Record extends Halt {
  constructor() {
    super('state_incompatible', 'v3 기록을 v2에서 실행할 수 없습니다.');
  }
}
export function decode(body: string, repo: string, issue: number, key: string): State | undefined {
  const record = readSigned(body, repo, issue, key);
  if (record?.version === 3) throw new SignedV3Record();
  return record;
}
export function readSigned(
  body: string,
  repo: string,
  issue: number,
  key: string,
): State | Checkpoint | undefined {
  const prefix = '<!-- ' + repo.split('/')[1] + '-ai-state:';
  const pos = body.indexOf(prefix);
  if (pos === -1) return;
  const raw = body.slice(pos + prefix.length).split(' -->')[0];
  const { engine: s, signature } = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  requireThat(
    ((s?.version === 1 &&
      s.repo === repo &&
      s.issue === issue &&
      positive(s.runId) &&
      positive(s.attempt)) ||
      (s?.version === 3 &&
        s.request?.repo === repo &&
        s.request.issue === issue &&
        positive(s.execution?.runId) &&
        positive(s.execution?.attempt))) &&
      typeof signature === 'string' &&
      signature.length === 64 &&
      /^[a-f0-9]+$/.test(signature) &&
      timingSafeEqual(
        Buffer.from(signature, 'hex'),
        createHmac('sha256', key).update(JSON.stringify(s)).digest(),
      ),
    'state_incompatible',
    '구형 또는 서명이 다른 기록은 수동으로 대조하세요.',
  );
  return s;
}

export class CommentStore {
  api: GitHub;
  issue: number;
  key: string;
  id?: number;
  last?: string;
  constructor(api: GitHub, issue: number, key: string) {
    requireThat(key?.length >= 32, 'state_key', '상태 서명 키를 확인하세요.');
    this.api = api;
    this.issue = issue;
    this.key = key;
  }
  async find() {
    const list = await this.api.list('/issues/' + this.issue + '/comments');
    const matches = list.filter(
      (c) =>
        c.user?.login === 'github-actions[bot]' &&
        c.body?.includes('<!-- ' + this.api.repo.split('/')[1] + '-ai-state:'),
    );
    requireThat(matches.length < 2, 'duplicate_state', '중복 상태 댓글을 확인하세요.');
    return matches[0];
  }
  protected async publish(makeBody: () => string) {
    const target = this.id ? '/issues/comments/' + this.id : '/issues/' + this.issue + '/comments';
    const old = this.id ? await this.api.call(target) : await this.find();
    requireThat(old?.body === this.last, 'stale_state', '이미 다른 실행이 상태를 갱신했습니다.');
    const body = makeBody();
    let written: Json;
    try {
      written = await this.api.call(target, this.id ? 'PATCH' : 'POST', { body });
    } catch (e) {
      const found = await this.find();
      if (found?.body !== body) throw e;
      written = found;
    }
    requireThat(
      written?.body === body &&
        written.user?.login === 'github-actions[bot]' &&
        positive(written.id),
      'state_unconfirmed',
      '상태 댓글을 확인할 수 없습니다.',
    );
    this.id = written.id;
    this.last = written.body;
  }
}

export class Journal extends CommentStore {
  // Never convert a legacy comment into resumable state. Only the dependency
  // reader may treat this specific unsigned envelope as absent and recheck GitHub.
  async predecessor(compatibility: boolean) {
    if (!compatibility) return this.load();
    const c = await this.find();
    if (!c) return;
    const prefix = '<!-- ' + this.api.repo.split('/')[1] + '-ai-state:';
    const parts = c.body.split(prefix);
    requireThat(parts.length === 2, 'duplicate_state', '중복 상태 표식을 확인하세요.');
    const legacy = JSON.parse(Buffer.from(parts[1].split(' -->')[0], 'base64').toString('utf8'));
    if (
      legacy &&
      !('engine' in legacy) &&
      !('signature' in legacy) &&
      legacy.issue === this.issue &&
      legacy.common?.issue === this.issue &&
      legacy.common?.status === legacy.status &&
      positive(legacy.common?.pullNumber) &&
      ((legacy.version === 1 &&
        legacy.status === 'completed' &&
        legacy.common.pullNumber === legacy.pr) ||
        (legacy.schemaVersion === 1 &&
          legacy.status === 'merged' &&
          legacy.common.pullNumber === legacy.pullNumber))
    )
      return;
    return decode(c.body, this.api.repo, this.issue, this.key);
  }
  async load() {
    const c = await this.find();
    if (!c) return;
    this.id = c.id;
    this.last = c.body;
    return decode(c.body, this.api.repo, this.issue, this.key);
  }
  async save(s: State, limits?: Limits) {
    const previous = this.last;
    await this.publish(() => {
      if (['failed', 'needs_human', 'stopped', 'ci_failed'].includes(s.status) && !s.reasonCode)
        s.reasonCode = 'unknown';
      s.updatedAt = new Date().toISOString();
      return encode(s, this.key, limits);
    });
    stored(this.api, s, this.key, previous, this.last!);
  }
}
