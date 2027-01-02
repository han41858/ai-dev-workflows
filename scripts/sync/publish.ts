import {
  completeList,
  identifyRun,
  requireCheck,
  success,
  verifyRun,
  type Detail,
} from './check-detail.ts';
import { candidates } from './rollout.ts';
import { createHash } from 'node:crypto';
import { guidanceChecks } from './guidance.ts';
import { Blocked, diagnostic, GitHubFailure, rejected } from './diagnostics.ts';
import { strict as assert } from 'node:assert';
import {
  verifyReleaseSources,
  type Api,
  clock,
  prefix,
  owner,
  engine,
  native,
  head,
  snapshot,
} from './github.ts';
import type { EngineOnlySources, Files, Sources } from './plan.ts';
import { lookupReleases } from './releases.ts';
import { isSha, positive } from '../../src/policy.ts';

type CI = { workflow: string; jobs: string[] };
export type Change = {
  repo: string;
  branch: string;
  base: string;
  changes: Files;
  ci?: CI;
  guidanceOnly?: boolean;
  releaseKind?: 'keep' | 'auto-candidate' | 'pr-only';
  actor: string;
  pat?: boolean;
  selfRelease?: true;
};
export type Pending = Change & { number: number; sha: string; ref: string; tree: string };
const proposal = (c: Change) =>
  c.selfRelease
    ? {
        title: '🔧 자기 개발: 정식 릴리스 엔진 SHA 갱신',
        marker: '<!-- ai-dev-workflows:self-release-v1 -->',
        refPrefix: 'sync/self-release-',
        summary: '정식 릴리스와 필수 CI를 검증한 자기 개발용 고정 SHA를 반영합니다.',
      }
    : {
        title: '🔄 자동 개발: 공통 엔진·지침 동기화',
        marker: '<!-- ai-dev-workflows:sync-v1 -->',
        refPrefix: 'sync/common-',
        summary: '관리 대상의 변경분만 반영합니다. 현재 커밋의 제품 CI와 호환성 검사를 확인하세요.',
      };
function managedPulls(rows: any[], c: Change) {
  if (!c.selfRelease) return candidates(rows, c.repo);
  return rows.filter(
    (pr) =>
      pr.head.repo?.full_name === owner + '/' + engine &&
      pr.head.ref.startsWith(proposal(c).refPrefix),
  );
}
export function owned(pr: any, change: Change, ref: string) {
  const { title, marker } = proposal(change);
  return (
    pr.state === 'open' &&
    !pr.draft &&
    (!(change.pat || change.selfRelease) ||
      (pr.title === title && pr.body?.startsWith(marker + '\n'))) &&
    pr.user?.login === change.actor &&
    pr.head.repo?.full_name === owner + '/' + change.repo &&
    pr.head.ref === ref &&
    pr.base.ref === change.branch &&
    pr.base.sha === change.base &&
    isSha(pr.head.sha)
  );
}
export async function fresh(get: Api, change: Change, s: Sources | EngineOnlySources) {
  assert((await head(get, engine, 'main')) === (s.execution ?? s.engine.sha), 'source-changed');
  if (s.selection !== 'engine')
    assert((await head(get, native, 'main')) === s.native.sha, 'source-changed');
  if (s.release) {
    const { catalog, read } = s.release;
    const known = new Map(catalog.releases.map(({ tag, sha }) => [tag, sha]));
    const next = await lookupReleases(read, known);
    assert(
      next?.latest.tag === catalog.latest.tag && next.latest.sha === catalog.latest.sha,
      'source-changed',
    );
    await verifyReleaseSources(get, s);
  }
  if ((await head(get, change.repo, change.branch)) !== change.base)
    throw new Blocked('base-advanced');
}
async function writeTree(get: Api, path: string, baseTree: string, changes: Files) {
  const tree = (
    await get(path + 'git/trees', 'POST', {
      base_tree: baseTree,
      tree: [...changes].map(([path, content]) => ({
        path,
        mode: '100644',
        type: 'blob',
        content,
      })),
    })
  ).sha;
  assert(isSha(tree));
  return tree;
}

