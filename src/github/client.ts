import { AsyncLocalStorage } from 'node:async_hooks';
import { rateLimit, RateLimitError } from './rate-limit.ts';
import { setTimeout as delay } from 'node:timers/promises';
import type { HttpCounts } from './http-counts.ts';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { GithubUnavailable, errorCode, isNetworkCode } from '../diagnostic.ts';
import { isSha, positive, Halt, requireThat, type Policy, type Ci } from '../policy.ts';

// Safety observations must work even when the publisher and reader use different tokens.
const freshReads = new AsyncLocalStorage<boolean>();
export const unconditional = <T>(fn: () => T) => freshReads.run(true, fn);

// A short consistency check may read, but must not wait for transport or quota retries.
const readDeadline = new AsyncLocalStorage<AbortSignal>();
export const boundedReads = <T>(signal: AbortSignal, fn: () => T) =>
  readDeadline.run(signal, () => unconditional(fn));

type Reply = Pick<Response, 'ok' | 'status' | 'headers' | 'body' | 'json'>;

// A second fetch can reuse another stale pooled socket. Use a one-shot TLS
// connection for this GET only. https.get never follows redirects.
function freshGet(
  url: string,
  options: { headers: Record<string, string>; signal: AbortSignal },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const receive = (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      const headers = new Headers();
      for (const key of ['x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after', 'etag']) {
        const value = res.headers[key];
        if (typeof value === 'string') headers.set(key, value);
      }
      const ok = status >= 200 && status < 300;
      const empty = !ok || status === 204 || status === 205;
      if (empty) res.resume();
      // Response rejects statuses outside 200-599, so it only carries the body.
      const content = new Response(
        empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>),
      );
      resolve({ ok, status, headers, body: content.body, json: () => content.json() });
    };
    const request = https.get(
      url,
      { headers: options.headers, signal: options.signal, agent: false },
      receive,
    );
    request.on('error', reject);
    request.on('upgrade', (res, socket) => {
      socket.destroy();
      receive(res);
    });
    // Settle even when the connection ends without a response or an error.
    request.on('close', () =>
      reject(Object.assign(new TypeError('GitHub connection closed'), { code: 'ECONNRESET' })),
    );
  });
}
function connectionCode(error: unknown) {
  const code = errorCode(error);
  return code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ENETUNREACH' ||
    code === 'EHOSTUNREACH'
    ? code
    : undefined;
}
export type Json = Record<string, any>;
// Why a job log gave no text. The caller falls back to the job and step names it already has.
export type LogFailure =
  | 'limited'
  | 'denied'
  | 'expired'
  | 'http'
  | 'redirect'
  | 'corrupt'
  | 'partial'
  | 'timeout'
  | 'network';
