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
          /^ +at .*\/src\/((?:github\/client|development|pipeline|session|workspace|providers|reconcile|cli)\.ts:\d{1,6}:\d{1,5})\)?$/m,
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