const absent = Symbol('absent');
// Sends a write once. If its result is unknown, reads the actual state instead of sending again.
// look returns the applied value, absent, or undefined when neither can be shown.
async function settle<T>(
  operation: string,
  send: () => Promise<any>,
  accept: (response: any) => T | undefined,
  look: () => Promise<T | typeof absent | undefined>,
): Promise<T> {
  let cause: GitHubFailure;
  try {
    const value = accept(await send());
    if (value !== undefined) return value;
    cause = new GitHubFailure('invalid-response', operation, 'fields');
  } catch (error) {
    if (rejected(error)) throw error;
    cause =
      error instanceof GitHubFailure ? error : new GitHubFailure(diagnostic(error), operation);
  }
  // The request may still be running when its response is lost, so absence is read three times.
  for (const wait of [0, 2000, 4000]) {
    if (wait) await clock.sleep(wait);
    let seen;
    try {
      seen = await look();
    } catch (error) {
      cause.readback = error;
    }
    if (seen === undefined) {
      cause.outcome = 'unconfirmed';
      throw cause;
    }
    if (seen !== absent) {
      console.log({ code: 'write-confirmed', operation, cause: cause.code });
      return seen as T;
    }
  }
  cause.outcome = 'not-applied';
  throw cause;
}
// undefined means that the branch does not exist. A longer name with this prefix is not it.
async function tip(get: Api, path: string, ref: string): Promise<string | undefined> {
  const refs = await get(path + 'git/matching-refs/heads/' + ref);
  const found = refs.filter((r: any) => r.ref === 'refs/heads/' + ref);
  if (found.length !== refs.length || found.length > 1) throw new Blocked('branch-exists');
  if (found.length) assert(isSha(found[0].object?.sha));
  return found[0]?.object.sha;
}
async function openPull(get: Api, c: Change, ref: string, sha: string) {
  const path = prefix(c.repo);
  const { title, marker, summary } = proposal(c);
  return settle(
    'create-pull',
    () =>
      get(path + 'pulls', 'POST', {
        base: c.branch,
        head: ref,
        title,
        body: marker + '\n' + summary,
      }),
    (pr) => (positive(pr?.number) ? pr : undefined),
    async () => {
      const pulls = await get(path + 'pulls?state=open&per_page=100');
      const found = managedPulls(pulls, c);
      if (pulls.length >= 100 || found.length > 1) return;
      if (!found.length) return absent;
      return owned(found[0], c, ref) && found[0].head.sha === sha ? found[0] : undefined;
    },
  );
}
// An earlier run may have created the branch and stopped before its PR. Resume only from the
// single commit this account made on the same base, and never after a person closed its PR.
async function leftover(get: Api, c: Change, ref: string, sha: string) {
  const path = prefix(c.repo);
  const past = await get(path + 'pulls?state=all&head=' + owner + ':' + ref + '&per_page=100');
  if (past.length) throw new Blocked('branch-exists');
  const diff = await get(path + 'compare/' + c.base + '...' + sha);
  const [commit] = diff.commits;
  if (
    diff.status !== 'ahead' ||
    diff.total_commits !== 1 ||
    diff.commits.length !== 1 ||
    commit.sha !== sha ||
    commit.parents.length !== 1 ||
    commit.parents[0].sha !== c.base ||
    commit.author?.login !== c.actor ||
    commit.committer?.login !== c.actor ||
    commit.commit.message !== proposal(c).title
  )
    throw new Blocked('branch-exists');
  return { sha, tree: commit.commit.tree.sha as string };
}

type ComparedFile = { filename: string; sha: string };

