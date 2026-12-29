import { editDiagnostics, resultError } from './model/result-error.ts';
// Never serialize arbitrary error messages, URLs, stacks or request data.
const networkCodes = new Set([
  'EPIPE',
  'ECONNRESET',
  'UND_ERR_SOCKET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
export function isNetworkCode(code: string | undefined) {
  return code !== undefined && networkCodes.has(code);
}
const codes = new Set([...networkCodes, 'ENOSPC', 'EACCES', 'ENOENT', 'ABORT_ERR']);
export function errorCode(error: unknown) {
  for (let i = 0; i < 5 && error !== null && typeof error === 'object'; i++) {
    if ('code' in error && typeof error.code === 'string' && codes.has(error.code))
      return error.code;
    if (!('cause' in error)) break;
    error = error.cause;
  }
}
export class GithubUnavailable extends Error {
  readonly code = 'github_unavailable';
}
// A halt ends the job successfully, so the state comment would otherwise be its only record.
export function reportHalt(detail: {
  stage: string;
  phase?: string;
  issue: number;
  status: string;
  code: string;
  budget?: unknown;
  limit?: unknown;
  size?: unknown;
  resultError?: string;
  editDiagnostics?: unknown;
}) {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  console.error(
    JSON.stringify({
      event: 'automation_halt',
      stage: detail.stage,
      phase: detail.phase,
      issue: detail.issue,
      status: detail.status,
      code: detail.code,
      budget:
        typeof detail.budget === 'string' && /^[a-z_]{1,32}$/.test(detail.budget)
          ? detail.budget
          : undefined,
      limit: count(detail.limit),
      size: count(detail.size),
      resultError: resultError(detail.resultError),
      editDiagnostics: editDiagnostics(detail.editDiagnostics),
    }),
  );
}
export function reportError(error: unknown, stage: string, phase?: string) {
  const type =
    error instanceof TypeError
      ? 'TypeError'
      : error instanceof SyntaxError
        ? 'SyntaxError'
        : error instanceof Error
          ? 'Error'
          : 'Unknown';
  const location =
    error instanceof Error && typeof error.stack === 'string'
      ? error.stack.match(
          /^ +at .*\/src\/((?:(?:github|model|v3)\/)?[a-z][a-z0-9-]*\.(?:ts|mjs):\d{1,6}:\d{1,5})\)?$/m,
        )?.[1]
      : undefined;
  console.error(
    JSON.stringify({
      event: error instanceof GithubUnavailable ? error.code : 'execution_error',
      stage,
      phase,
      type,
      code: errorCode(error),
      location,
    }),
  );
}

function timedOut(error: unknown) {
  for (let depth = 0; depth < 5 && error !== null && typeof error === 'object'; depth++) {
    if ('name' in error && error.name === 'TimeoutError') return true;
    if ('code' in error && (error.code === 'ETIMEDOUT' || error.code === 'UND_ERR_CONNECT_TIMEOUT'))
      return true;
    if (!('cause' in error)) break;
    error = error.cause;
  }
  return false;
}

// Only bounded categories reach the public journal. A call site does not prove a provider fault.
export function failureKind(error: unknown, code: string, phase: string) {
  const cause = errorCode(error);
  if (code === 'validation_timeout' || code === 'provider_timeout' || timedOut(error))
    return 'timeout';
  if (cause === 'ABORT_ERR' || (error instanceof Error && error.name === 'AbortError'))
    return 'unknown';
  if (code === 'validation_unavailable' || error instanceof GithubUnavailable || cause)
    return 'environment';
  if (code === 'repeated_validation' || code === 'baseline_failed' || code.startsWith('check_'))
    return 'validation';
  if (code === 'provider_transport' || code === 'invalid_result') return 'model_step';
  if (code === 'execution_error')
    return ['development', 'review', 'revision', 'ci_repair'].includes(phase)
      ? 'model_step'
      : 'unknown';
  return undefined;
}
