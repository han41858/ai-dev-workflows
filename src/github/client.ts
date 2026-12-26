import { setTimeout as delay } from 'node:timers/promises';
import type { HttpCounts } from './http-counts.ts';
import https from 'node:https';
import { Readable } from 'node:stream';
import { GithubUnavailable, errorCode, isNetworkCode } from '../diagnostic.ts';
import { isSha, positive, Halt, requireThat, type Policy, type Ci } from '../policy.ts';

// A second fetch can reuse another stale pooled socket. Use a one-shot TLS
// connection for this GET only. https.get never follows redirects.
function freshGet(
  url: string,
  options: { headers: Record<string, string>; signal: AbortSignal },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: options.headers, signal: options.signal, agent: false }, (res) => {
        const status = res.statusCode!;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new TypeError('GitHub redirect'));
          return;
        }
        const headers = new Headers();
        for (const key of ['x-ratelimit-remaining', 'retry-after']) {
          const value = res.headers[key];
          if (typeof value === 'string') headers.set(key, value);
        }
        const empty = status >= 400 || status === 204 || status === 205;
        if (empty) res.resume();
        resolve(
          new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            headers,
          }),
        );
      })
      .on('error', reject);
  });
}
function connectionCode(error: unknown) {
  const code = errorCode(error);
  return code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
    ? code
    : undefined;
}
export type Json = Record<string, any>;
export class GitHub {
  repo: string;
  token: string;
  fetcher: typeof fetch;
  counts?: HttpCounts;
  constructor(repo: string, token: string, fetcher: typeof fetch = fetch, counts?: HttpCounts) {
    this.counts = counts;
    requireThat(!!token && /^[\w.-]+\/[\w.-]+$/.test(repo), 'auth', '저장소와 토큰을 확인하세요.');
    this.repo = repo;
    this.token = token;
    this.fetcher = fetcher;
  }
  async call(path: string, method = 'GET', body?: unknown, optional = false): Promise<any> {
    const endpoint = 'https://api.github.com/repos/' + this.repo + path;
    const timeoutMs = 30000;
    const started = performance.now();
    const elapsed = () => performance.now() - started;
    const options = {
      method,
      headers: {
        authorization: 'Bearer ' + this.token,
        'user-agent': 'ai-dev-workflows',
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error' as const,
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response: Response;
    const operation = /^\/issues\/\d+(?:\?|$)/.test(path)
      ? 'issue'
      : (path.match(
          /^\/(issues|pulls|actions|git|commits|deployments|branches|collaborators|rules)(?:[/?]|$)/,
        )?.[1] ?? 'repository');
    const log = (result: string, retries: number, reason?: string, httpStatus?: number) =>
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
        }),
      );

    const safe = method === 'GET' && body === undefined;
    let retries = 0,
      fresh = false;
    for (;;) {
      this.counts?.record(path, method, retries > 0);
      try {
        response =
          fresh && this.fetcher === fetch
            ? await freshGet(endpoint, options)
            : await this.fetcher(endpoint, options);
      } catch (error) {
        const code = connectionCode(error);
        if (
          safe &&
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
        log('failed', retries, last);
        if (retries && isNetworkCode(last) && !options.signal.aborted)
          throw new GithubUnavailable('GitHub GET failed', { cause: error });
        throw error;
      }
      if (!safe || ![502, 503, 504].includes(response.status) || retries >= 2) break;
      const pause = 500 * 2 ** retries;
      if (options.signal.aborted || elapsed() + pause >= timeoutMs) break;
      void response.body?.cancel().catch(() => {});
      try {
        await delay(pause, undefined, { signal: options.signal });
      } catch (error) {
        if (options.signal.aborted) break;
        throw error;
      }
      if (options.signal.aborted || elapsed() >= timeoutMs) break;
      log('retry', ++retries, undefined, response.status);
    }
    if (retries || (!response.ok && !(optional && response.status === 404)))
      log(response.ok ? 'response' : 'http_error', retries, undefined, response.status);
    if (optional && response.status === 404) return null;
    if (!response.ok) {
      const rate =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get('x-ratelimit-remaining') === '0' ||
            response.headers.has('retry-after')));
      throw new Halt(
        rate ? 'github_rate_limit' : 'github_' + response.status,
        'GitHub ' + method + ' HTTP ' + response.status + (rate ? ' · API 한도' : ''),
      );
    }
    return response.status === 204 ? null : response.json();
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
      requireThat(Array.isArray(rows), 'api_contract', 'GitHub 목록을 확인할 수 없습니다.');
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
    return ['admin', 'write', 'maintain'].includes(result?.permission);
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
    return b.commit.sha as string;
  }
  async head(branch: string): Promise<string | null> {
    return (
      (await this.call('/git/ref/heads/' + branch, 'GET', undefined, true))?.object?.sha ?? null
    );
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
  async closingPulls(node: string) {
    const numbers = new Set<number>();
    let cursor: string | null = null;
    do {
      this.counts?.record('/graphql', 'POST');
      const response = await this.fetcher('https://api.github.com/graphql', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($id: ID!, $cursor: String) {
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
        }),
      });
      const data = (await response.json()) as Json;
      const connection = data.data?.node?.closedByPullRequestsReferences;
      requireThat(
        response.ok &&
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
    this.counts?.record('/graphql', 'POST');
    const response = await this.fetcher('https://api.github.com/graphql', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($id:ID!){node(id:$id){... on Issue{lastEditedAt}}}',
        variables: { id: node },
      }),
    });
    const data = (await response.json()) as Json;
    const edit = data.data?.node?.lastEditedAt;
    requireThat(
      response.ok && !data.errors && (edit === null || Number.isFinite(Date.parse(edit))),
      'issue_history',
      '이슈 변경 시점을 확인하세요.',
    );
    return edit;
  }
  async ready(node: string) {
    this.counts?.record('/graphql', 'POST');
    const response = await this.fetcher('https://api.github.com/graphql', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        query:
          'mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id}}}',
        variables: { id: node },
      }),
    });
    const data = (await response.json()) as Json;
    requireThat(
      response.ok &&
        !data.errors &&
        data.data?.markPullRequestReadyForReview?.pullRequest?.id === node,
      'ready_unconfirmed',
      'PR 준비 상태를 확인하세요.',
    );
  }
}
export function has(issue: Json, name: string) {
  return issue.labels.some((l: Json) => l.name === name);
}
export const labels = [
  'ai:develop',
  'ai:develop:claude',
  'ai:sequential',
  'preview',
  'ai:manual-merge',
  'ai:stop',
];
export function developmentLabel(issue: Json) {
  return has(issue, 'ai:develop')
    ? 'ai:develop'
    : has(issue, 'ai:develop:claude')
      ? 'ai:develop:claude'
      : undefined;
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
