import assert from 'node:assert/strict';
import { reconcile } from '../src/reconcile.ts';
import { encode } from '../src/github/journal.ts';
import { GitHub } from '../src/github/client.ts';
import { planFor, scope } from '../src/session.ts';
import { readConfig } from './fixtures.mjs';

const config = JSON.parse(readConfig('automatic'));
const key = 'x'.repeat(32),
  now = Date.now();
const old = new Date(now - 600000).toISOString();
const issue = {
  number: 17,
  repository_url: 'local',
  state: 'open',
  created_at: old,
  labels: [{ name: 'ai:develop' }],
};
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  merged = 'c'.repeat(40);
const grant = {
  id: 1,
  event: 'labeled',
  actor: { login: 'writer' },
  label: { name: 'ai:develop' },
};
const state = {
  repo: config.repository,
  version: 1,
  issue: 17,
  approval: 1,
  runId: 12,
  attempt: 1,
  status: 'developing',
  updatedAt: old,
  developer: 'codex',
  phase: 'development',
  counts: { requests: 1 },
  base,
  head,
  policy: 'p',
  scope: scope(issue),
};
const comment = (s, signingKey = key) => ({
  user: { login: 'github-actions[bot]' },
  id: 32,
  body: encode(s, signingKey),
});
const repo = { full_name: config.repository };
const ready = {
  number: 18,
  head: { sha: head, ref: 'ai/issue-17', repo },
  base: { sha: base, ref: config.base, repo },
  state: 'open',
  merged: false,
  body: '<!-- ai-dev-workflows ' + config.repository + ' issue 17 -->',
};
const completed = { ...ready, state: 'closed', merged: true, merge_commit_sha: merged };

function directFixture() {
  const child = { ...issue, state: 'closed', state_reason: 'completed', node_id: 'I17' };
  const prev = { ...state, status: 'needs_human' };
  const next = { ...issue, number: 19 };
  const policy = { ...config, dependencies: { githubCompletion: true } };
  const engine = { ...ready };
  const direct = {
    ...completed,
    number: 21,
    merged_at: new Date(now).toISOString(),
    head: { ref: 'feature/direct', repo },
    body: 'Closes #17',
  };
  const api = {
    repo: config.repository,
    head: async () => merged,
    closingPulls: async () => [21],
    list: async (p) =>
      p === '/issues/17/comments'
        ? [comment(prev)]
        : p === '/issues/19/dependencies/blocked_by'
          ? [child]
          : [],
    call: async (p) =>
      p.endsWith('/parent')
        ? null
        : p === '/issues/17'
          ? child
          : p === '/pulls/18'
            ? engine
            : p === '/pulls/21'
              ? direct
              : assert.fail(p),
  };
  const check = () => planFor(api, policy, key, { issue: 19, policy: state.policy }, next);
  return { child, prev, next, engine, direct, api, policy, check };
}

function handoverFixture() {
  const f = directFixture();
  const final = 'd'.repeat(40);
  const actor = { login: 'maintainer', type: 'User' };
  const at = (ms) => new Date(now - ms).toISOString();
  const stop = { event: 'labeled', label: { name: 'ai:stop' }, actor, created_at: at(400000) };
  const events = [grant, stop, { ...stop, event: 'unlabeled', created_at: at(0) }];
  Object.assign(f.prev, { status: 'ci_failed', pullNumber: 18 });
  Object.assign(f.engine, completed, {
    head: { ...ready.head, sha: final },
    merged_by: actor,
    merged_at: at(100000),
  });
  const ci = {
    id: 41,
    head_commit: { id: final, timestamp: at(350000) },
    head_sha: final,
    head_branch: ready.head.ref,
    created_at: at(300000),
    actor,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
  };
  const jobs = config.ci.jobs.map((name) => ({
    name,
    head_sha: final,
    run_attempt: 2,
    conclusion: 'success',
  }));
  const { call, list } = f.api;
  const comparison = { status: 'ahead', merge_base_commit: { sha: head } };
  Object.assign(f.api, {
    writer: async (name) => name === actor.login,
    closingPulls: async () => [18],
    ciRun: async (c, h, n) => {
      assert.equal(h, final);
      assert.equal(n, 18);
      return ci;
    },
    ciJobs: GitHub.prototype.ciJobs,
    call: async (p) =>
      p === '/compare/' + head + '...' + final + '?per_page=1' ? comparison : call(p),
    list: async (p) =>
      p === '/issues/17/events'
        ? events
        : p === '/actions/runs/41/attempts/2/jobs'
          ? jobs
          : list(p),
  });
  return { ...f, events, ci, jobs, comparison };
}

function handoff({ local, rt }) {
  const history = [
    {
      id: rt.runId,
      run_attempt: 1,
      display_title: 'AI 자동 개발 · 이슈 #7',
      head_branch: rt.config.base,
      status: 'completed',
      created_at: new Date(now - 1000).toISOString(),
      conclusion: 'success',
    },
  ];
  const posted = [];
  const { list, call } = rt.repo;
  rt.repo.list = async (path, ...args) => {
    if (path.includes('/runs?')) return history;
    if (path.startsWith('/issues?'))
      return path.includes('state=open&labels=ai%3Adevelop') ? [local.issue] : [];
    return list(path, ...args);
  };
  rt.repo.call = async (path, method, body, ...args) => {
    if (path !== '/actions/workflows/ai-development.yml/dispatches')
      return call(path, method, body, ...args);
    posted.push(body);
    history.unshift({ ...history[0], id: rt.runId + 1, status: 'queued' });
  };
  return {
    history,
    posted,
    scan: (automatic = true, rerun = false) =>
      reconcile(
        rt.repo,
        rt.config,
        rt.key,
        now,
        rt.policySHA,
        undefined,
        automatic,
        undefined,
        undefined,
        rerun,
      ),
  };
}

export {
  config,
  key,
  now,
  old,
  issue,
  base,
  head,
  merged,
  grant,
  state,
  comment,
  repo,
  ready,
  completed,
  directFixture,
  handoverFixture,
  handoff,
};
