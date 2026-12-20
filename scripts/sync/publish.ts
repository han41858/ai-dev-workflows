import { Blocked } from './diagnostics.ts';
import { strict as assert } from 'node:assert';
import { type Api, prefix, owner, engine, native, head } from './github.ts';
import type { Files, Sources } from './plan.ts';
import { isSha } from '../../src/policy.ts';

type CI = { workflow: string; jobs: string[] };
export type Change = {
  repo: string;
  branch: string;
  base: string;
  changes: Files;
  ci?: CI;
  actor: string;
  pat?: boolean;
};
type Pending = Change & { number: number; sha: string; ref: string; tree: string };
const title = '🔄 자동 개발: 공통 엔진·지침 동기화';
const marker = '<!-- ai-dev-workflows:sync-v1 -->';
export function owned(pr: any, change: Change, ref: string) {
  return (
    pr.state === 'open' &&
    !pr.draft &&
    (!change.pat || (pr.title === title && pr.body?.startsWith(marker + '\n'))) &&
    pr.user.login === change.actor &&
    pr.head.repo.full_name === owner + '/' + change.repo &&
    pr.head.ref === ref &&
    pr.base.ref === change.branch &&
    pr.base.sha === change.base &&
    isSha(pr.head.sha)
  );
}
export async function fresh(get: Api, change: Change, s: Sources) {
  assert((await head(get, engine, 'main')) === s.engine.sha, 'source-changed');
  assert((await head(get, native, 'main')) === s.native.sha, 'source-changed');
  if ((await head(get, change.repo, change.branch)) !== change.base)
    throw new Blocked('base-advanced');
}
export async function publish(get: Api, c: Change, s: Sources): Promise<Pending> {
  const path = prefix(c.repo);
  const ref = 'sync/common-' + c.base;
  const pulls = await get(path + 'pulls?state=open&per_page=100');
  assert(pulls.length < 100);
  const existing = pulls.filter(
    (p: any) =>
      p.head.repo?.full_name === owner + '/' + c.repo && p.head.ref.startsWith('sync/common-'),
  );
  assert(existing.length <= 1);
  let pr = existing[0];
  let parent = c.base;
  let previous = '';
  if (pr) {
    if (
      pr.user.login === c.actor &&
      pr.base.ref === c.branch &&
      isSha(pr.head.ref.slice('sync/common-'.length)) &&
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
    if (c.pat) {
      const first = diff.commits[0];
      if (
        diff.total_commits !== 1 ||
        first.sha !== parent ||
        first.parents[0].sha !== c.base ||
        first.commit.message !== title
      )
        throw new Blocked('pat-pr-changed');
    }
    previous = diff.commits.at(-1).commit.tree.sha;
  } else {
    const refs = await get(path + 'git/matching-refs/heads/' + ref);
    if (refs.length) throw new Blocked('branch-exists');
  }
  await fresh(get, c, s);
  const baseTree = (await get(path + 'git/commits/' + c.base)).tree.sha;
  const tree = (
    await get(path + 'git/trees', 'POST', {
      base_tree: baseTree,
      tree: [...c.changes].map(([path, content]) => ({
        path,
        mode: '100644',
        type: 'blob',
        content,
      })),
    })
  ).sha;
  assert(isSha(tree));
  let sha = parent;
  if (c.pat && pr && previous !== tree) throw new Blocked('pat-pr-changed');
  if (previous !== tree) {
    sha = (await get(path + 'git/commits', 'POST', { message: title, tree, parents: [parent] }))
      .sha;
    assert(isSha(sha));
    if (pr) await get(path + 'git/refs/heads/' + ref, 'PATCH', { sha, force: false });
    else {
      await get(path + 'git/refs', 'POST', { ref: 'refs/heads/' + ref, sha });
      pr = await get(path + 'pulls', 'POST', {
        base: c.branch,
        head: ref,
        title,
        body:
          marker +
          '\n' +
          '관리 대상의 변경분만 반영합니다. 현재 커밋의 제품 CI와 호환성 검사를 확인하세요.',
      });
    }
  }
  assert(Number.isSafeInteger(pr.number));
  return { ...c, number: pr.number, ref, sha, tree };
}

export async function checks(get: Api, p: Pending) {
  const path = prefix(p.repo);
  assert(p.ci && p.ci.jobs.length);
  for (const ci of [p.ci, { workflow: 'ai-compatibility.yml', jobs: ['자동 개발 호환성'] }]) {
    const data = await get(
      path +
        'actions/workflows/' +
        encodeURIComponent(ci.workflow) +
        '/runs?event=pull_request&head_sha=' +
        p.sha,
    );
    const run = data.workflow_runs[0];
    if (!run || run.status !== 'completed') return false;
    assert(
      run.conclusion === 'success' &&
        run.head_sha === p.sha &&
        run.head_branch === p.ref &&
        run.event === 'pull_request' &&
        run.head_repository.full_name === owner + '/' + p.repo &&
        run.path === '.github/workflows/' + ci.workflow,
      'ci-run',
    );
    const { jobs, total_count } = await get(path + 'actions/runs/' + run.id + '/jobs?per_page=100');
    assert(
      total_count === jobs.length &&
        ci.jobs.every(
          (name) =>
            jobs.filter((j: any) => j.name === name).length === 1 &&
            jobs.some((j: any) => j.name === name && j.conclusion === 'success'),
        ),
      'ci-jobs',
    );
  }
  return true;
}
export async function merge(
  get: Api,
  p: Pending,
  s: Sources,
  approved: string,
  onStage?: (stage: 'checks' | 'merge') => void,
) {
  onStage?.('checks');
  assert(approved === s.engine.sha + ':' + s.native.sha);
  if (!(await checks(get, p))) return false;
  onStage?.('merge');
  const path = prefix(p.repo);
  const commit = await get(path + 'git/commits/' + p.sha);
  assert(commit.tree.sha === p.tree, 'tree-mismatch');
  const reviews = await get(path + 'pulls/' + p.number + '/reviews?per_page=100');
  if (reviews.length >= 100) throw new Blocked('review-limit');
  if (reviews.some((r: any) => r.state === 'CHANGES_REQUESTED'))
    throw new Blocked('review-requested');
  for (const file of ['ai-development.yml', 'ai-reconcile.yml']) {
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
  const result = await get(path + 'pulls/' + p.number + '/merge', 'PUT', {
    sha: p.sha,
    merge_method: 'squash',
  });
  assert(result.merged && isSha(result.sha), 'merge-result');
  assert((await get(path + 'git/commits/' + result.sha)).tree.sha === p.tree);
  assert((await head(get, p.repo, p.branch)) === result.sha);
  return true;
}
