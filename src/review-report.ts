import { holdMessage } from './model/hold.ts';
import { appendFileSync } from 'node:fs';
import type { Snapshot } from './workspace.ts';
import { reviewer, stepLabels, steps } from './model/profile.ts';
import { allowed, positive, proof, type Ci } from './policy.ts';
import type { Session } from './session.ts';
import { botComments, type Json } from './github/client.ts';

const verdicts: Record<string, string> = {
  approve: '🟢 현재 상태로 머지 권고',
  minor: '🟡 일부 수정 후 머지 권고',
  major: '🔴 주요 변경 후 재검토 권고',
  hold: '⚪ 판단 보류',
};
const levels: Record<string, string> = {
  blocker: '🔴 머지 차단',
  operational: '🟠 운영 차단',
  improvement: '🟡 개선 권고',
  suggestion: '🔵 선택적 제안',
};
const ciLabels: Record<Ci, string> = {
  pass: '🟢 검증 통과',
  failed: '🔴 검증 실패',
  waiting: '🟡 부분 검증 · 진행 중',
  cancelled: '⚪ 미확인 · 취소',
  unknown: '⚪ 미확인',
};

// Check the entire field before truncation, including compatibility variants.
const credentialPatterns = [
  /(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|(?:github_pat_|gh[pousr]_|\bsk-|xox[baprs]-)[\w-]+/i,
  /(?:password|passwd|api[_-]?key|access[_-]?token|secret[_-]?key|authorization|\btoken|\bsecret)["']?\s*[:=]|\bBearer\s+\S+/i,
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i,
];

export function publicModelText(value: string) {
  const normalized = value.normalize('NFC').replace(/\p{Cf}/gu, '');
  const inspect = normalized.normalize('NFKC');
  if (credentialPatterns.some((pattern) => pattern.test(inspect))) return undefined;
  return normalized
    .replace(/https?:\S+/gi, '[링크 생략]')
    .replace(/[\p{Cc}\x60<>@#]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function publicExcerpt(value: string, max: number, line?: number) {
  const clean = publicModelText(value);
  if (clean === undefined) return '[인증정보 형식 감지로 생략]';
  const text = clean.length > max ? clean.slice(0, max).toWellFormed() + '…' : clean || '생략';
  return text + (line === undefined ? '' : ':' + line);
}

function literal(value: string, max = 160, line?: number) {
  return '`' + publicExcerpt(value, max, line) + '`';
}

// Model paths are untrusted. Only point to an exact, publishable line of the candidate.
function heldLocation(ctx: Session, work: Snapshot | undefined, { path, line }: Json) {
  const head = ctx.s.head;
  if (
    !work ||
    !head ||
    !allowed(path, ctx.config) ||
    publicModelText(path) !== path ||
    !positive(line)
  )
    return '';
  try {
    const text = work.reviewText(head, path);
    if (!text) return '';
    let start = 0;
    for (let n = 1; n < line; n++) {
      start = text.indexOf('\n', start) + 1;
      if (!start) return '';
    }
    return start < text.length ? ' · ' + literal(path, 350, line) : '';
  } catch {
    // A missing display hint cannot change the hold or trigger another model request.
    return '';
  }
}

export function recordReview(ctx: Session, result: Json, work?: Snapshot) {
  const { s } = ctx;
  const previous = s.reviewReport;
  const ordered: Json[] = Object.keys(levels).flatMap((level) =>
    result.findings.filter((f: Json) => f.level === level),
  );
  const title = verdicts[result.verdict];
  const held = result.status === 'needs_human';
  const restricted = held || !!s.ciGrant;
  const summary = held
    ? holdMessage('review_blocked', result.reasonDetailCode)
    : s.ciGrant
      ? 'CI 보완 검토'
      : result.summary;
  const items = restricted
    ? ordered.map((f) => '- ' + levels[f.level] + heldLocation(ctx, work, f))
    : ordered.map((f) =>
        [
          '### ' + levels[f.level] + ' — ' + literal(f.defect),
          '- ' + literal(f.path, 350, f.line),
          '- 근거 · ' + literal(f.evidence),
          '- 영향 · ' + literal(f.impact),
          '- 수정 방향 · ' + literal(f.fix),
        ].join('\n'),
      );
  if (held && ordered.some((f) => f.level === 'blocker'))
    items.push('머지 전에 차단 지적을 확인하고 해결하세요.');
  if (held && ordered.some((f) => f.level === 'operational'))
    items.push('운영 전에 해결하세요. 머지 후 처리한다면 담당자와 추적 방법을 기록하세요.');
  const history =
    previous && previous.pr === s.pullNumber ? [...previous.history, previous.brief].slice(-3) : [];
  s.reviewReport = {
    structuredHolds: true,
    proof: proof(s.base!, s.head!),
    pr: s.pullNumber!,
    history,
    brief:
      '- `' +
      s.head!.slice(0, 12) +
      '` · ' +
      title +
      ' · ' +
      (restricted
        ? summary
        : ordered
            .filter((f) => f.level === 'blocker')
            .map((f) => literal(f.defect, 70))
            .join(', ') || literal(ordered[0]?.defect ?? result.summary, 90)) +
      ' · 누적 보완 ' +
      (s.counts.repairs ?? 0) +
      '회',
    body: ['## ' + title + ' · 독립 리뷰', literal(summary, 400), ...items].join('\n\n'),
  };
  ctx.reviewChanged = true;
}

export function reviewBody(ctx: Session) {
  const { s, config, observedCi } = ctx;
  const report = s.reviewReport;
  if (
    !report ||
    !s.head ||
    !s.base ||
    report.pr !== s.pullNumber ||
    report.proof !== proof(s.base, s.head) ||
    s.validated !== report.proof
  )
    return;
  const ci = observedCi?.proof === report.proof ? observedCi.result : 'unknown';
  const tool = reviewer(s) === 'claude' ? 'Claude' : 'Codex';
  const models = steps.flatMap((step) => {
    const actor = s.actors?.[step];
    if (!actor) return [];
    const name = (id?: string) => (id ? '`' + id + '`' : '미확인');
    return [
      '- ' +
        stepLabels[step] +
        ' · 요청 ' +
        name(actor.requested) +
        ' · 응답 ' +
        name(actor.response),
    ];
  });
  const history = report.history.length
    ? [
        '<details><summary>이전 리뷰와 보완 이력 (최근 3건)</summary>',
        report.history.join('\n') + '\n- 이번 검토까지 누적 보완 ' + (s.counts.repairs ?? 0) + '회',
        '</details>',
      ]
    : [];
  return [
    report.body,
    '기준 `' + s.base + '` · HEAD `' + s.head + '`',
    '### 검증 범위와 한계',
    '- 🟢 검증 통과 · 게시 전 격리 검사 · ' +
      config.checks.map((c) => literal(c.name)).join(', ') +
      '\n- ' +
      ciLabels[ci] +
      ' · 필수 CI · ' +
      config.ci.jobs.map((j) => literal(j)).join(', '),
    '리뷰 판정은 머지 승인을 대신하지 않습니다. CI는 이번 실행에서 확인한 결과입니다.',
    ...(models.length ? ['### 담당 모델', models.join('\n')] : []),
    ...history,
    'Generated by ' + tool,
  ].join('\n\n');
}

// One informational comment on the PR. Never use its contents as review evidence.
export async function publishReview(ctx: Session) {
  if (!ctx.reviewChanged && !ctx.observedCi) return;
  const text = reviewBody(ctx);
  if (text) await publishReport(ctx, text, 'review');
}

export async function publishMergePathNotice(ctx: Session, note: string) {
  const { s } = ctx;
  if (!s.head || !s.base || !s.pullNumber) return;
  const text = note + '\n\n기준 `' + s.base + '` · HEAD `' + s.head + '`';
  await publishReport(ctx, text, 'merge-path');
}

async function publishReport(ctx: Session, text: string, kind: 'review' | 'merge-path') {
  const { s, repo } = ctx;
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) {
    try {
      appendFileSync(path, text + '\n\n');
    } catch {
      console.warn('::warning::독립 리뷰 실행 요약을 기록하지 못했습니다.');
    }
  }
  const target = '/issues/' + s.pullNumber + '/comments';
  const marker =
    '<!-- ai-dev-workflows:' + kind + ' ' + s.repo + ' ' + s.issue + ' ' + s.pullNumber + ' -->\n';
  const body = marker + text;
  const find = async () => {
    const comments = botComments(await repo.list(target), (c) => c.startsWith(marker));
    if (comments.length > 1) throw new Error('review_comment');
    return comments[0];
  };
  try {
    const existing = await find();
    if (existing?.body === body) return;
    const pr = await ctx.pull();
    if (pr.state !== 'open' && !pr.merged) return;
    if (
      kind === 'merge-path' &&
      (pr.state !== 'open' || pr.head.sha !== s.head || pr.base.sha !== s.base)
    )
      return;
    if (!ctx.journal.last || (await ctx.journal.find())?.body !== ctx.journal.last) return;
    try {
      const saved = await repo.call(
        existing ? '/issues/comments/' + existing.id : target,
        existing ? 'PATCH' : 'POST',
        { body },
      );
      if (saved?.body === body && saved.user?.login === 'github-actions[bot]') return;
    } catch {
      /* A lost response does not mean the write failed. */
    }
    if ((await find())?.body === body) return;
  } catch {
    /* Never log API payloads or change the pipeline result. */
  }
  console.warn('::warning::PR 리뷰 댓글을 확인하지 못했습니다. 실행 요약을 확인하세요.');
}
