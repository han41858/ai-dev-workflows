import { credentials } from './auth.ts';
import { Blocked, diagnostic } from './diagnostics.ts';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import { api, sources, prefix, head, snapshot, engine, native, type Api } from './github.ts';
import { publish, merge } from './publish.ts';

let stage = 'setup';
async function run() {
  const env = process.env;
  const mode = env.MODE || 'preview';
  assert(mode === 'preview' || mode === 'pr' || mode === 'auto', 'invalid-mode');
  const { product, identify } = credentials(env, mode !== 'preview');
  const reader = api(env.SOURCE_TOKEN ?? '');
  const get: Api = (path, ...args) =>
    [engine, native].some((repo) => path.startsWith(prefix(repo)))
      ? reader(path, ...args)
      : product(path, ...args);
  stage = 'sources';
  const src = await sources(get);
  assert(src.engine.sha === env.GITHUB_SHA, 'source-changed');
  stage = 'targets';
  const { actor, repos, pat } = await identify(product);
  assert(repos.length > 0, 'no-targets');
  const pending: Awaited<ReturnType<typeof publish>>[] = [];
  let current = 0,
    changed = 0,
    blocked = 0,
    merged = 0,
    errors = 0;
  const approved = env.APPROVED_PAIR ?? '';
  const holds: Record<string, number> = {};
  function hold(index: number, code: string) {
    blocked++;
    holds[code] = (holds[code] ?? 0) + 1;
    console.log({ index, stage, code });
  }
  function report(index: number, error: unknown) {
    if (error instanceof Blocked) return hold(index, diagnostic(error));
    errors++;
    console.error({ index, stage, code: diagnostic(error) });
  }
  for (const [i, repo] of repos.entries()) {
    stage = 'snapshot';
    try {
      const metadata = await get(prefix(repo).slice(0, -1));
      const branch = metadata.default_branch;
      const base = await head(get, repo, branch);
      const { changes, ci, adopted, config } = await snapshot(get, repo, base, src);
      if (!adopted || (metadata.fork && !config)) continue;
      if (config)
        assert(config.repository === 'han41858/' + repo && config.base === branch, 'configuration');
      if (!changes.size) {
        current++;
        continue;
      }
      changed++;
      if (mode === 'preview') continue;
      stage = 'publish';
      const pr = await publish(get, { repo, branch, base, changes, ci, actor, pat }, src);
      if (mode === 'auto') {
        if (!ci || approved !== src.engine.sha + ':' + src.native.sha)
          hold(i + 1, ci ? 'approval-required' : 'no-ci');
        else pending.push(pr);
      }
    } catch (error) {
      report(i + 1, error);
    }
  }
  const deadline = Date.now() + 30 * 60_000;
  let failures = 0;
  while (pending.length && Date.now() < deadline && failures < 2) {
    for (const item of [...pending]) {
      try {
        if (
          !(await merge(get, item, src, approved, (step) => {
            stage = step;
          }))
        )
          continue;
        merged++;
      } catch (error) {
        report(repos.indexOf(item.repo) + 1, error);
        if (!(error instanceof Blocked)) failures++;
      }
      pending.splice(pending.indexOf(item), 1);
      if (failures >= 2) break;
    }
    if (pending.length && failures < 2) await sleep(45000);
  }
  stage = 'waiting';
  for (const item of pending)
    hold(repos.indexOf(item.repo) + 1, failures >= 2 ? 'stopped' : 'deadline');
  console.log({ current, changed, merged, blocked, errors, holds });
  if (errors || blocked) process.exitCode = 1;
}
run().catch((error) => {
  console.error({ stage, code: diagnostic(error) });
  process.exitCode = 1;
});