// Rebuild the old proposal from the product base, never from candidate code.
// Comparing the entire tree also covers file modes, deletions and unlisted files.
async function matchesPrevious(
  get: Api,
  c: Change,
  s: Sources,
  files: ComparedFile[],
  baseTree: string,
  previous: string,
) {
  if (!files?.length || files.length >= 300) return false;
  const path = prefix(c.repo);
  async function pin(name: string, pattern: RegExp, current: Sources['engine']) {
    const file = files.find((f) => f.filename === name);
    if (!file) return;
    if (!isSha(file.sha)) throw new Blocked('pat-pr-changed');
    const blob = await get(path + 'git/blobs/' + file.sha);
    if (blob.encoding !== 'base64' || blob.size >= 1024 * 1024) throw new Blocked('pat-pr-changed');
    const value = Buffer.from(blob.content, 'base64').toString('utf8').match(pattern)?.[1];
    if (!isSha(value)) throw new Blocked('pat-pr-changed');
    // changed also checks ancestry, even for a sync-only release.
    if (value !== current.sha) await current.changed(value);
    return value;
  }
  const enginePin = await pin(
    '.github/workflows/ai-development.yml',
    /^\s*(?:- )?uses: han41858\/ai-dev-workflows@([a-f0-9]+)\s*$/m,
    s.engine,
  );
  const nativePin = await pin('AGENTS.md', /^<!-- ai-native:begin ([a-f0-9]+) -->$/m, s.native);
  if (!enginePin && !nativePin) return false;
  const { changes } = await snapshot(get, c.repo, c.base, {
    engine: { sha: enginePin ?? s.engine.sha, changed: async () => !!enginePin },
    native: { ...s.native, sha: nativePin ?? s.native.sha, changed: async () => !!nativePin },
  });
  // Legacy engine-only proposals predate synchronization of the guide.
  if (enginePin && !nativePin && !files.some((f) => f.filename === 'docs/ai-development.md'))
    changes.delete('docs/ai-development.md');
  return changes.size > 0 && (await writeTree(get, path, baseTree, changes)) === previous;
}

// Merge-only must not POST a Git tree. Verify every leaf and its mode against the base.
async function matchesPlan(get: Api, path: string, c: Change, tree: string) {
  async function leaves(ref: string) {
    const result = await get(path + 'git/trees/' + ref + '?recursive=1');
    assert(result.truncated === false, 'tree-mismatch');
    const files = new Map<string, string>();
    for (const entry of result.tree)
      if (entry.type !== 'tree') files.set(entry.path, entry.mode + ':' + entry.sha);
    return files;
  }
  const expected = await leaves(c.base);
  const actual = await leaves(tree);
  for (const [name, content] of c.changes) {
    const hash = createHash(tree.length === 64 ? 'sha256' : 'sha1')
      .update('blob ' + Buffer.byteLength(content) + '\0')
      .update(content)
      .digest('hex');
    expected.set(name, '100644:' + hash);
  }
  return (
    actual.size === expected.size &&
    [...expected].every(([name, value]) => actual.get(name) === value)
  );
}

