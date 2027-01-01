import { readMergePaths } from './merge-paths.ts';
import { headHandoff } from './head-handoff.ts';
import { contract } from '../repair-context.ts';
import { targetPreview } from '../outcome.ts';
import { observe } from './observe.ts';
import { completion } from './completion.ts';
import { decide, type Input } from './decide.ts';
import { developmentLabel, GitHub, has, type Json } from '../github/client.ts';
import { branch, mergedOnBase, reachable } from '../dependencies.ts';
import { result as preview } from '../preview.ts';
import { hash, isSha, positive, requireThat, type State } from '../policy.ts';
import type { Runtime } from '../session.ts';
import { CheckpointJournal, type Checkpoint } from '../github/checkpoint.ts';
import { prefetchIssues, readPulls, seed, Seeds, seedsOf } from '../github/batch.ts';

import type { EngineTrace } from '../github/engine-trace.ts';
export type Execution = Runtime & { trace?: EngineTrace; actor?: string; abandon?: string };

// Facts fixed by their own key: how two exact commits relate, and the passing jobs of one
// completed CI attempt. Belongs to one execution. A merge never supplies it.
export type Proofs = Map<string, Json>;
const compared =
  /^\/compare\/([0-9a-f]{40}|[0-9a-f]{64})\.\.\.(?:[0-9a-f]{40}|[0-9a-f]{64})\?per_page=1$/;

// Scoped strictly to a single guard, current() observation or dispatch scan; never shared across
// runs or writes. A failed read is not kept, so one error cannot decide later issues of a scan.
// Only the immutable proofs outlive it, and only successful ones are kept.
export function observationReader(api: GitHub, proofs?: Proofs): GitHub {
  const reads = new Map<string, Promise<Json | null>>();
  const lists = new Map<string, Promise<Json[]>>();
  const writers = new Map<string, Promise<boolean>>();
  const proxy = Object.create(api) as GitHub;
  const seeds = new Seeds();
  seed(proxy, seeds);
  const firstPage = '?per_page=100&page=1';
  const keep = <T>(map: Map<string, Promise<T>>, id: string, pending: Promise<T>) => {
    map.set(id, pending);
    pending.catch(() => map.delete(id));
    return pending;
  };
  proxy.call = async (path: string, method = 'GET', body?: unknown, optional = false) => {
    requireThat(method === 'GET' && body === undefined, 'api_contract', '읽기 전용 관측입니다.');
    const id = (optional ? 'optional:' : 'required:') + path;
    let pending = reads.get(id);
    if (!pending) {
      const from = proofs && compared.exec(path)?.[1];
      const rows = path.endsWith(firstPage) && seeds.lists.get(path.slice(0, -firstPage.length));
      const known = (from && proofs.get(path)) || rows || seeds.calls.get(path);
      if (known === undefined)
        seeds.fallback.spend(
          api,
          path.endsWith(firstPage) ? path.slice(0, -firstPage.length) : path,
        );
      pending = keep(
        reads,
        id,
        known !== undefined && (known || optional)
          ? Promise.resolve(known)
          : api.call(path, 'GET', undefined, optional),
      );
      if (from && !known) {
        const value = await pending;
        const { status, merge_base_commit: common } = value ?? {};
        // The response can carry hundreds of files. Keep only what the ancestry check reads.
        if (status === 'ahead' && common?.sha === from)
          proofs.set(path, { status, merge_base_commit: { sha: from } });
      }
    }
    return structuredClone(await pending);
  };
  if (proofs && api.ciJobs === GitHub.prototype.ciJobs)
    // The caller has just selected this run. A rerun changes its attempt, and so the key.
    proxy.ciJobs = async (policy, head, run) => {
      const { id, run_attempt: attempt, head_sha } = run ?? {};
      const fixed =
        run?.status === 'completed' &&
        run.conclusion === 'success' &&
        head_sha === head &&
        positive(id) &&
        positive(attempt);
      const key = JSON.stringify([id, attempt, head, policy.ci.jobs]);
      if (fixed && proofs.has(key)) return 'pass';
      const result = await GitHub.prototype.ciJobs.call(proxy, policy, head, run);
      if (fixed && result === 'pass') proofs.set(key, {});
      return result;
    };
  proxy.list =
    api.list === GitHub.prototype.list
      ? (path: string, key?: string) => GitHub.prototype.list.call(proxy, path, key)
      : async (path: string, key?: string) => {
          const id = (key ?? '') + ':' + path;
          let pending = lists.get(id);
          if (!pending) {
            const known = key ? undefined : seeds.lists.get(path);
            if (!known) seeds.fallback.spend(api, path);
            pending = keep(lists, id, known ? Promise.resolve(known) : api.list(path, key));
          }
          return structuredClone(await pending);
        };
  proxy.writer = (login: string) => {
    let pending = writers.get(login);
    if (!pending) {
      pending = keep(
        writers,
        login,
        api.writer === GitHub.prototype.writer
          ? GitHub.prototype.writer.call(proxy, login)
          : api.writer(login),
      );
    }
    return pending;
  };
  if (typeof api.closingPulls === 'function')
    proxy.closingPulls = async (node: string) => {
      const known = seeds.closing.get(node);
      return known ? new Set(known) : api.closingPulls(node);
    };
  if (typeof api.lastEdit === 'function')
    proxy.lastEdit = async (node: string) => {
      const known = seeds.edits.get(node);
      return known === undefined ? api.lastEdit(node) : known;
    };
  return proxy;
}

