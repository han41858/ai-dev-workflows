import { AssertionError } from 'node:assert';

export class Blocked extends Error {
  constructor(
    reason:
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