export async function publish(
  get: Api,
  c: Change,
  s: Sources | EngineOnlySources,
  mergeOnly = false,
  observePR?: (pr: any, created: boolean) => void,
): Promise<Pending | undefined> {
  const path = prefix(c.repo);
  const prSpec = proposal(c);
  if (c.selfRelease) assert(c.repo === engine && c.branch === 'main' && s.selection === 'engine');
  const ref = prSpec.refPrefix + c.base;
  const pulls = await get(path + 'pulls?state=open&per_page=100');
  assert(pulls.length < 100);
  const existing = managedPulls(pulls, c);
  assert(existing.length <= 1);
  let pr = existing[0];
  observePR?.(pr, false);
  if (mergeOnly && !pr) return;
  let parent = c.base;
  let previous = '';
  let files: ComparedFile[] = [];
  let left: Awaited<ReturnType<typeof leftover>> | undefined;
  if (pr) {
    if (
      pr.user?.login === c.actor &&
      pr.base.ref === c.branch &&
      isSha(pr.head.ref.slice(prSpec.refPrefix.length)) &&
      (pr.head.ref !== ref || pr.base.sha !== c.base)
    )
      throw new Blocked('base-advanced');
    assert(owned(pr, c, ref), 'unowned-pr');
    parent = pr.head.sha;
    const diff = await get(path + 'compare/' + c.base + '...' + parent);
    assert(
      diff.status === 'ahead' &&
        diff.total_commits === diff.commits.length &&
        diff.commits.every(
          (x: any) =>
            x.author?.login === c.actor && x.committer?.login === c.actor && x.parents.length === 1,
        ),
      'untrusted-history',
    );
    if (c.pat || c.selfRelease) {
      let expected = c.base;
      for (const commit of diff.commits) {
        if (
          !isSha(commit.sha) ||
          commit.parents[0].sha !== expected ||
          commit.commit.message !== proposal(c).title
        )
          throw new Blocked('pat-pr-changed');
        expected = commit.sha;
      }
      if (!diff.total_commits || expected !== parent) throw new Blocked('pat-pr-changed');
      files = diff.files;
    }
    previous = diff.commits.at(-1).commit.tree.sha;
  } else {
    const existing = await tip(get, path, ref);
    if (existing) left = await leftover(get, c, ref, existing);
  }
  await fresh(get, c, s);
  if (mergeOnly || (pr && s.selection && s.selection !== 'both')) {
    assert(isSha(previous) && Number.isSafeInteger(pr.number), 'tree-mismatch');
    if (!(await matchesPlan(get, path, c, previous))) throw new Blocked('stale-proposal');
    return { ...c, number: pr.number, ref, sha: parent, tree: previous };
  }
  const baseTree = (await get(path + 'git/commits/' + c.base)).tree.sha;
  const tree = await writeTree(get, path, baseTree, c.changes);
  let sha = parent;
  if (c.pat && pr && previous !== tree) {
    if (
      !s.native ||
      !(await matchesPrevious(get, c, { ...s, native: s.native }, files, baseTree, previous))
    )
      throw new Blocked('pat-pr-changed');
    await fresh(get, c, s);
    const current = await get(path + 'pulls/' + pr.number);
    if (!owned(current, c, ref) || current.head.sha !== parent) throw new Blocked('pat-pr-changed');
  }
  if (left) {
    // Another source version or a manual edit produces a different tree.
    if (left.tree !== tree) throw new Blocked('branch-exists');
    sha = left.sha;
    pr = await openPull(get, c, ref, sha);
  } else if (previous !== tree) {
    sha = (
      await get(path + 'git/commits', 'POST', { message: prSpec.title, tree, parents: [parent] })
    ).sha;
    assert(isSha(sha));
    const moved = (r: any) => (r?.object?.sha === sha ? sha : undefined);
    const now = (before?: string) => async () => {
      const current = await tip(get, path, ref);
      return current === sha ? sha : current === before ? absent : undefined;
    };
    if (pr)
      await settle(
        'update-ref',
        () => get(path + 'git/refs/heads/' + ref, 'PATCH', { sha, force: false }),
        moved,
        now(parent),
      );
    else {
      await settle(
        'create-ref',
        () => get(path + 'git/refs', 'POST', { ref: 'refs/heads/' + ref, sha }),
        moved,
        now(),
      );
      pr = await openPull(get, c, ref, sha);
    }
  }
  if (!existing.length) observePR?.(pr, true);
  assert(Number.isSafeInteger(pr.number));
  return { ...c, number: pr.number, ref, sha, tree };
}

export function changesRequested(reviews: any[]) {
  const latest = new Map<string, string>();
  for (const r of reviews) {
    const { id, login } = r?.user ?? {};
    // One ID under two names is not the same reviewer.
    const reviewer = JSON.stringify([id, login]);
    if (!id && !login) {
      if (r?.state === 'CHANGES_REQUESTED') return true;
      continue;
    }
    if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state))
      latest.set(reviewer, r.state);
  }
  return [...latest.values()].includes('CHANGES_REQUESTED');
}

