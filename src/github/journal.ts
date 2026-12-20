import { createHmac, timingSafeEqual } from 'node:crypto';
import { requireThat, positive, other, summaryStatus, type State } from '../policy.ts';
import { GitHub, type Json } from './client.ts';

export function display(s: State) {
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
  const guidance =
    s.reasonCode === 'waiting_preview'
      ? '\n\n결과물을 확인한 뒤 쓰기 권한자가 preview 라벨을 제거하세요. 이미 제거했다면 다시 붙이고 제거하세요.'
      : s.reasonCode === 'building_preview'
        ? '\n\n프리뷰 생성 대기 중입니다. 현재 HEAD의 CI 산출물 또는 배포 상태를 확인하세요.'
        : ['needs_human', 'failed', 'ci_failed'].includes(s.status)
          ? '\n\n원인과 현재 HEAD를 확인한 뒤 권한이 있는 담당자가 수동으로 재개하세요.'
          : s.reasonCode === 'manual_merge'
            ? '\n\n현재 HEAD의 검사와 리뷰를 확인하고 수동으로 머지하세요.'
            : '';
  const counts =
    '요청 ' +
    (s.counts.requests ?? 0) +
    '회 · 보완 ' +
    (s.counts.repairs ?? 0) +
    '회 · 기준 갱신 ' +
    (s.counts.base_refresh ?? 0) +
    '회 · 토큰 관측 ' +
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
    (s.lastNote
      ? '\n\n최근 개발 메모 · 실행 ' + s.lastNote.runId + ' · SHA-256 `' + s.lastNote.digest + '`'
      : '') +
    (s.reason ? '\n\n' + s.reason : '') +
    guidance
  );
}
export function encode(s: State, key: string) {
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
    resumable: ['failed', 'needs_human', 'ci_failed'].includes(s.status),
  };
  const signature = createHmac('sha256', key).update(JSON.stringify(s)).digest('hex');
  const blob = Buffer.from(JSON.stringify({ common, engine: s, signature })).toString('base64');
  return display(s) + '\n\n<!-- ' + s.repo.split('/')[1] + '-ai-state:' + blob + ' -->';
}
export function decode(body: string, repo: string, issue: number, key: string): State | undefined {
  const prefix = '<!-- ' + repo.split('/')[1] + '-ai-state:';
  const pos = body.indexOf(prefix);
  if (pos === -1) return;
  const raw = body.slice(pos + prefix.length).split(' -->')[0];
  const { engine: s, signature } = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  requireThat(
    s?.version === 1 &&
      s.repo === repo &&
      s.issue === issue &&
      positive(s.runId) &&
      positive(s.attempt) &&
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

export class Journal {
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
  async save(s: State) {
    const target = this.id ? '/issues/comments/' + this.id : '/issues/' + this.issue + '/comments';
    const old = this.id ? await this.api.call(target) : await this.find();
    requireThat(old?.body === this.last, 'stale_state', '이미 다른 실행이 상태를 갱신했습니다.');
    if (['failed', 'needs_human', 'stopped', 'ci_failed'].includes(s.status) && !s.reasonCode)
      s.reasonCode = 'unknown';
    s.updatedAt = new Date().toISOString();
    const body = encode(s, this.key);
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
