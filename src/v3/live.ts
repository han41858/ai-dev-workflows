import { targetPreview } from '../outcome.ts';
import { observe } from './observe.ts';
import { completion } from './completion.ts';
import { decide, type Input } from './decide.ts';
import { developmentLabel, GitHub, has, type Json } from '../github/client.ts';
import { mergedOnBase, reachable } from '../dependencies.ts';
import { result as preview } from '../preview.ts';
import { hash, isSha, requireThat, type State } from '../policy.ts';
import type { Runtime } from '../session.ts';
import type { Checkpoint } from '../github/checkpoint.ts';

export type Execution = Runtime & { actor?: string; abandon?: string };

// Scoped strictly to a single current() observation; never shared across runs or writes.
function observationReader(api: GitHub): GitHub {
  const reads = new Map<string, Promise<Json | null>>();
  const lists = new Map<string, Promise<Json[]>>();
  const writers = new Map<string, Promise<boolean>>();
  const proxy = Object.create(api) as GitHub;
  proxy.call = async (path: string, method = 'GET', body?: unknown, optional = false) => {
    requireThat(method === 'GET' && body === undefined, 'api_contract', '읽기 전용 관측입니다.');
    const id = (optional ? 'optional:' : 'required:') + path;
    let pending = reads.get(id);
    if (!pending) {
      pending = api.call(path, 'GET', undefined, optional);
      reads.set(id, pending);
    }
    return structuredClone(await pending);
  };
  proxy.list =
    api.list === GitHub.prototype.list
      ? (path: string, key?: string) => GitHub.prototype.list.call(proxy, path, key)
      : async (path: string, key?: string) => {
          const id = (key ?? '') + ':' + path;
          let pending = lists.get(id);
          if (!pending) {
            pending = api.list(path, key);
            lists.set(id, pending);
          }
          return structuredClone(await pending);
        };
  proxy.writer = (login: string) => {
    let pending = writers.get(login);
    if (!pending) {
      pending =
        api.writer === GitHub.prototype.writer
          ? GitHub.prototype.writer.call(proxy, login)
          : api.writer(login);
      writers.set(login, pending);
    }
    return pending;
  };
  return proxy;
}

