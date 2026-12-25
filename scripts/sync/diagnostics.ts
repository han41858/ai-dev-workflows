import { AssertionError } from 'node:assert';

export class Blocked extends Error {
  constructor(
    reason:
      | 'no-ci'
      | 'stale-proposal'
      | 'base-advanced'
      | 'branch-exists'
      | 'pat-pr-changed'
      | 'review-requested'
      | 'review-limit'
      | 'document-pin-conflict',
  ) {
    super(reason);
  }
}

// Assertion messages may include product text, file paths or API data.
const codes = new Set([
  'invalid-auth',
  'unexpected-actor',
  'source-ci',
  'source-ci-pending',
  'source-not-merged',
  'source-changed',
  'engine-pin',
  'guidance-modified',
  'configuration',
  'unowned-pr',
  'untrusted-history',
  'ci-run',
  'ci-jobs',
  'tree-mismatch',
  'merge-policy',
  'merge-result',
  'no-targets',
  'token-missing',
  'invalid-mode',
]);
export function diagnostic(error: unknown) {
  if (error instanceof Blocked) return error.message;
  if (error instanceof AssertionError) {
    if (codes.has(error.message) || /^github-[45]\d\d$/.test(error.message)) return error.message;
    return 'validation';
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  return 'unexpected';
}

// Only constant labels may reach the public workflow log.
const operations: [RegExp, string][] = [
  [/^GET user$/, 'identify'],
  [/^GET (user|installation)\/repos(itories)?$/, 'list-repos'],
  [/^GET $/, 'read-repo'],
  [/^GET pulls$/, 'list-pulls'],
  [/^GET pulls\/\d+$/, 'read-pull'],
  [/^GET pulls\/\d+\/reviews$/, 'list-reviews'],
  [/^GET commits\/[^/]+\/pulls$/, 'source-pulls'],
  [/^GET commits\//, 'read-head'],
  [/^GET compare\//, 'compare'],
  [/^GET contents\//, 'read-file'],
  [/^GET git\/matching-refs\//, 'list-refs'],
  [/^GET git\/commits\//, 'read-commit'],
  [/^GET git\/trees\//, 'read-tree'],
  [/^GET git\/blobs\//, 'read-blob'],
  [/^GET rules\/branches\//, 'branch-rules'],
  [/^GET actions\/runs$/, 'list-runs'],
  [/^GET actions\/workflows\/[^/]+\/runs$/, 'list-workflow-runs'],
  [/^GET actions\/runs\//, 'list-jobs'],
  [/^POST git\/trees$/, 'create-tree'],
  [/^POST git\/commits$/, 'create-commit'],
  [/^POST git\/refs$/, 'create-ref'],
  [/^PATCH git\/refs\//, 'update-ref'],
  [/^POST pulls$/, 'create-pull'],
  [/^PUT pulls\/\d+\/merge$/, 'merge-pull'],
];

function refusal(message: unknown, headers: Headers) {
  const text = typeof message === 'string' ? message : '';
  if (/secondary rate limit|abuse detection/i.test(text)) return 'secondary-rate-limit';
  if (/rate limit exceeded/i.test(text) || headers.get('x-ratelimit-remaining') === '0')
    return 'rate-limit';
  if (/refusing to allow .*create or update workflow/i.test(text)) return 'workflow-denied';
  if (/resource not accessible by personal access token/i.test(text)) return 'pat-denied';
  if (/resource not accessible by integration/i.test(text)) return 'integration-denied';
  if (/protected branch|repository rule violations/i.test(text)) return 'repository-policy';
  if (/bad credentials/i.test(text)) return 'bad-credentials';
  if (
    /^Upgrade to GitHub (?:Pro|Team|Enterprise(?: Cloud)?) or make this repository public to enable this feature\.?$/i.test(
      text,
    )
  )
    return 'plan-required';
  return 'unknown';
}

function accepted(headers: Headers) {
  const value = headers.get('x-accepted-github-permissions');
  if (!value || value.length > 256) return 'unknown';
  // Commas combine requirements. Semicolons separate alternative sets.
  const parts = value.split(/([,;])/).map((part) => part.trim());
  return parts.every(
    (part, i) =>
      i % 2 ||
      /^(actions|checks|contents|metadata|pull_requests|statuses|workflows)=(read|write)$/.test(
        part,
      ),
  )
    ? parts.join('').replace(/[,;]/g, '$& ')
    : 'unknown';
}

class GitHubFailure extends Error {
  operation: string;
  reason: string;
  acceptedPermissions: string;

  constructor(method: string, path: string, response: Response, message: unknown) {
    super('github-' + response.status);
    const route = method + ' ' + path.split('?')[0].replace(/^repos\/[^/]+\/[^/]+\/?/, '');
    this.operation = operations.find(([pattern]) => pattern.test(route))?.[1] ?? 'other';
    this.reason = refusal(message, response.headers);
    this.acceptedPermissions = accepted(response.headers);
  }
}

export async function githubFailure(method: string, path: string, response: Response) {
  const body = await response.json().catch(() => null);
  return new GitHubFailure(method, path, response, body?.message);
}

export function failure(error: unknown) {
  if (!(error instanceof GitHubFailure)) return { code: diagnostic(error) };
  const { operation, reason, acceptedPermissions } = error;
  return { code: error.message, operation, reason, acceptedPermissions };
}

// Scope only controls whether unrelated targets may proceed. The failed target
// always stays failed, including when a different product merges successfully.
export function sharedFailure(error: unknown) {
  const { code, reason } = failure(error);
  return (
    code.startsWith('source-') ||
    code === 'github-401' ||
    code === 'github-429' ||
    reason === 'bad-credentials' ||
    reason === 'rate-limit' ||
    reason === 'secondary-rate-limit'
  );
}
export class SyncGuard {
  stopped = false;
  #failures = 0;
  note(error: unknown, merging: boolean) {
    if (sharedFailure(error)) {
      this.stopped = true;
      return;
    }
    if (!merging || error instanceof Blocked) return;
    const { code, operation, reason } = failure(error);
    if (['ci-run', 'ci-jobs', 'merge-policy'].includes(code)) return;
    if (operation === 'merge-pull' && (code === 'github-405' || code === 'github-409')) return;
    if (operation === 'list-workflow-runs' && code === 'github-404' && reason === 'unknown') return;
    if (operation === 'branch-rules' && code === 'github-403' && reason === 'plan-required') return;
    if (++this.#failures >= 2) this.stopped = true;
  }
}
