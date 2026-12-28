import { isSha, positive } from '../../src/policy.ts';

// Fields this tool reads from a successful response. A missing one must stop the target here,
// where the failed operation is still known, instead of being read as a normal value.
const object = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: any) => typeof v === 'string';
const named = (v: any) => text(v) && v.trim() !== '';
// Names compared exactly. Extra whitespace would make a match silently fail.
const exact = (v: any) => named(v) && v === v.trim();
const flag = (v: any) => typeof v === 'boolean';
const time = (v: any) =>
  text(v) &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);
const reviewStates = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'];
// A deleted account is null. Otherwise the approval and the request must name their own author.
const reviewer = (v: any) => v === null || (object(v) && positive(v.id) && exact(v.login));
const list = (v: any, valid: (item: any) => boolean = () => true) =>
  Array.isArray(v) && v.every((item) => object(item) && valid(item));
const pull = (v: any) =>
  positive(v.number) &&
  ['open', 'closed'].includes(v.state) &&
  flag(v.draft) &&
  time(v.created_at) &&
  exact(v.head?.ref) &&
  isSha(v.head.sha) &&
  exact(v.base?.ref) &&
  isSha(v.base.sha);
const onePull = (v: any) =>
  pull(v) &&
  flag(v.merged) &&
  (v.mergeable === null || flag(v.mergeable)) &&
  exact(v.mergeable_state);
const reference = (v: any) => exact(v.ref) && isSha(v.object?.sha);
// These flags exclude a repository from writes, so a missing one is not the same as false.
const repository = (v: any) =>
  exact(v.name) &&
  exact(v.owner?.login) &&
  Number.isSafeInteger(v.size) &&
  [v.archived, v.disabled, v.fork].every(flag);
const mergedPull = (v: any) =>
  exact(v.base?.ref) &&
  exact(v.base.repo?.full_name) &&
  (v.merged_at === null || (time(v.merged_at) && isSha(v.merge_commit_sha)));

// Only a completed run or job has a conclusion. Any other pair would let unfinished work count
// as a success, or a finished one as still running. A null status has not completed.
const progress = (v: any) =>
  v.status === 'completed'
    ? exact(v.conclusion)
    : (v.status === null || exact(v.status)) && v.conclusion === null;
// The ID and the attempt select the jobs that are read next.
const runs = (v: any) =>
  list(
    v.workflow_runs,
    (r) =>
      progress(r) &&
      positive(r.id) &&
      positive(r.run_attempt) &&
      isSha(r.head_sha) &&
      time(r.created_at) &&
      (!Array.isArray(r.pull_requests) || list(r.pull_requests, (p) => positive(p.number))),
  );

const contracts: Record<string, (v: any, path: string) => boolean> = {
  identify: (v) => exact(v.login) && exact(v.type),
  // A user token lists repositories directly, an installation token inside an object.
  'list-repos': (v, path) =>
    path.startsWith('user/') ? list(v, repository) : list(v.repositories, repository),
  'read-repo': (v) => exact(v.name) && exact(v.default_branch),
  'list-pulls': (v) => list(v, pull),
  'read-pull': onePull,
  'list-reviews': (v) => list(v, (r) => reviewStates.includes(r.state) && reviewer(r.user)),
  'source-pulls': (v) => list(v, mergedPull),
  'read-head': (v) => isSha(v.sha),
  compare: (v) =>
    exact(v.status) &&
    Number.isSafeInteger(v.total_commits) &&
    list(v.files, (f) => named(f.filename)) &&
    list(v.commits, (c) => isSha(c.sha) && isSha(c.commit?.tree?.sha) && list(c.parents)),
  'read-file': (v) => text(v.content) && exact(v.encoding),
  'list-refs': (v) => list(v, reference),
  'read-commit': (v) => isSha(v.tree?.sha),
  'read-tree': (v) =>
    flag(v.truncated) &&
    list(
      v.tree,
      (e) =>
        named(e.path) &&
        exact(e.mode) &&
        exact(e.type) &&
        isSha(e.sha) &&
        (e.type !== 'blob' || Number.isSafeInteger(e.size)),
    ),
  'read-blob': (v) => text(v.content) && exact(v.encoding) && Number.isSafeInteger(v.size),
  'branch-rules': (v) =>
    list(
      v,
      (r) =>
        exact(r.type) &&
        (r.type !== 'required_status_checks' || list(r.parameters?.required_status_checks)),
    ),
  'list-runs': runs,
  'list-workflow-runs': runs,
  'list-jobs': (v) =>
    list(
      v.jobs,
      (j) =>
        named(j.name) &&
        progress(j) &&
        isSha(j.head_sha) &&
        positive(j.run_id) &&
        positive(j.run_attempt),
    ),
  'create-tree': (v) => isSha(v.sha),
  'create-commit': (v) => isSha(v.sha),
  'create-ref': reference,
  'update-ref': reference,
  'create-pull': pull,
  'merge-pull': (v) => v.merged === true && isSha(v.sha),
};
export function complete(operation: string, path: string, value: unknown) {
  if (value === null || typeof value !== 'object') return false;
  return contracts[operation]?.(value, path) ?? true;
}
