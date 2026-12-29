import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { GitHub } from '../src/github/client.ts';
import { Snapshot } from '../src/workspace.ts';
import { hash, parsePolicy } from '../src/policy.ts';

export const readConfig = (name) =>
  readFileSync('examples/' + name + '/ai-development.json', 'utf8');
export function project(t, name, format = 'sha1') {
  const raw = readConfig(name),
    c = parsePolicy(raw);
  const dir = mkdtempSync(join(tmpdir(), 'engine-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  cpSync('examples/' + name, dir, { recursive: true });
  git('init', '-q', '--object-format=' + format, '-b', c.base);
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'initial');
  const issue = {
    state: 'open',
    number: 7,
    repository_url: 'test',
    title: '덧셈과 뺄셈',
    body: '기존 덧셈 유지. 뺄셈 추가.',
    labels:
      name === 'manual'
        ? [{ name: 'ai:develop:claude' }, { name: 'ai:manual-merge' }]
        : [{ name: 'ai:develop' }],
  };
  const calls = [];
  let pr, comment;
  const local = {
    dir,
    c,
    git,
    issue,
    calls,
    reports: [],
    ci: 'pass',
    prCount: 0,
    mergeCount: 0,
    closeCount: 0,
    failAfter: '',
    modelCalls: 0,
    get pr() {
      return pr;
    },
    get comment() {
      return comment;
    },
    advance() {
      writeFileSync(join(dir, 'changelog.txt'), 'updated');
      git('add', '.');
      git('commit', '-qm', 'advance');
    },
  };
  const getRef = (branch) => {
    try {
      return git('rev-parse', '--verify', 'refs/heads/' + branch);
    } catch {
      return null;
    }
  };
  const api = new GitHub(c.repository, 'stub');
  api.access = async () => getRef(c.base);
  api.head = async (ref) => getRef(ref);
  api.writer = async (u) => u === 'maintainer';
  api.lastEdit = async () => null;
  // No batch is modelled here, so every fact stays unknown and is read over REST.
  // GitHub reports the quota with every reply, which these doubles bypass.
  api.restRemaining = 5000;
  const { query } = api;
  api.query = async (body) =>
    body.variables?.ids || body.variables?.owner ? { errors: [{}] } : query.call(api, body);
  api.list = async (path) => {
    if (path === '/issues/8/comments') return structuredClone(local.reports);
    if (path === '/issues/7/comments') return comment ? [comment] : [];
    if (path === '/issues/7/events')
      return issue.labels.map((l, i) => ({
        event: 'labeled',
        label: l,
        actor: { login: 'maintainer' },
        id: i + 1,
      }));
    if (path === '/issues/7/dependencies/blocked_by' || path === '/issues/7/sub_issues') return [];
    if (path.startsWith('/pulls?')) return pr ? [pr] : [];
    if (path.startsWith('/rules/branches'))
      return [
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: c.ci.jobs.map((context) => ({ context })),
          },
        },
      ];
    throw Error(path);
  };
  api.ready = async () => {
    pr.draft = false;
  };
  api.ci = async () => local.ci;
  const reply = (key, response) => {
    if (local.failAfter === key) {
      local.failAfter = '';
      throw Error('response lost');
    }
    return structuredClone(response);
  };
  api.call = async (path, method = 'GET', body) => {
    calls.push(method + ' ' + path);
    if (path === '/issues/8/comments' && method === 'POST') {
      const report = { id: 88, body: body.body, user: { login: 'github-actions[bot]' } };
      local.reports.push(report);
      return reply('report', report);
    }
    if (path === '/issues/comments/88' && method === 'PATCH') {
      const report = local.reports.find((r) => r.id === 88);
      report.body = body.body;
      return reply('report', report);
    }
    if (path.startsWith('/contents/'))
      return { type: 'file', content: Buffer.from(raw).toString('base64') };
    if (path === '/issues/7/parent') return null;
    if (path === '/pulls?state=open&per_page=1') return [];
    if (path === '/issues/7/comments' || path === '/issues/comments/1') {
      if (method === 'GET') return structuredClone(comment);
      comment = { id: 1, body: body.body, user: { login: 'github-actions[bot]' } };
      return reply('comment', comment);
    }
    if (path === '/issues/7') {
      if (method === 'PATCH') {
        local.closeCount++;
        Object.assign(issue, body);
        return reply('close', issue);
      }
      return structuredClone(issue);
    }
    if (path === '/pulls' && method === 'POST') {
      local.prCount++;
      const repo = { full_name: c.repository };
      pr = {
        state: 'open',
        merged: false,
        number: 8,
        node_id: 'pull8',
        body: body.body,
        draft: body.draft,
        head: { repo, sha: getRef(body.head), ref: body.head },
        base: { repo, sha: getRef(body.base), ref: body.base },
      };
      return reply('pr', pr);
    }
    if (path === '/pulls/8') {
      pr.head.sha = getRef(pr.head.ref);
      pr.base.sha = getRef(pr.base.ref);
      return structuredClone(pr);
    }
    if (path === '/pulls/8/merge') {
      local.mergeCount++;
      assert.equal(body.sha, getRef(pr.head.ref));
      git('merge', '--squash', body.sha);
      git('commit', '-qm', 'fixture merge');
      Object.assign(pr, {
        merged: true,
        merged_at: new Date().toISOString(),
        merge_commit_sha: getRef(c.base),
        state: 'closed',
      });
      return reply('merge', pr);
    }
    throw Error(path);
  };
  Object.assign(process.env, {
    AI_CODEX_MODEL: 'test-codex',
    AI_CLAUDE_MODEL: 'test-claude',
    OPENAI_API_KEY: 'test-key',
    ANTHROPIC_API_KEY: 'test-key',
  });
  const rt = {
    config: c,
    issue: 7,
    runId: 123,
    attempt: 1,
    triggerLabel: issue.labels[0].name,
    repo: api,
    pub: api,
    key: 's'.repeat(48),
    resume: false,
    policySHA: hash(raw),
  };
  const hooks = {
    runner: process.env.TEST_DOCKER === '1' ? undefined : () => ({ ok: true, ms: 1 }),
    snapshot: () => new Snapshot(dir, ''),
    request: async (url, opts) => {
      const v = JSON.parse(opts.body);
      local.modelCalls++;
      const codex = url.includes('openai');
      const dev = codex
        ? v.text.format.name === 'development'
        : !!v.output_config.format.schema.properties.edits;
      const result = dev
        ? {
            status: 'completed',
            title: '✨ 계산: 뺄셈 추가',
            summary: '뺄셈 지원',
            edits: [
              {
                path: 'src/sum.mjs',
                before: 'a + b;',
                after: 'a + b;\nexport const subtract = (a, b) => a - b;',
              },
            ],
          }
        : { status: 'pass', verdict: 'approve', summary: '기존 덧셈 유지 확인', findings: [] };
      const response = local.respond?.(dev, result, opts.body) ?? result;
      const text = JSON.stringify(
        !dev &&
          (codex ? v.text.format : v.output_config.format).schema.properties.boundaries &&
          response?.status
          ? { boundaries: [], ...response }
          : response,
      );
      return Response.json(
        codex
          ? {
              status: 'completed',
              model: v.model,
              output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
            }
          : { stop_reason: 'end_turn', model: v.model, content: [{ type: 'text', text }] },
      );
    },
  };
  return { local, rt, hooks };
}
