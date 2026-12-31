import { isSha, positive } from '../../src/policy.ts';
import { Blocked, diagnostic, GitHubFailure } from './diagnostics.ts';
import { clock, head, prefix, type Api } from './github.ts';
import type { Sources } from './plan.ts';
import { fresh, merge, publish, type Change, type Pending } from './publish.ts';

export type WaitingTarget = {
  repo: string;
  branch: string;
  base: string;
  pr: number;
  head: string;
  tree: string;
  execution: string;
  release: string;
  tag?: string;
  guidance: string;
  selection: NonNullable<Sources['selection']>;
};

type Status = 'applied' | 'already-applied' | 'timed-out' | 'blocked' | 'failed' | 'unconfirmed';
type Result = { status: Status; code?: string };

export type FollowupControl = {
  enabled: () => Promise<boolean>;
  attempts?: number;
  timeoutMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
};

export function waitingTarget(p: Pending, s: Sources): WaitingTarget {
  return {
    repo: p.repo,
    branch: p.branch,
    base: p.base,
    pr: p.number,
    head: p.sha,
    tree: p.tree,
    execution: s.execution ?? s.engine.sha,
    release: s.engine.sha,
    tag: s.release?.catalog.latest.tag,
    guidance: s.native.sha,
    selection: s.selection ?? 'both',
  };
}

function same(a: WaitingTarget, b: WaitingTarget) {
  return (
    a.repo === b.repo &&
    a.branch === b.branch &&
    a.base === b.base &&
    a.pr === b.pr &&
    a.head === b.head &&
    a.tree === b.tree &&
    a.execution === b.execution &&
    a.release === b.release &&
    a.tag === b.tag &&
    a.guidance === b.guidance &&
    a.selection === b.selection
  );
}

async function alreadyApplied(get: Api, target: WaitingTarget) {
  const path = prefix(target.repo);
  const item = await get(path + 'pulls/' + target.pr);
  if (item.merged !== true) return item.state === 'closed' ? 'blocked' : undefined;
  if (
    item.number !== target.pr ||
    item.state !== 'closed' ||
    item.base.ref !== target.branch ||
    item.head.sha !== target.head ||
    !isSha(item.merge_commit_sha)
  )
    return 'blocked';
  const sha = item.merge_commit_sha;
  const commit = await get(path + 'git/commits/' + sha);
  if (commit.tree.sha !== target.tree) return 'unconfirmed';
  const tip = await head(get, target.repo, target.branch);
  if (tip === sha) return 'already-applied';
  const compare = await get(path + 'compare/' + sha + '...' + tip + '?per_page=1');
  return compare.status === 'ahead' && compare.merge_base_commit?.sha === sha
    ? 'already-applied'
    : 'unconfirmed';
}

function bounded(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error('invalid-followup-limits');
  return value;
}

// The caller has to reconstruct Change from a fresh, authorized snapshot.
export async function followup(
  get: Api,
  expected: WaitingTarget,
  change: Change,
  sources: Sources,
  control: FollowupControl,
  apply = merge,
): Promise<Result> {
  const expectedRequest = waitingTarget(
    { ...change, number: expected.pr, sha: expected.head, tree: expected.tree, ref: '' },
    sources,
  );
  if (
    !positive(expected.pr) ||
    !isSha(expected.head) ||
    !isSha(expected.tree) ||
    !same(expected, expectedRequest) ||
    change.releaseKind === 'pr-only'
  )
    return { status: 'blocked' };
  const attempts = bounded(control.attempts, 3, 1, 6);
  const timeout = bounded(control.timeoutMs, 30000, 1, 60000);
  const interval = bounded(control.intervalMs, 10000, 1, 30000);
  const now = control.now ?? Date.now;
  const sleep = control.sleep ?? clock.sleep;
  const deadline = now() + timeout;
  const mergePath = prefix(expected.repo) + 'pulls/' + expected.pr + '/merge';
  const readOnly: Api = (path, method = 'GET', body) => {
    if (method !== 'GET') throw new Blocked('stale-proposal');
    return get(path, method, body);
  };
  const guarded: Api = async (path, method = 'GET', body) => {
    if (method !== 'GET') {
      if (
        method !== 'PUT' ||
        path !== mergePath ||
        (body as { sha?: string } | undefined)?.sha !== expected.head ||
        !(await control.enabled()) ||
        now() >= deadline
      )
        throw new Blocked('stale-proposal');
    }
    return get(path, method, body);
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (now() >= deadline) return { status: 'timed-out' };
    if (!(await control.enabled())) return { status: 'blocked', code: 'stopped' };
    try {
      const applied = await alreadyApplied(readOnly, expected);
      if (applied) return { status: applied };
      await fresh(readOnly, change, sources);
      const candidate = await publish(readOnly, change, sources, true);
      if (!candidate || !same(expected, waitingTarget(candidate, sources)))
        return { status: 'blocked', code: 'stale-proposal' };
      if (await apply(guarded, candidate, sources)) return { status: 'applied' };
    } catch (error) {
      if (error instanceof GitHubFailure && error.outcome === 'applied')
        return { status: 'unconfirmed', code: diagnostic(error) };
      return { status: error instanceof Blocked ? 'blocked' : 'failed', code: diagnostic(error) };
    }
    const remaining = deadline - now();
    if (attempt + 1 === attempts || remaining <= interval) break;
    await sleep(interval);
  }
  return { status: 'timed-out' };
}
