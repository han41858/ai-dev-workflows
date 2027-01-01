import { adaptiveSummary } from '../model/adaptive-metrics.ts';
import { RateLimitError, primaryLimit } from './rate-limit.ts';
import { engineLines } from './engine-trace.ts';
import type { Checkpoint } from './checkpoint.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Halt,
  requireThat,
  positive,
  summaryStatus,
  repairSummary,
  canRetryReview,
  proof,
  canExtendDevelopment,
  requiredRepairRequests,
  reviewRequests,
  requestsLeft,
  type Policy,
  type State,
} from '../policy.ts';
import { reviewer, stepLabels, steps } from '../model/profile.ts';
import { GitHub, botComments, unconditional, type Json } from './client.ts';

type Limits = Policy['limits'];
function recovery(s: State, limits?: Limits) {
  if (!['failed', 'needs_human', 'ci_failed'].includes(s.status)) return;
  if (s.reasonCode === 'operation_uncertain')
    return {
      resumable: false,
      text: '실제 결과를 대조하거나 쓰기 권한자가 해당 예약을 확인하세요.',
    };
  if (s.reasonCode === 'merged_head_changed')
    return {
      resumable: false,
      text: '재개할 작업은 없습니다. 머지된 변경과 이슈 종료 여부를 직접 확인하세요.',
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
  if (['scope_changed', 'policy_changed', 'head_changed'].includes(s.reasonCode ?? ''))
    return {
      resumable: false,
      text:
        '기존 승인 범위, 정책과 작업 HEAD를 복원한 뒤 다시 확인하세요.' +
        (extend ? ' 복원 후 ' + approval : ''),
    };
  if (s.reasonCode === 'model_profile_changed')
    return {
      resumable: false,
      text: '승인 당시 모델 구성을 쓰는 엔진 SHA로 호출부를 복원한 뒤 수동으로 재개하세요. 새 구성을 쓰려면 현재 후보를 직접 마무리하고 새 이슈로 승인하세요.',
    };
  // Reconciliation and completion of a reviewed PR do not require a new model request.
  if (limits && !s.pending) {
    const requests = requestsLeft(s, limits) >= reviewRequests(s.models);
    const exhausted = (s.counts.development_runs ?? 0) >= limits.attempts;
    if (
      s.pullNumber &&
      s.head &&
      s.base &&
      s.validated === proof(s.base, s.head) &&
      s.reviewed === s.validated
    ) {
      if (
        s.status === 'needs_human' &&
        s.reasonCode === 'developer_blocked' &&
        s.ciScopeHold &&
        requestsLeft(s, limits) >= requiredRepairRequests(s.models)
      )
        return {
          resumable: true,
          text: '같은 CI 실패에 추가 조건을 승인하려면 resume과 동일한 manual_ci_attempt, development_note의 approve-ci: 입력을 사용하세요. 명시 승인은 한 번만 가능합니다.',
        };
      if (s.status === 'ci_failed')
        return {
          resumable: true,
          text:
            '현재 HEAD의 필수 CI를 다시 실행하고 결과를 대조하세요.' +
            (requestsLeft(s, limits) >= requiredRepairRequests(s.models) && !s.counts.manual_ci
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
        text: requestsLeft(s, limits)
          ? '두 독립 리뷰에 필요한 요청이 부족합니다.'
          : '모델 요청 한도를 소진했습니다. 추가 개발이나 리뷰를 실행할 수 없습니다.',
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
  const counts =
    '요청 ' +
    of('requests', limits?.requests) +
    (limits && s.models?.profile === 'quality'
      ? ' · 잔여 ' +
        requestsLeft(s, limits) +
        '회 · 보완과 병렬 재리뷰 최소 ' +
        requiredRepairRequests(s.models) +
        '회'
      : '') +
    (limits ? ' · 개발 실행 ' + of('development_runs', limits.attempts) : '') +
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
  const actors = steps.flatMap((step) => {
    const actor = s.actors?.[step];
    if (!actor) return [];
    const { requested = '미확인', response = '미확인' } = actor;
    const name = requested === response ? requested : '요청 ' + requested + ' → 응답 ' + response;
    return [stepLabels[step] + ' ' + name + ' (' + of('step_' + step) + ')'];
  });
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
    '\n\n' +
    repairSummary(s.counts, limits) +
    adaptiveSummary(s.models, s, s.counts) +
    (actors.length
      ? '\n\n모델 구성 ' +
        (s.models?.profile ?? (s.developer === 'claude' ? 'Claude 개발·Codex 리뷰' : 'legacy')) +
        ' · ' +
        actors.join(' · ')
      : '') +
    (s.failureKind ? '\n\n오류 분류 · ' + s.failureKind : '') +
    (s.comparison
      ? '\n\n재리뷰 대조 · 이전 목록에서 제외 ' +
        s.comparison.absent +
        '건 · 미해결 ' +
        s.comparison.remaining +
        '건 · 신규 또는 미분류 ' +
        s.comparison.added +
        '건' +
        ' (' +
        s.comparison.states
          .map(
            (v, i) =>
              'R' +
              (i + 1) +
              ' ' +
              { partial: '부분 수정', open: '미해결', absent: '미보고', resolved: '해결' }[v],
          )
          .join(', ') +
        ')' +
        (s.comparison.repeated ? ' · 같은 차단 지적 반복으로 차감 전 중단' : '')
      : '') +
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
export function signedComment(
  s: State,
  key: string,
  limits: Limits | undefined,
  engine: State | Checkpoint,
) {
  // Normalize only the public code; internal check IDs and signed history stay unchanged.
  const { reasonCode } = s;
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
    reviewer: reviewer(s),
    model: s.model,
    reasonCode: reasonCode?.startsWith('check_') ? reasonCode.replaceAll('-', '_') : reasonCode,
    reasonDetailCode: s.reasonDetailCode,
    reason: s.reason,
    resumable: recovery(s, limits)?.resumable ?? false,
  };
  const signature = createHmac('sha256', key).update(JSON.stringify(engine)).digest('hex');
  const blob = Buffer.from(JSON.stringify({ common, engine, signature })).toString('base64');
  const trace =
    engine.version === 3 && engine.versions ? '\n\n' + engineLines(engine.versions) : '';
  const previousApproval = engine.version === 3 ? engine.approval.previous?.at(-1) : undefined;
  const renewal =
    engine.version === 3 && previousApproval
      ? '\n\n승인 갱신 · 이벤트 ' + previousApproval.event + ' → ' + engine.approval.event
      : '';
  return (
    display(s, limits) +
    renewal +
    (engine.version === 3 && engine.execution.retryAt
      ? '\n\nGitHub 한도 대기 · ' +
        new Date(engine.execution.retryAt).toISOString() +
        ' 이후 재대조'
      : '') +
    trace +
    '\n\n<!-- ' +
    s.repo.split('/')[1] +
    '-ai-state:' +
    blob +
    ' -->'
  );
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
  node?: string;
  last?: string;
  constructor(api: GitHub, issue: number, key: string) {
    requireThat(key?.length >= 32, 'state_key', '상태 서명 키를 확인하세요.');
    this.api = api;
    this.issue = issue;
    this.key = key;
  }
  async find() {
    const list = await this.api.list('/issues/' + this.issue + '/comments');
    const prefix = '<!-- ' + this.api.repo.split('/')[1] + '-ai-state:';
    const matches = botComments(list, (body) => body.includes(prefix));
    requireThat(matches.length < 2, 'duplicate_state', '중복 상태 댓글을 확인하세요.');
    return matches[0];
  }
  // Only an existing comment can be saved this way. Its identity was read over REST.
  async #graph<T>(error: unknown, run: (node: string, id: number) => Promise<T>) {
    if (!primaryLimit(error) || !this.id || !this.node) throw error;
    try {
      return await run(this.node, this.id);
    } catch (other) {
      if (other instanceof Halt && ['stale_state', 'comment_changed'].includes(other.code))
        throw other;
      // Report the later time when a secondary limit is what forbids this path.
      if (
        other instanceof RateLimitError &&
        other.kind === 'secondary' &&
        other.retryAt > error.retryAt
      )
        throw other;
      throw error;
    }
  }
  protected async publish(makeBody: () => string, retry = true): Promise<void> {
    const target = this.id ? '/issues/comments/' + this.id : '/issues/' + this.issue + '/comments';
    const old = await unconditional(() => (this.id ? this.api.call(target) : this.find())).then(
      (row) => row?.body,
      (error) => this.#graph(error, (node, id) => this.api.commentBody(node, id, this.issue)),
    );
    requireThat(old === this.last, 'stale_state', '이미 다른 실행이 상태를 갱신했습니다.');
    const body = makeBody();
    if (body === this.last) return;
    const matches = (row?: Json) =>
      row?.body === body && row.user?.login === 'github-actions[bot]' && positive(row.id);
    let written: Json | undefined;
    let failure: { error: unknown } | undefined;
    try {
      written = await this.api.call(target, this.id ? 'PATCH' : 'POST', { body });
    } catch (error) {
      // Nothing was written, and no other request may follow until this limit ends.
      if (
        error instanceof RateLimitError &&
        error.kind === 'secondary' &&
        error.retryAt > this.api.wallNow()
      )
        throw error;
      failure = { error };
    }
    // A lost or incomplete response does not decide whether the comment was written.
    if (!matches(written)) {
      const settle = async (error: unknown) => {
        await this.#graph(error, async (node, id) => {
          // Only a write that the primary REST quota itself refused may be written again.
          if (primaryLimit(failure?.error))
            await this.api.replaceComment(node, id, this.issue, this.last!, body);
          else
            requireThat(
              (await this.api.commentBody(node, id, this.issue)) === body,
              'state_unconfirmed',
              '상태 댓글을 확인할 수 없습니다.',
            );
        });
        this.last = body;
      };
      try {
        written = await unconditional(() => this.find());
      } catch (error) {
        return settle(error);
      }
      if (failure && !matches(written)) {
        const error = failure.error;
        if (
          retry &&
          error instanceof RateLimitError &&
          this.api.wallNow() >= error.retryAt &&
          this.api.wallNow() + 30000 < this.api.deadline &&
          written?.body === this.last &&
          written?.id === this.id
        )
          return this.publish(() => body, false);
        return settle(error);
      }
    }
    requireThat(
      written && matches(written),
      'state_unconfirmed',
      '상태 댓글을 확인할 수 없습니다.',
    );
    this.id = written.id;
    this.node = written.node_id ?? this.node;
    this.last = written.body;
  }
}
