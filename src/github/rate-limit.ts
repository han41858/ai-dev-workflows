import { Halt } from '../policy.ts';

export class RateLimitError extends Halt {
  retryAt: number;
  kind: 'primary' | 'secondary';
  // Set by the client only when GitHub answered this very write with a limit refusal.
  refused = false;
  constructor(retryAt: number, kind: 'primary' | 'secondary') {
    super('github_rate_limit', 'GitHub API 한도 초기화를 기다립니다.');
    this.retryAt = retryAt;
    this.kind = kind;
  }
}

// Several fallback reads are due, but no reply shows whether REST can cover them.
// This is a wait, not a decision for a person.
export class RestUnverified extends RateLimitError {
  constructor() {
    super(Date.now() + 60000, 'secondary');
    this.code = 'completion_unverified';
    this.message = '개별 재조회에 필요한 REST 여력이 확인되지 않았습니다.';
  }
}

// A secondary limit may have no Retry-After. GitHub specifies at least a minute then.
// An ordinary permission denial can also have a reset header, so never rely on that alone.
export async function rateLimit(
  response: Pick<Response, 'status' | 'headers' | 'json'>,
  now: number,
  errors?: unknown,
) {
  const { status, headers } = response;
  const graph = status === 200 && Array.isArray(errors) && errors.length > 0;
  if (!graph && status !== 403 && status !== 429) return;
  const exhausted = headers?.get?.('x-ratelimit-remaining') === '0';
  const after = headers?.get?.('retry-after') ?? null;
  const secondary = /secondary rate limit|abuse detection|abuse rate limit/i;
  let abuse =
    graph && errors.some((e) => typeof e?.message === 'string' && secondary.test(e.message));
  const limited =
    graph &&
    errors.some(
      (e) =>
        e?.type === 'RATE_LIMITED' ||
        e?.extensions?.code === 'RATE_LIMITED' ||
        (typeof e?.message === 'string' && /api rate limit exceeded/i.test(e.message)),
    );
  if (graph && !exhausted && !abuse && !limited && after === null) return;
  if (!graph)
    try {
      const { message } = await response.json();
      abuse = typeof message === 'string' && secondary.test(message);
    } catch {
      // The headers still decide.
    }
  if (status === 403 && !exhausted && !abuse && after === null) return;
  // Both limits can apply to one reply. Only a secondary one also covers the other API,
  // so its signals win over an empty primary quota. The later of the two times counts.
  const primary = (exhausted || limited) && !abuse && after === null;
  const reset =
    exhausted || limited || (status === 429 && !after) ? headers?.get?.('x-ratelimit-reset') : null;
  const stamp = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : 0;
  const delay = after && /^\d+$/.test(after) ? Number(after) * 1000 : 0;
  const until = Math.max(stamp, now + delay);
  const retryAt =
    Number.isSafeInteger(until) && until > now && until <= 8640000000000000 ? until : now + 60000;
  return new RateLimitError(retryAt, primary ? 'primary' : 'secondary');
}

// REST core and GraphQL have separate primary quotas. A secondary limit covers both.
export const primaryLimit = (error: unknown): error is RateLimitError =>
  error instanceof RateLimitError && error.kind === 'primary';

// Do not spend the last requests on a reservation when its write cannot follow.
// This lower bound cannot exclude concurrent consumption by another job.
export function requireRest(api: { restRemaining?: number; restReset?: number }, minimum: number) {
  if (api.restRemaining === undefined || api.restRemaining >= minimum) return;
  const now = Date.now();
  if (api.restReset && api.restReset <= now) return;
  throw new RateLimitError(api.restReset ?? now + 60000, 'primary');
}