// Read the PRs behind several signed records together. The record is verified again by completion().
export async function prefetchPulls(
  api: GitHub,
  reader: GitHub,
  issues: Json[],
  key: string,
  closing: boolean,
) {
  const seeds = seedsOf(reader);
  if (!seeds) return;
  const numbers: number[] = [];
  for (const { number, node_id } of issues) {
    if (!seeds.lists.has('/issues/' + number + '/comments')) continue;
    const record = await new CheckpointJournal(reader, number, key).load().catch(() => undefined);
    if (record?.evidence.pullNumber) numbers.push(record.evidence.pullNumber);
    if (closing && record?.execution.status !== 'completed')
      numbers.push(...(seeds.closing.get(node_id) ?? []));
  }
  await readPulls(api, numbers, seeds);
}

export async function current(
  rt: Omit<Execution, 'pub' | 'runId'>,
  record: Checkpoint | null,
  turn: boolean,
  options?: {
    relationsOnly?: boolean;
    reader?: GitHub;
    policies?: Map<string, string>;
    proofs?: Proofs;
  },
) {
  const { config: c, issue: n } = rt;
  if (options?.reader)
    requireThat(
      Object.getPrototypeOf(options.reader) === rt.repo,
      'api_contract',
      '검증의 GitHub 클라이언트가 다릅니다.',
    );
  const repo = options?.reader ?? observationReader(rt.repo, options?.proofs);
  const relationsOnly =
    options?.relationsOnly === true &&
    !record?.evidence.mergedSha &&
    record?.execution.status !== 'merged';
  const seeds = seedsOf(repo);
  const o = await observe(
    repo,
    c,
    n,
    relationsOnly ? undefined : record?.evidence.pullNumber,
    !!record?.evidence.preview,
    seeds && ((rows) => prefetchIssues(rt.repo, rows, seeds)),
  );
  requireThat(o.kind === 'observed', 'observation', 'GitHub 관측을 다시 확인하세요.');
  // A commit's contents are immutable. Only cache successful reads in this execution.
  const sha = o.base.commit.sha;
  const policies = options?.policies;
  if (!policies || policies.get(sha) !== rt.policySHA) {
    const data = await repo.call(
      '/contents/.github/ai-development.json?ref=' + encodeURIComponent(policies ? sha : c.base),
    );
    requireThat(
      data.type === 'file' && hash(Buffer.from(data.content, 'base64').toString()) === rt.policySHA,
      'policy_changed',
      '현재 설정을 확인하세요.',
    );
    policies?.set(sha, rt.policySHA);
  }
  const { issue, events, parentEvents, relations: r, candidate } = o;
  targetPreview(rt.repo, n, Array.isArray(issue.labels) && has(issue, 'preview'));
  const writers: string[] = [];
  const people = new Set(
    [...events, ...parentEvents]
      .filter(
        (v) =>
          ['labeled', 'unlabeled'].includes(v.event) &&
          ['ai:develop', 'ai:stop', 'ai:sequential', 'ai:manual-merge', 'preview'].includes(
            v.label?.name,
          ),
      )
      .map((v) => v.actor.login as string),
  );
  if (rt.actor) people.add(rt.actor);
  if (record?.execution.ciGrant) people.add(record.execution.ciGrant.actor);
  for (const login of people) if (await repo.writer(login)) writers.push(login);
  const issues: number[] = [],
    pulls: number[] = [];
  const order = r.order.length ? hash(JSON.stringify([r.parent, r.order])) : undefined;
  let legacyIssue: number | undefined;
  if (r.issues.length > 1)
    await prefetchPulls(
      rt.repo,
      repo,
      o.nodes.map((x) => x.issue).filter((x) => r.issues.includes(x.number)),
      rt.key,
      c.dependencies?.githubCompletion === true,
    );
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
    else if (!result.source && result.reason === 'checkpoint_legacy') legacyIssue ??= i;
  }
  for (const p of r.pulls) if (await mergedOnBase(repo, c, p)) pulls.push(p);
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
        ? { ...record, evidence: { ...record.evidence, pullNumber: undefined } }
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
    const transfer = headHandoff(rt.note, rt.reviewHead);
    if (transfer !== undefined) {
      input.manual = {
        kind: 'handoff',
        actor,
        transfer: rt.attempt === 1 && !rt.ciAttempt && !rt.developmentAttempt ? transfer : false,
      };
    } else if (rt.ciAttempt) {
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
        contract: contract(rt.note),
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
  if (!relationsOnly && pr && !pr.merged && c.preview && o.previewRequested) {
    const s = { issue: n, repo: repo.repo, head: pr.head.sha, pullNumber: pr.number } as State;
    item = await preview({ repo, config: c, s });
    if (item)
      input.preview = {
        head: pr.head.sha,
        identityHash: hash(item.identity),
        urlHash: hash(item.url),
      };
  }
  let decision = decide(input);
  if (!relationsOnly && decision.reason === 'approval_evidence') {
    const ref = branch(n);
    const pulls =
      '/pulls?state=all&head=' + encodeURIComponent(c.repository.split('/')[0] + ':' + ref);
    input.untouchedBranch =
      (await repo.head(ref)) === null && (await repo.list(pulls)).length === 0;
    decision = decide(input);
  }
  // The decision requests this expensive read only after the candidate, CI and preview are ready.
  if (pr && decision.reason === 'merge_paths_unknown') {
    input.mergePaths = await readMergePaths(rt.repo, c, pr, sha);
    decision = decide(input);
  }
  if (
    legacyIssue &&
    decision.reason === 'waiting_dependency' &&
    decision.missing?.issues.includes(legacyIssue)
  )
    decision.missing.legacyIssue = legacyIssue;
  return { decision, issue, item, input };
}

// This key is a stale-request guard, never an authorization token.
export function dispatchKey(record: Checkpoint, d: ReturnType<typeof decide>) {
  return hash(JSON.stringify([record, d.action, d.target, d.reason]));
}