// GitHub answers a log request with a short-lived link to its own storage. Follow only that.
function logLocation(value: string | null) {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      /[^.]\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(url.hostname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
const senders = new WeakMap<RateLimitError, string>();
const timeoutMs = 30000;
export class GitHub {
  repo: string;
  token: string;
  fetcher: typeof fetch;
  counts?: HttpCounts;
  // Client lifetime is one job. Bound both the entry count and retained body size.
  private validators = new Map<string, { tag: string; json: string }>();
  wallNow = () => Date.now();
  role: 'reader' | 'publisher' = 'reader';
  restRemaining?: number;
  restReset?: number;
  graphExhaustedUntil?: number;
  // When the secondary limit of each token ends. Clients of one execution share it.
  #limits = new Map<string, number>();
  waits = 0;
  deadline = Date.now() + 30000;
  // Replaced in tests only.
  clock = {
    now: () => performance.now(),
    sleep: (ms: number, signal: AbortSignal): Promise<unknown> => delay(ms, undefined, { signal }),
  };
  constructor(repo: string, token: string, fetcher: typeof fetch = fetch, counts?: HttpCounts) {
    this.counts = counts;
    requireThat(!!token && /^[\w.-]+\/[\w.-]+$/.test(repo), 'auth', '저장소와 토큰을 확인하세요.');
    this.repo = repo;
    this.token = token;
    this.fetcher = fetcher;
  }
  async call(path: string, method = 'GET', body?: unknown, optional = false): Promise<any> {
    return this.send(path, method, body, optional, false);
  }
  async waitForGraphBudget() {
    const until = this.graphExhaustedUntil;
    if (!until) return;
    const pause = until - this.wallNow();
    if (pause <= 0) return;
    const limit = new RateLimitError(until, 'primary');
    if (
      readDeadline.getStore() ||
      until + timeoutMs >= this.deadline ||
      pause > 2147483647 - timeoutMs
    )
      throw limit;
    try {
      await this.clock.sleep(pause, AbortSignal.timeout(pause + timeoutMs));
    } catch {
      throw limit;
    }
    const now = this.wallNow();
    if (now < until || now + timeoutMs >= this.deadline) throw limit;
    this.waits++;
  }
  async query(body: { query: string; variables: Json }): Promise<Json> {
    requireThat(body.query.startsWith('query('), 'api_contract', '읽기 전용 쿼리를 확인하세요.');
    return this.send('/graphql', 'POST', body, false, true);
  }
  private async send(
    path: string,
    method: string,
    body: unknown,
    optional: boolean,
    query: boolean,
  ): Promise<any> {
    this.#open(this.#limits.get(this.token) ?? 0);
    const graphql = path === '/graphql';
    const endpoint = graphql
      ? 'https://api.github.com/graphql'
      : 'https://api.github.com/repos/' + this.repo + path;
    const { now, sleep } = this.clock;
    const started = now();
    const elapsed = () => now() - started;
    const safe = method === 'GET' && body === undefined;
    const read = safe || query;
    const bounded = readDeadline.getStore();
    if (bounded) {
      bounded.throwIfAborted();
      requireThat(read, 'api_contract', '읽기 전용 관측입니다.');
    }
    if (!read) this.validators.clear();
    const conditional = safe && !freshReads.getStore();
    const prior = conditional ? this.validators.get(path) : undefined;
    // Evict before I/O so errors, missing validators and failed writes cannot revive a body.
    if (safe) this.validators.delete(path);
    const options = {
      method,
      headers: {
        authorization: 'Bearer ' + this.token,
        ...(prior ? { 'if-none-match': prior.tag } : {}),
        'user-agent': 'ai-dev-workflows',
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Never followed. The status separates a redirect from a transport failure.
      redirect: 'manual' as const,
      signal: bounded ?? AbortSignal.timeout(timeoutMs),
    };
    let response: Reply;
    const operation = graphql
      ? 'graphql'
      : /^\/issues\/\d+(?:\?|$)/.test(path)
        ? 'issue'
        : (path.match(
            /^\/(issues|pulls|actions|git|commits|deployments|branches|collaborators|rules)(?:[/?]|$)/,
          )?.[1] ?? 'repository');
    // A lost or malformed write result needs verification. Only a 4xx refusal is final.
    const recovery = (httpStatus?: number, transient = true) =>
      read
        ? transient
          ? 'retry'
          : undefined
        : httpStatus && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408
          ? undefined
          : 'verify';
    const log = (
      result: string,
      retries: number,
      reason?: string,
      httpStatus?: number,
      next?: string,
    ) =>
      console.error(
        JSON.stringify({
          event: 'github_request',
          stage: this.counts?.safeStage,
          operation,
          method: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT'].includes(method) ? method : 'other',
          result,
          retries,
          elapsedMs: Math.floor(elapsed()),
          code: reason,
          httpStatus,
          recovery: next,
        }),
      );

    let data: Json | undefined;
    const parse = async (res: Reply, record?: { requestMs: number }) => {
      const received = now();
      try {
        return await res.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          log('failed', retries, errorCode(error), res.status, recovery(res.status));
          throw error;
        }
      } finally {
        if (record) record.requestMs += now() - received;
      }
    };
    let waited = false;
    let rate: RateLimitError | undefined;
    let retries = 0,
      fresh = false,
      row;
    for (;;) {
      row = this.counts?.record(path, method, retries > 0);
      const sent = now();
      try {
        response =
          fresh && this.fetcher === fetch
            ? await freshGet(endpoint, options)
            : await this.fetcher(endpoint, options);
      } catch (error) {
        const code = connectionCode(error);
        if (
          !bounded &&
          safe &&
          !waited &&
          !fresh &&
          retries < 2 &&
          code &&
          !options.signal.aborted &&
          elapsed() < timeoutMs
        ) {
          fresh = true;
          log('retry', ++retries, code);
          continue;
        }
        const last = errorCode(error);
        const network = isNetworkCode(last);
        log(
          'failed',
          retries,
          last,
          undefined,
          recovery(undefined, network || options.signal.aborted),
        );
        if (retries && network && !options.signal.aborted)
          throw new GithubUnavailable('GitHub GET failed', { cause: error });
        throw error;
      } finally {
        if (row) row.requestMs += now() - sent;
      }
      this.counts?.observe(graphql ? 'graphql' : 'core', response.headers, this.role);
      const remaining = response.headers?.get?.('x-ratelimit-remaining');
      const reset = response.headers?.get?.('x-ratelimit-reset');
      const resetAt = reset && /^\d{1,12}$/.test(reset) ? Number(reset) * 1000 : undefined;
      if (!graphql) {
        this.restReset = resetAt;
        this.restRemaining =
          remaining && /^\d{1,12}$/.test(remaining) ? Number(remaining) : undefined;
      } else if (response.ok && remaining === '0' && resetAt) {
        this.graphExhaustedUntil = Math.max(this.graphExhaustedUntil ?? 0, resetAt);
      }
      data = graphql && response.ok ? await parse(response, row) : undefined;
      if (graphql) this.counts?.charge(data?.data?.rateLimit?.cost);
      rate = await rateLimit(response, this.wallNow(), data?.errors);
      if (rate && !waited && !bounded) {
        const pause = Math.max(0, rate.retryAt - this.wallNow());
        if (rate.retryAt + timeoutMs < this.deadline && pause <= 2147483647 - timeoutMs) {
          void response.body?.cancel().catch(() => {});
          const paused = now();
          try {
            await sleep(pause, AbortSignal.timeout(pause + timeoutMs));
          } finally {
            if (row) row.retryWaitMs += now() - paused;
          }
          if (this.wallNow() + timeoutMs >= this.deadline) break;
          this.waits++;
          // A rejected write must return to its owner for a fresh read before any retry.
          if (!read) break;
          waited = true;
          options.signal = AbortSignal.timeout(timeoutMs);
          log('retry', ++retries, rate.kind, response.status);
          continue;
        }
      }
      if (bounded || waited || !read || ![502, 503, 504].includes(response.status) || retries >= 2)
        break;
      const pause = 500 * 2 ** retries;
      if (options.signal.aborted || elapsed() + pause >= timeoutMs) break;
      void response.body?.cancel().catch(() => {});
      const paused = now();
      try {
        await sleep(pause, options.signal);
      } catch (error) {
        if (options.signal.aborted) break;
        throw error;
      } finally {
        if (row) row.retryWaitMs += now() - paused;
      }
      if (options.signal.aborted || elapsed() >= timeoutMs) break;
      log('retry', ++retries, undefined, response.status);
    }
    const { ok, status } = response;
    if (status === 304 && prior) {
      const tag = response.headers?.get('etag');
      requireThat(
        !tag || tag.replace(/^W\//, '') === prior.tag.replace(/^W\//, ''),
        'api_contract',
        '조건부 조회의 응답 버전이 다릅니다.',
      );
      if (row) row.notModified = (row.notModified ?? 0) + 1;
      this.validators.set(path, prior);
      return JSON.parse(prior.json);
    }
    if (retries || (!ok && !(optional && status === 404)))
      log(
        ok ? 'response' : 'http_error',
        retries,
        undefined,
        status,
        ok ? undefined : recovery(status, status >= 500 || !!rate),
      );
    if (rate) {
      rate.refused = !read;
      senders.set(rate, this.token);
      this.hold(rate);
      throw rate;
    }
    if (optional && status === 404) return null;
    if (!ok)
      throw new Halt(
        'github_' + status,
        'GitHub ' +
          ([301, 302, 303, 307, 308].includes(status) ? 'redirect · ' : '') +
          method +
          ' HTTP ' +
          status,
      );
    if (status === 204 && !read) return null;
    if (!graphql) data = await parse(response, row);
    // Every API used here returns an object or an array. Anything else proves nothing.
    if (data === null || typeof data !== 'object') {
      log('invalid_response', retries, undefined, status, recovery(status));
      throw new Halt('api_contract', 'GitHub ' + method + ' 응답 본문을 확인할 수 없습니다.');
    }
    const tag = conditional && response.headers?.get?.('etag');
    if (tag && tag.length <= 512 && !/\r|\n/.test(tag)) {
      const json = JSON.stringify(data);
      if (json.length <= 256000) {
        if (this.validators.size >= 96)
          this.validators.delete(this.validators.keys().next().value!);
        this.validators.set(path, { tag, json });
      }
    }
    return data;
  }
  async list(path: string, key?: string): Promise<Json[]> {
    const all: Json[] = [];
    for (let page = 1; ; page++) {
      requireThat(
        page === 1 || all.at(-1)?.id !== undefined,
        'pagination',
        'GitHub 목록의 페이지를 확인할 수 없습니다.',
      );
      const x = await this.call(
        path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page,
      );
      const rows = key ? x[key] : x;
      requireThat(
        Array.isArray(rows) && rows.every((row) => row && typeof row === 'object'),
        'api_contract',
        'GitHub 목록을 확인할 수 없습니다.',
      );
      if (page > 1 && rows.length)
        requireThat(
          rows[0].id !== all.at(-100)?.id,
          'pagination',
          'GitHub 목록 페이지가 반복됩니다.',
        );
      all.push(...rows);
      if (rows.length < 100) return all;
    }
  }
  async writer(login: string) {
    const result = await this.call('/collaborators/' + encodeURIComponent(login) + '/permission');
    requireThat(
      typeof result?.permission === 'string',
      'api_contract',
      'GitHub 권한 응답을 확인할 수 없습니다.',
    );
    return ['admin', 'write', 'maintain'].includes(result.permission);
  }
  async access(base: string, write = false) {
    const repo = await this.call('');
    requireThat(
      repo.full_name === this.repo &&
        repo.default_branch === base &&
        (!write || repo.permissions?.push === true),
      'target_access',
      '대상 저장소·기본 브랜치·쓰기 권한을 확인하세요.',
    );
    const b = await this.call('/branches/' + encodeURIComponent(base));
    requireThat(b.protected === true, 'unprotected_base', '보호된 기준 브랜치가 필요합니다.');
    requireThat(isSha(b.commit?.sha), 'api_contract', '기준 브랜치 응답을 확인할 수 없습니다.');
    return b.commit.sha as string;
  }
  async head(branch: string): Promise<string | null> {
    const ref = await this.call('/git/ref/heads/' + branch, 'GET', undefined, true);
    if (ref === null) return null;
    // Only a 404 proves that the branch is absent.
    requireThat(isSha(ref.object?.sha), 'api_contract', '브랜치 응답을 확인할 수 없습니다.');
    return ref.object.sha;
  }
  async ciRun(policy: Policy, head: string, pr: number) {
    const url =
      '/actions/workflows/' + policy.ci.workflow + '/runs?event=pull_request&head_sha=' + head;
    const runs = await this.list(url, 'workflow_runs');
    const candidates = runs
      .filter(
        (r) =>
          r.head_sha === head &&
          r.head_repository?.full_name === this.repo &&
          r.event === 'pull_request' &&
          r.path === '.github/workflows/' + policy.ci.workflow,
      )
      .sort((a, b) => b.id - a.id);
    const direct = candidates.find((r) =>
      r.pull_requests?.some((p: Json) => p.number === pr && p.head?.sha === head),
    );

    // A merged run can lose its PR links. Only inspect runs that could
    // supersede the direct match, before considering any conclusions.
    const unlinked = candidates.filter(
      (r) =>
        Array.isArray(r.pull_requests) && r.pull_requests.length === 0 && r.id > (direct?.id ?? 0),
    );
    if (!unlinked.length || !isSha(head)) return direct;
    const pull = await this.call('/pulls/' + pr);
    if (pull.merged !== true) return direct;
    const branch = pull.head?.ref;
    if (pull.number !== pr || !branch || !matchesPull(pull, this.repo, branch, policy.base, head))
      return undefined;
    const created = Date.parse(pull.created_at);
    const merged = Date.parse(pull.merged_at);
    if (!(created <= merged)) return undefined;
    for (const run of unlinked) {
      if (!run.head_branch) return undefined;
      if (run.head_branch !== branch) continue;
      const time = Date.parse(run.created_at);
      if (!Number.isFinite(time)) return undefined;
      if (time < created || time > merged) continue;
      const related = await this.list('/commits/' + head + '/pulls');
      // Ambiguous evidence must not revive an older successful run.
      if (related.length !== 1 || related[0].number !== pr || related[0].head?.sha !== head)
        return undefined;
      return run;
    }
    return direct;
  }
  async ci(policy: Policy, head: string, pr: number): Promise<Ci> {
    const run = await this.ciRun(policy, head, pr);
    return this.ciJobs(policy, head, run);
  }
  // Check the same run whose actor and creation time were inspected.
  async ciJobs(policy: Policy, head: string, run?: Json): Promise<Ci> {
    if (!run) return 'unknown';
    if (run.status !== 'completed') return 'waiting';
    if (run.conclusion === 'cancelled') return 'cancelled';
    if (run.conclusion !== 'success') return 'failed';
    const jobs = await this.list(
      '/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs',
      'jobs',
    );
    for (const name of policy.ci.jobs) {
      const matches = jobs.filter(
        (j) => j.name === name && j.head_sha === head && j.run_attempt === run.run_attempt,
      );
      if (matches.length !== 1) return 'unknown';
      if (matches[0].conclusion !== 'success') return 'failed';
    }
    return 'pass';
  }
  // Plain text of one job's log, read once and never retried: it is optional evidence. The
  // credential goes to the API only, the redirect is followed once and reading stops at `max`
  // decoded bytes. The text is untrusted and must pass the sanitizer before any use.
  async jobLog(
    job: number,
    limits: { max: number; timeout?: number; reserve?: number },
  ): Promise<{ text: string; truncated: boolean } | { failed: LogFailure }> {
    const { max, timeout = timeoutMs, reserve = 0 } = limits;
    const now = this.wallNow();
    if (
      (this.#limits.get(this.token) ?? 0) > now ||
      (this.restRemaining !== undefined &&
        this.restRemaining < reserve &&
        !(this.restReset && this.restReset <= now))
    )
      return { failed: 'limited' };
    const path = '/actions/jobs/' + job + '/logs';
    const signal = AbortSignal.timeout(timeout);
    const headers = { 'user-agent': 'ai-dev-workflows' };
    this.counts?.record(path, 'GET');
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      response = await this.fetcher('https://api.github.com/repos/' + this.repo + path, {
        headers: {
          ...headers,
          authorization: 'Bearer ' + this.token,
          accept: 'application/vnd.github+json',
        },
        redirect: 'manual',
        signal,
      });
      this.counts?.observe('core', response.headers, this.role);
      const remaining = response.headers?.get?.('x-ratelimit-remaining');
      const reset = response.headers?.get?.('x-ratelimit-reset');
      if (remaining && /^\d{1,12}$/.test(remaining)) {
        this.restRemaining = Number(remaining);
        this.restReset = reset && /^\d{1,12}$/.test(reset) ? Number(reset) * 1000 : undefined;
      }
      const rate = await rateLimit(response, this.wallNow());
      if (rate) {
        senders.set(rate, this.token);
        this.hold(rate);
        return { failed: 'limited' };
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const to = logLocation(response.headers.get('location'));
        void response.body?.cancel().catch(() => {});
        response = undefined;
        if (!to) return { failed: 'redirect' };
        response = await this.fetcher(to, { headers, redirect: 'manual', signal });
      }
      const { status } = response;
      if (status !== 200)
        return {
          failed:
            status === 401 || status === 403
              ? 'denied'
              : status === 404 || status === 410
                ? 'expired'
                : status >= 300 && status < 400
                  ? 'redirect'
                  : 'http',
        };
      const declared = response.headers.get('content-encoding')
        ? null
        : response.headers.get('content-length');
      reader = response.body?.getReader();
      if (!reader) return { failed: 'partial' };
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let text = '',
        size = 0,
        truncated = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const part = value.subarray(0, max - size);
        // A log is text. An archive or any other binary reply is not read further.
        if (part.includes(0)) return { failed: 'corrupt' };
        try {
          text += decoder.decode(part, { stream: true });
        } catch {
          return { failed: 'corrupt' };
        }
        size += part.length;
        if (size >= max) {
          truncated = true;
          break;
        }
      }
      if (!truncated && declared && /^\d{1,15}$/.test(declared) && size < Number(declared))
        return { failed: 'partial' };
      // The limit may cut a character in half. A log that ends inside one is damaged.
      if (!truncated)
        try {
          text += decoder.decode();
        } catch {
          return { failed: 'corrupt' };
        }
      return { text, truncated };
    } catch {
      return { failed: signal.aborted ? 'timeout' : 'network' };
    } finally {
      void (reader ?? response?.body)?.cancel().catch(() => {});
    }
  }
  async closingPulls(node: string) {
    const numbers = new Set<number>();
    let cursor: string | null = null;
    do {
      const data = await this.query({
        query: `query($id: ID!, $cursor: String) { rateLimit{cost}
            node(id: $id) {
              ... on Issue {
                closedByPullRequestsReferences(first: 50, after: $cursor) {
                  nodes { number repository { nameWithOwner } }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }`,
        variables: { id: node, cursor },
      });
      const connection = data.data?.node?.closedByPullRequestsReferences;
      requireThat(
        !data.errors &&
          Array.isArray(connection?.nodes) &&
          typeof connection.pageInfo?.hasNextPage === 'boolean',
        'dependency',
        '선행 이슈의 종료 PR을 확인할 수 없습니다.',
      );
      for (const pr of connection.nodes)
        if (pr?.repository?.nameWithOwner === this.repo && positive(pr.number))
          numbers.add(pr.number);
      if (!connection.pageInfo.hasNextPage) break;
      const next = connection.pageInfo.endCursor;
      requireThat(
        typeof next === 'string' && next && next !== cursor,
        'pagination',
        '종료 PR 목록을 확인하세요.',
      );
      cursor = next;
    } while (cursor);
    return numbers;
  }
  async lastEdit(node: string): Promise<string | null> {
    const data = await this.query({
      query: 'query($id:ID!){rateLimit{cost} node(id:$id){... on Issue{lastEditedAt}}}',
      variables: { id: node },
    });
    const edit = data.data?.node?.lastEditedAt;
    requireThat(
      !data.errors && (edit === null || Number.isFinite(Date.parse(edit))),
      'issue_history',
      '이슈 변경 시점을 확인하세요.',
    );
    return edit;
  }
  // A secondary limit covers every REST and GraphQL request of the same token, so nothing is
  // sent until it ends. One of another token only forbids the GraphQL fallback here.
  hold(error: RateLimitError) {
    if (error.kind !== 'secondary') return;
    const token = senders.get(error) ?? this.token;
    this.#limits.set(token, Math.max(this.#limits.get(token) ?? 0, error.retryAt));
  }
  // A refusal of either client then counts for both, whichever step or handler sees it.
  shareLimits(other: GitHub) {
    for (const [token, until] of other.#limits)
      this.#limits.set(token, Math.max(this.#limits.get(token) ?? 0, until));
    other.#limits = this.#limits;
  }
  #open(until: number) {
    if (until > this.wallNow()) throw new RateLimitError(until, 'secondary');
  }
  // Fallback for an existing bot comment when only the REST core quota is exhausted.
  async commentBody(node: string, id: number, issue: number): Promise<string> {
    this.#open(Math.max(0, ...this.#limits.values()));
    const data = await this.query({
      query: `query($id:ID!){rateLimit{cost} node(id:$id){... on IssueComment{
     id fullDatabaseId body author{__typename login} issue{number} repository{nameWithOwner}
    }}}`,
      variables: { id: node },
    });
    const row = data.data?.node;
    requireThat(
      !data.errors && row && typeof row.body === 'string',
      'api_contract',
      '댓글 응답을 확인할 수 없습니다.',
    );
    requireThat(
      row.id === node &&
        String(row.fullDatabaseId) === String(id) &&
        row.issue?.number === issue &&
        row.repository?.nameWithOwner === this.repo &&
        row.author?.__typename === 'Bot' &&
        ['github-actions', 'github-actions[bot]'].includes(row.author.login),
      'comment_changed',
      '댓글의 대상과 작성자를 확인하세요.',
    );
    return row.body;
  }
  async replaceComment(node: string, id: number, issue: number, previous: string, body: string) {
    const old = await this.commentBody(node, id, issue);
    if (old === body) return;
    requireThat(old === previous, 'stale_state', '이미 다른 실행이 상태를 갱신했습니다.');
    let failure: { error: unknown } | undefined;
    try {
      const data = await this.send(
        '/graphql',
        'POST',
        {
          query:
            'mutation($id:ID!,$body:String!){updateIssueComment(input:{id:$id,body:$body}){issueComment{id body}}}',
          variables: { id: node, body },
        },
        false,
        false,
      );
      const saved = data.data?.updateIssueComment?.issueComment;
      if (!data.errors && saved?.id === node && saved.body === body) return;
    } catch (error) {
      failure = { error };
    }
    // Never resend. Only a read decides whether a lost or incomplete reply was applied.
    if ((await this.commentBody(node, id, issue)) === body) return;
    if (failure) throw failure.error;
    throw new Halt('state_unconfirmed', '상태 댓글을 확인할 수 없습니다.');
  }
  async ready(node: string) {
    const data = await this.send(
      '/graphql',
      'POST',
      {
        query:
          'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id}}}',
        variables: { id: node },
      },
      false,
      false,
    );
    requireThat(
      !data.errors && data.data?.markPullRequestReadyForReview?.pullRequest?.id === node,
      'ready_unconfirmed',
      'PR 준비 상태를 확인하세요.',
    );
  }
}
// Finds the bot's own marked comments. A marked row without its author or id is not proof
// that the comment is absent, and treating it as such would create a duplicate.
export function botComments(rows: Json[], marked: (body: string) => boolean) {
  const valid = (condition: boolean) =>
    requireThat(condition, 'api_contract', '이슈 댓글 응답을 확인할 수 없습니다.');
  return rows.filter((row) => {
    valid(typeof row.body === 'string');
    if (!marked(row.body)) return false;
    // Never trim: a damaged name is neither the bot nor proof of another author.
    valid(typeof row.user?.login === 'string' && /^[\w-]+(?:\[bot\])?$/.test(row.user.login));
    if (row.user.login !== 'github-actions[bot]') return false;
    valid(positive(row.id));
    return true;
  });
}
export function has(issue: Json, name: string) {
  requireThat(Array.isArray(issue.labels), 'api_contract', '이슈 라벨을 확인할 수 없습니다.');
  return issue.labels.some((l: Json) => l.name === name);
}
export const labels = ['ai:develop', 'ai:sequential', 'preview', 'ai:manual-merge', 'ai:stop'];
export function developmentLabel(issue: Json) {
  return has(issue, 'ai:develop') ? 'ai:develop' : undefined;
}
export async function approval(api: GitHub, issue: Json, label: string) {
  if (!has(issue, label)) return;
  const events = await api.list('/issues/' + issue.number + '/events');
  const index = events.findLastIndex(
    (v) => v.label?.name === label && ['labeled', 'unlabeled'].includes(v.event),
  );
  const change = events[index];
  if (
    change?.event !== 'labeled' ||
    !change.actor?.login ||
    !(await api.writer(change.actor.login))
  )
    return;
  // A stop may have been applied and removed while no runner was active.
  const later = events.slice(index + 1);
  const stop = later.findLast((e) => e.label?.name === 'ai:stop' && e.event === 'labeled');
  return {
    id: change.id,
    created_at: change.created_at,
    stopId: stop?.id,
  };
}
export function matchesPull(pr: Json, repo: string, branch: string, base: string, head: string) {
  return (
    pr.head?.repo?.full_name === repo &&
    pr.head?.ref === branch &&
    pr.head?.sha === head &&
    pr.base?.repo?.full_name === repo &&
    pr.base?.ref === base
  );
}
