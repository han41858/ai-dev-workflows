import { complete } from './contract.ts';
import {
  connectionFailure,
  githubFailure,
  GitHubFailure,
  operationOf,
  transient,
} from './diagnostics.ts';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isSha, safePath } from '../../src/policy.ts';
import { documentPath, plan, type Files, type Selection, type Sources } from './plan.ts';
import { lookupReleases, type ReadReleaseEvidence } from './releases.ts';

export const owner = 'han41858';
export const engine = 'ai-dev-workflows',
  native = 'ai-native';
type Entry = { path: string; mode: string; type: string; sha: string };
export type Api = (path: string, method?: string, body?: unknown) => Promise<any>;
export const clock = { sleep: (ms: number): Promise<unknown> => sleep(ms) };
// A read is repeated at most twice, and never starts again after this much time.
const retryWindow = 30000;
export function api(token: string, write = false): Api & { readRelease: ReadReleaseEvidence } {
  assert(token, 'token-missing');
  async function send(path: string, method: string, body: unknown) {
    let r, text;
    try {
      r = await fetch('https://api.github.com/' + path, {
        method,
        // Never followed. The status separates a redirect from a connection failure.
        redirect: 'manual',
        signal: AbortSignal.timeout(25000),
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (r.ok) text = await r.text();
    } catch (error) {
      throw connectionFailure(method, path, error);
    }
    if (text === undefined) throw await githubFailure(method, path, r);
    const operation = operationOf(method, path);
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new GitHubFailure('invalid-response', operation, 'body');
    }
    if (data === null || typeof data !== 'object')
      throw new GitHubFailure('invalid-response', operation, 'body');
    if (!complete(operation, path, data))
      throw new GitHubFailure('invalid-response', operation, 'fields');
    return { data, link: r.headers.get('link') };
  }
  async function request(path: string, method = 'GET', body?: unknown) {
    assert(method === 'GET' || write);
    const started = Date.now();
    for (let i = 0; ; i++) {
      try {
        return await send(path, method, body);
      } catch (error) {
        const wait = 2000 * (i + 1);
        if (
          method !== 'GET' ||
          i >= 2 ||
          !transient(error) ||
          Date.now() - started + wait > retryWindow
        )
          throw error;
        await clock.sleep(wait);
      }
    }
  }
  return Object.assign(
    async (path: string, method?: string, body?: unknown) =>
      (await request(path, method, body)).data,
    {
      readRelease: async (path: string) => {
        assert(path.startsWith(prefix(engine)));
        return request(path);
      },
    },
  );
}
export const prefix = (repo: string) => {
  assert(/^[a-z0-9][a-z0-9_.-]*$/i.test(repo));
  return 'repos/' + owner + '/' + repo + '/';
};
export async function head(get: Api, repo: string, branch: string) {
  const sha = (await get(prefix(repo) + 'commits/' + encodeURIComponent(branch))).sha;
  assert(isSha(sha));
  return sha;
}
export async function targets(get: Api, pat = false) {
  const repos: string[] = [];
  for (let page = 1; ; page++) {
    const repositories = pat
      ? await get('user/repos?affiliation=owner&per_page=100&page=' + page)
      : (await get('installation/repositories?per_page=100&page=' + page)).repositories;
    for (const r of repositories) {
      assert(r.owner.login === owner);
      if (
        r.size !== 0 &&
        !r.archived &&
        !r.disabled &&
        (pat || !r.fork) &&
        ![engine, native].includes(r.name)
      )
        repos.push(r.name);
    }
    if (repositories.length < 100) return [...new Set(repos)];
  }
}
async function verifyEngineCI(get: Api, sha: string, workflow: string, job: string) {
  const path = prefix(engine);
  const { workflow_runs: runs } = await get(
    path + 'actions/workflows/' + workflow + '/runs?event=push&branch=main&head_sha=' + sha,
  );
  const run = runs[0];
  assert(
    run?.head_sha === sha &&
      run.head_repository?.full_name === owner + '/' + engine &&
      run.event === 'push' &&
      run.head_branch === 'main' &&
      run.path === '.github/workflows/' + workflow,
    'source-ci',
  );
  assert(
    !(
      run.conclusion == null &&
      ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(run.status)
    ),
    'source-ci-pending',
  );
  assert(run.status === 'completed' && run.conclusion === 'success', 'source-ci');
  const { jobs, total_count: total } = await get(
    path + 'actions/runs/' + run.id + '/jobs?per_page=100',
  );
  // The same evidence as a product check: the whole list, with one job of this run,
  // this attempt and this commit. A new run of one commit starts again at attempt 1.
  const required = jobs.filter((j: any) => j.name === job);
  assert(
    total === jobs.length &&
      required.length === 1 &&
      required[0].status === 'completed' &&
      required[0].conclusion === 'success' &&
      required[0].head_sha === sha &&
      required[0].run_id === run.id &&
      required[0].run_attempt === run.run_attempt,
    'source-ci',
  );
}
export async function source(
  get: Api,
  repo: string,
  workflow: string,
  job: string,
  pattern: RegExp,
) {
  const path = prefix(repo);
  const sha = await head(get, repo, 'main');
  if (repo === engine) await verifyEngineCI(get, sha, workflow, job);
  const cache = new Map<string, boolean>();
  return {
    sha,
    async changed(old: string) {
      assert(isSha(old));
      if (!cache.has(old)) {
        const diff = await get(path + 'compare/' + old + '...' + sha);
        assert(diff.status === 'ahead' && diff.files.length < 300);
        cache.set(
          old,
          diff.files.some(
            (f: any) => pattern.test(f.filename) || pattern.test(f.previous_filename ?? ''),
          ),
        );
      }
      return cache.get(old)!;
    },
  };
}
// Auto-apply trusts a merged PR at each exact tip, never a direct push.
export async function verifyMergedSources(get: Api, sources: Sources) {
  const checks = [[engine, sources.execution ?? sources.engine.sha]];
  if (sources.selection !== 'engine') checks.push([native, sources.native.sha]);
  if (sources.release && sources.engine.sha !== sources.execution)
    checks.push([engine, sources.engine.sha]);
  for (const [repo, sha] of checks) {
    assert(isSha(sha));
    const pulls = await get(prefix(repo) + 'commits/' + sha + '/pulls?per_page=100');
    assert(
      pulls.some(
        (pr: any) =>
          pr.merged_at &&
          pr.merge_commit_sha === sha &&
          pr.base.ref === 'main' &&
          pr.base.repo.full_name === owner + '/' + repo,
      ),
      'source-not-merged',
    );
  }
}
export async function verifyReleaseSources(get: Api, sources: Sources) {
  await verifyMergedSources(get, sources);
  if (sources.release) {
    await verifyEngineCI(get, sources.engine.sha, 'ci.yml', '엔진 및 회귀 테스트');
  }
}
export async function sources(
  get: Api,
  readRelease?: ReadReleaseEvidence,
  selection: Selection = 'both',
): Promise<Sources> {
  const e = await source(
    get,
    engine,
    'ci.yml',
    '엔진 및 회귀 테스트',
    /^(src\/|action\.ya?ml$|templates\/(?:v3\/)?ai-|scripts\/(?:installation|check)\.ts$|package(?:-lock)?\.json$)/,
  );
  const n = await source(get, native, '', '', /^(AGENTS\.md$|docs\/.*\.md$)/);
  const guide = await get(prefix(native) + 'contents/AGENTS.md?ref=' + n.sha);
  const text = Buffer.from(guide.content, 'base64').toString('utf8');
  assert(
    text.startsWith('# AGENTS.md\n') &&
      text.includes('\n## 작업 원칙\n') &&
      !/<!--\s*ai-native:|^(?:<<<<<<<|=======|>>>>>>>)/m.test(text),
  );
  const links = [...text.matchAll(/\]\((?!https?:\/\/|#)([^)#]+)(?:#[^)]*)?\)/g)].map((m) => m[1]);
  assert(links.length);
  const tree = await get(prefix(native) + 'git/trees/' + n.sha + '?recursive=1');
  assert(!tree.truncated);
  for (const link of new Set(links))
    assert(
      /^docs\/[a-z0-9-]+\.md$/.test(link) &&
        tree.tree.some(
          (f: Entry & { size: number }) => f.path === link && f.mode === '100644' && f.size > 0,
        ),
    );
  let releases: Sources['release'];
  if (readRelease && selection !== 'guidance') {
    const catalog = await lookupReleases(readRelease);
    assert(catalog, 'release-evidence');
    if (catalog.latest.sha !== e.sha) {
      const diff = await get(prefix(engine) + 'compare/' + catalog.latest.sha + '...' + e.sha);
      assert(
        diff.status === 'ahead' && diff.merge_base_commit?.sha === catalog.latest.sha,
        'release-not-on-main',
      );
    }
    releases = { catalog, read: readRelease };
  }
  const result: Sources = {
    selection,
    execution: e.sha,
    release: releases,
    engine: releases ? { ...e, sha: releases.catalog.latest.sha } : e,
    native: {
      ...n,
      async read(sha: string) {
        assert(isSha(sha));
        const file = await get(prefix(native) + 'contents/AGENTS.md?ref=' + sha);
        assert(file.encoding === 'base64');
        return Buffer.from(file.content, 'base64').toString('utf8');
      },
    },
  };
  if (releases) await verifyReleaseSources(get, result);
  return result;
}
export async function snapshot(get: Api, repo: string, sha: string, sources: Sources) {
  const path = prefix(repo);
  const data = await get(path + 'git/trees/' + sha + '?recursive=1');
  assert(!data.truncated);
  const entries: Entry[] = data.tree.filter((e: Entry) =>
    /^(AGENTS\.md|\.github\/(ai-development\.json|workflows\/[^/]+\.ya?ml))$/.test(e.path),
  );
  const files: Files = new Map();
  const dir = mkdtempSync(join(tmpdir(), 'sync-'));
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    const load = async (e: Entry) => {
      assert(safePath(e.path) && e.mode === '100644' && e.type === 'blob' && isSha(e.sha));
      const blob = await get(path + 'git/blobs/' + e.sha);
      assert(blob.encoding === 'base64' && blob.size < 1024 * 1024);
      const content = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(
        Buffer.from(blob.content, 'base64'),
      );
      files.set(e.path, content);
      if (!documentPath.test(e.path)) writeFileSync(join(dir, e.path), content, { flag: 'wx' });
    };
    for (const entry of entries) await load(entry);
    return await plan(dir, files, sources, async (include) => {
      for (const entry of data.tree) if (include(entry.path)) await load(entry);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
