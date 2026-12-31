import { matchesPull, type GitHub } from './client.ts';
import type { Checkpoint } from './checkpoint.ts';
import { reachable } from '../dependencies.ts';
import { hash, isSha, positive, requireThat, type Intent, type Policy } from '../policy.ts';

export type Context = { config: Policy; policySHA: string };
export type Operation = (
  Intent | { kind: 'develop'; sha: string } | { kind: 'review'; sha: string }
) & { sequence: number };
export type Reservation = { id: string; kind: Operation['kind'] };
const writers = new Set<string>();

// Across runners the enclosing workflow must hold the same issue concurrency group.
export async function singleWriter<T>(repo: string, issue: number, fn: () => Promise<T>) {
  const key = repo.toLowerCase() + '#' + issue;
  requireThat(!writers.has(key), 'writer_busy', '같은 이슈의 실행이 진행 중입니다.');
  writers.add(key);
  try {
    return await fn();
  } finally {
    writers.delete(key);
  }
}

export function identify(
  c: Checkpoint,
  op: Pick<Operation, 'kind' | 'sha' | 'sequence'>,
): Reservation {
  const { repo, issue } = c.request;
  const { kind, sha, sequence } = op;
  requireThat(
    ['push', 'pr', 'ready', 'merge', 'close', 'develop', 'review'].includes(kind) &&
      positive(sequence) &&
      isSha(sha),
    'operation_invalid',
    '동작과 대상 버전·논리 시도를 확인하세요.',
  );
  const id = hash(JSON.stringify([repo, issue, c.approval.event, kind, sha, sequence]));
  return { id, kind };
}

export function confirmed(ok: unknown): asserts ok {
  requireThat(ok, 'uncertain', '미확정 동작의 실제 결과와 사용량을 확인하세요.');
}

// A successful response alone does not prove the intended GitHub effect.
export async function reconcileWrite(api: GitHub, config: Policy, c: Checkpoint) {
  const p = c.execution.pending;
  confirmed(p);
  const f = c.evidence;
  const { repo, issue } = c.request;
  const branch = 'ai/issue-' + issue;
  if (p.kind === 'push') {
    confirmed((await api.head(branch)) === p.sha);
    if (f.head !== p.sha || f.base !== p.base) {
      delete f.validated;
      delete f.reviewed;
      delete f.preview;
    }
    f.head = p.sha;
    f.base = p.base;
    return;
  }
  confirmed(p.sha === f.head);
  const matches = (pr: Record<string, any>) =>
    matchesPull(pr, repo, branch, config.base, p.sha) &&
    pr.body?.includes('<!-- ai-dev-workflows ' + repo + ' issue ' + issue + ' -->');
  if (p.kind === 'pr') {
    const rows = await api.list(
      '/pulls?state=all&head=' + encodeURIComponent(repo.split('/')[0] + ':' + branch),
    );
    confirmed(
      rows.length === 1 &&
        matches(rows[0]) &&
        positive(rows[0].number) &&
        rows[0].state === 'open' &&
        (!f.pullNumber || f.pullNumber === rows[0].number),
    );
    f.pullNumber = rows[0].number;
    return;
  }
  confirmed(positive(f.pullNumber));
  const pr = await api.call('/pulls/' + f.pullNumber);
  confirmed(pr?.number === f.pullNumber && matches(pr));
  if (p.kind === 'ready') {
    confirmed(pr.state === 'open' && pr.draft === false);
    return;
  }
  const sha = pr.merge_commit_sha;
  confirmed(
    pr.state === 'closed' &&
      pr.merged === true &&
      isSha(sha) &&
      (!f.mergedSha || f.mergedSha === sha) &&
      (await reachable(api, config, sha)),
  );
  if (p.kind === 'close') {
    const item = await api.call('/issues/' + issue);
    confirmed(
      f.mergedSha === sha &&
        item?.number === issue &&
        !item.pull_request &&
        item.state === 'closed' &&
        item.state_reason === 'completed',
    );
  }
  f.mergedSha = sha;
}

// An explicit operator decision is still required. A missing result on its own
// is not proof that a request cannot arrive later.
export async function verifyUnapplied(api: GitHub, config: Policy, c: Checkpoint) {
  const p = c.execution.pending;
  if (!p) {
    confirmed(['develop', 'review'].includes(c.execution.reservation!.kind));
    return;
  }
  const { repo, issue } = c.request;
  const branch = 'ai/issue-' + issue;
  if (p.kind === 'push') {
    confirmed(p.previous !== p.sha && (await api.head(branch)) === p.previous);
    return;
  }
  if (p.kind === 'pr') {
    confirmed(
      (
        await api.list(
          '/pulls?state=all&head=' + encodeURIComponent(repo.split('/')[0] + ':' + branch),
        )
      ).length === 0,
    );
    return;
  }
  const n = c.evidence.pullNumber;
  confirmed(positive(n));
  const pr = await api.call('/pulls/' + n);
  confirmed(
    pr?.number === n &&
      matchesPull(pr, repo, branch, config.base, p.sha) &&
      pr.body?.includes('<!-- ai-dev-workflows ' + repo + ' issue ' + issue + ' -->'),
  );
  if (p.kind === 'close') {
    const item = await api.call('/issues/' + issue);
    confirmed(
      pr.merged === true &&
        pr.merge_commit_sha === c.evidence.mergedSha &&
        item?.number === issue &&
        !item.pull_request &&
        item.state === 'open',
    );
  } else
    confirmed(
      pr.state === 'open' && pr.merged === false && (p.kind === 'merge' || pr.draft === true),
    );
}
