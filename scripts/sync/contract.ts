import { isSha, positive } from '../../src/policy.ts';

// Fields this tool reads from a successful response. A missing one must stop the target here,
// where the failed operation is still known, instead of being read as a normal value.
const object = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: any) => typeof v === 'string';
const named = (v: any) => text(v) && v.trim() !== '';
const list = (v: any, valid: (item: any) => boolean = () => true) =>
  Array.isArray(v) && v.every((item) => object(item) && valid(item));
const pull = (v: any) =>
  positive(v.number) &&
  named(v.state) &&
  typeof v.draft === 'boolean' &&
  named(v.head?.ref) &&
  isSha(v.head.sha) &&
  named(v.base?.ref) &&
  isSha(v.base.sha);
const onePull = (v: any) =>
  pull(v) &&
  typeof v.merged === 'boolean' &&
  (v.mergeable === null || typeof v.mergeable === 'boolean') &&
  named(v.mergeable_state);
const reference = (v: any) => named(v.ref) && isSha(v.object?.sha);
const repository = (v: any) => named(v.name) && named(v.owner?.login);

// A null status is a run that has not completed, which already counts as waiting.
const runs = (v: any) => list(v.workflow_runs, (r) => r.status === null || named(r.status));

const contracts: Record<string, (v: any) => boolean> = {
  identify: (v) => named(v.login) && named(v.type),
  'list-repos': (v) => list(Array.isArray(v) ? v : v.repositories, repository),
  'read-repo': (v) => named(v.name) && named(v.default_branch),
  'list-pulls': (v) => list(v, pull),
  'read-pull': onePull,
  'list-reviews': (v) => list(v, (r) => named(r.state)),
  'source-pulls': (v) =>
    list(
      v,
      (p) => named(p.base?.ref) && named(p.base.repo?.full_name) && p.merged_at !== undefined,
    ),
  'read-head': (v) => isSha(v.sha),
  compare: (v) =>
    named(v.status) &&
    Number.isSafeInteger(v.total_commits) &&
    list(v.files, (f) => named(f.filename)) &&
    list(v.commits, (c) => isSha(c.sha) && isSha(c.commit?.tree?.sha) && list(c.parents)),
  'read-file': (v) => text(v.content) && named(v.encoding),
  'list-refs': (v) => list(v, reference),
  'read-commit': (v) => isSha(v.tree?.sha),
  'read-tree': (v) =>
    typeof v.truncated === 'boolean' &&
    list(v.tree, (e) => named(e.path) && named(e.mode) && named(e.type) && isSha(e.sha)),
  'read-blob': (v) => text(v.content) && named(v.encoding) && Number.isSafeInteger(v.size),
  'branch-rules': (v) =>
    list(
      v,
      (r) =>
        named(r.type) &&
        (r.type !== 'required_status_checks' || list(r.parameters?.required_status_checks)),
    ),
  'list-runs': runs,
  'list-workflow-runs': runs,
  'list-jobs': (v) => list(v.jobs),
  'create-tree': (v) => isSha(v.sha),
  'create-commit': (v) => isSha(v.sha),
  'create-ref': reference,
  'update-ref': reference,
  'create-pull': pull,
  'merge-pull': (v) => v.merged === true && isSha(v.sha),
};
export function complete(operation: string, value: unknown) {
  if (value === null || typeof value !== 'object') return false;
  return contracts[operation]?.(value) ?? true;
}