export async function current(
  rt: Omit<Execution, 'pub' | 'runId'>,
  record: Checkpoint | null,
  turn: boolean,
  options?: { relationsOnly?: boolean },
) {
  const { config: c, issue: n } = rt;
  const repo = observationReader(rt.repo);
  const relationsOnly = options?.relationsOnly === true;
  const o = await observe(repo, c, n, relationsOnly ? undefined : record?.evidence.pullNumber);
  requireThat(o.kind === 'observed', 'observation', 'GitHub 관측을 다시 확인하세요.');
  const data = await repo.call(
    '/contents/.github/ai-development.json?ref=' + encodeURIComponent(c.base),
  );
  requireThat(
    data.type === 'file' && hash(Buffer.from(data.content, 'base64').toString()) === rt.policySHA,
    'policy_changed',
    '현재 설정을 확인하세요.',
  );
  const { issue, events, parentEvents, relations: r, candidate } = o;
  targetPreview(rt.repo, n, Array.isArray(issue.labels) && has(issue, 'preview'));
  const writers: string[] = [];
  const people = new Set(
    [...events, ...parentEvents]
      .filter(
        (v) =>
          ['labeled', 'unlabeled'].includes(v.event) &&
          [
            'ai:develop',
            'ai:develop:claude',
            'ai:stop',
            'ai:sequential',
            'ai:manual-merge',
            'preview',
          ].includes(v.label?.name),
      )
      .map((v) => v.actor.login as string),
  );
  if (rt.actor) people.add(rt.actor);
  for (const login of people) if (await repo.writer(login)) writers.push(login);
  const issues: number[] = [],
    pulls: number[] = [];
  const order = r.order.length ? hash(JSON.stringify([r.parent, r.order])) : undefined;
  for (const i of r.issues) {
    const result = await completion(
      repo,
      c,
      rt.key,
      rt.policySHA,
      i,
      'dependency',
      r.order.includes(i) ? order : undefined,
    );
    if (result.allowed) issues.push(i);
  }
  for (const p of r.pulls) if (await mergedOnBase(repo, c, p, undefined, 'v3')) pulls.push(p);
  const label = developmentLabel(issue);
  const grant =
    !record && label && rt.triggerLabel === label && rt.attempt === 1
      ? events
          .filter((e) => e.event === 'labeled' && e.label?.name === label)
          .sort((a, b) => b.id - a.id)[0]
      : undefined;
  const input: Input = {
    observation: o,
    config: c,
    policy: rt.policySHA,
    checkpoint:
      relationsOnly && record
        ? {
            ...record,
            execution: {
              ...record.execution,
              status:
                record.execution.status === 'merged' ? 'waiting_merge' : record.execution.status,
            },
            evidence: {
              ...record.evidence,
              pullNumber: undefined,
              mergedSha: undefined,
            },
          }
        : record,
    owned: true,
    turn,
    issues,
    pulls,
    writers,
    trigger: grant?.id,
    lastEditedAt: relationsOnly ? null : undefined,
    protectedChecks: false,
  };
  if (!relationsOnly && !record?.evidence.base)
    input.lastEditedAt = await repo.lastEdit(issue.node_id);
  const pr = candidate?.pr;
  if (
    !relationsOnly &&
    pr?.merged &&
    isSha(pr.merge_commit_sha) &&
    (await reachable(repo, c, pr.merge_commit_sha))
  )
    input.reachable = pr.merge_commit_sha;
  if (!relationsOnly && pr && !pr.merged) {
    const rules = await repo.list('/rules/branches/' + encodeURIComponent(c.base));
    input.protectedChecks = rules.some(
      (rule) =>
        rule.type === 'required_status_checks' &&
        rule.parameters?.strict_required_status_checks_policy === true &&
        c.ci.jobs.every((name) =>
          rule.parameters.required_status_checks?.some((check: Json) => check.context === name),
        ),
    );
  }
  if (!relationsOnly && rt.resume && rt.actor) {
    const actor = rt.actor;
    if (rt.ciAttempt) {
      const run = candidate?.run;
      const jobs =
        run?.conclusion === 'failure'
          ? await repo.list(
              '/actions/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs',
              'jobs',
            )
          : [];
      input.manual = {
        kind: 'ci',
        actor,
        source: rt.ciAttempt,
        head: pr?.head.sha,
        failureVerified:
          !!rt.note ||
          jobs.some(
            (j) =>
              j.head_sha === pr?.head.sha &&
              j.run_attempt === run?.run_attempt &&
              j.conclusion === 'failure',
          ),
      };
    } else
      input.manual = rt.developmentAttempt
        ? { kind: 'develop', actor, source: rt.developmentAttempt }
        : rt.reviewHead
          ? { kind: 'review', actor, head: rt.reviewHead }
          : { kind: 'resume', actor };
  }
  let item;
  if (
    !relationsOnly &&
    pr &&
    !pr.merged &&
    c.preview &&
    (has(issue, 'preview') ||
      record?.evidence.preview ||
      events.some((e) => e.label?.name === 'preview'))
  ) {
    const s = { issue: n, repo: repo.repo, head: pr.head.sha, pullNumber: pr.number } as State;
    item = await preview({ repo, config: c, s });
    if (item)
      input.preview = {
        head: pr.head.sha,
        identityHash: hash(item.identity),
        urlHash: hash(item.url),
      };
  }
  return { decision: decide(input), issue, item, input };
}

// This key is a stale-request guard, never an authorization token.
export function dispatchKey(record: Checkpoint, d: ReturnType<typeof decide>) {
  return hash(JSON.stringify([record, d.action, d.target, d.reason]));
}