export async function checks(get: Api, p: Pending, d: Detail = {}) {
  const path = prefix(p.repo);
  if (p.guidanceOnly) return guidanceChecks(get, p, d);
  assert(p.ci && p.ci.jobs.length);
  for (const ci of [p.ci, { workflow: 'ai-compatibility.yml', jobs: ['자동 개발 호환성'] }]) {
    d.check = ci === p.ci ? '제품 CI' : '자동 개발 호환성';
    delete d.id;
    const data = await get(
      path +
        'actions/workflows/' +
        encodeURIComponent(ci.workflow) +
        '/runs?event=pull_request&head_sha=' +
        p.sha,
    );
    const run = data.workflow_runs[0];
    identifyRun(d, run);
    if (!run || run.status !== 'completed') return false;
    verifyRun(d, run, p, ci.workflow);
    success(d, run.conclusion);
    requireCheck(
      d,
      Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0,
      '시도 미확인',
      '실행 시도 번호 확인',
    );
    const result = await get(path + 'actions/runs/' + run.id + '/jobs?per_page=100');
    completeList(d, result, 'jobs');
    for (const name of ci.jobs) {
      const matches = result.jobs.filter((j: any) => j.name === name);
      requireCheck(
        d,
        matches.length === 1,
        matches.length ? '필수 작업 중복' : '필수 작업 누락',
        '설정된 작업명과 실행 목록 대조',
        'ci-jobs',
      );
      const job = matches[0];
      requireCheck(
        d,
        job.head_sha === p.sha,
        '작업 HEAD 불일치 또는 미확인',
        '작업과 PR HEAD 대조',
        'ci-jobs',
      );
      requireCheck(
        d,
        job.run_id === run.id,
        '작업의 실행 번호 불일치 또는 미확인',
        '작업과 조회한 실행 대조',
        'ci-jobs',
      );
      requireCheck(
        d,
        job.run_attempt === run.run_attempt,
        '작업 시도 불일치 또는 미확인',
        '최신 시도 확인',
        'ci-jobs',
      );
      requireCheck(d, job.status === 'completed', '작업 완료 미확인', '작업 상태 확인', 'ci-jobs');
      success(d, job.conclusion, true);
    }
  }
  return true;
}
export async function merge(
  get: Api,
  p: Pending,
  s: Sources | EngineOnlySources,
  onStage?: (stage: 'checks' | 'merge') => void,
  d: Detail = {},
) {
  if (p.releaseKind === 'pr-only' || (s.release && !p.guidanceOnly && !p.releaseKind))
    throw new Blocked('release-manual');
  onStage?.('checks');
  if (!(await checks(get, p, d))) return false;
  onStage?.('merge');
  const path = prefix(p.repo);
  const commit = await get(path + 'git/commits/' + p.sha);
  assert(commit.tree.sha === p.tree, 'tree-mismatch');
  const reviews = await get(path + 'pulls/' + p.number + '/reviews?per_page=100');
  if (reviews.length >= 100) throw new Blocked('review-limit');
  if (changesRequested(reviews)) throw new Blocked('review-requested');
  for (const file of p.guidanceOnly ? [] : ['ai-development.yml', 'ai-reconcile.yml']) {
    const data = await get(path + 'actions/workflows/' + file + '/runs?per_page=100');
    assert(data.workflow_runs.length < 100 || data.workflow_runs.at(-1).status === 'completed');
    if (data.workflow_runs.some((r: any) => r.status !== 'completed')) return false;
  }
  await fresh(get, p, s);
  const pr = await get(path + 'pulls/' + p.number);
  if (pr.base.sha !== p.base) throw new Blocked('base-advanced');
  assert(owned(pr, p, p.ref) && pr.head.sha === p.sha, 'unowned-pr');
  if (pr.mergeable === null || pr.mergeable_state === 'unstable') return false;
  assert(pr.mergeable === true && pr.mergeable_state === 'clean', 'merge-policy');
  const merged = await settle(
    'merge-pull',
    () => get(path + 'pulls/' + p.number + '/merge', 'PUT', { sha: p.sha, merge_method: 'squash' }),
    (r) => (r?.merged === true && isSha(r.sha) ? (r.sha as string) : undefined),
    async () => {
      const now = await get(path + 'pulls/' + p.number);
      if (now.merged === false) return absent;
      return now.merged === true && now.head?.sha === p.sha && isSha(now.merge_commit_sha)
        ? now.merge_commit_sha
        : undefined;
    },
  );
  try {
    assert((await get(path + 'git/commits/' + merged)).tree.sha === p.tree, 'merge-result');
    assert((await head(get, p.repo, p.branch)) === merged, 'merge-result');
  } catch (error) {
    // The merge itself is confirmed. Only its verification failed.
    if (error instanceof GitHubFailure) error.outcome = 'applied';
    throw error;
  }
  return true;
}
