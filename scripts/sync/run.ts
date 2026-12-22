import { record } from './summary.ts';
import { credentials } from './auth.ts';
import { Blocked, diagnostic, failure } from './diagnostics.ts';
import { strict as assert } from 'node:assert';
import {
  api,
  verifyMergedSources,
  sources,
  prefix,
  head,
  snapshot,
  engine,
  native,
  type Api,
} from './github.ts';
import { publish, merge } from './publish.ts';

let stage = 'setup';
async function run() {
  const env = process.env;
  const mode = env.MODE || 'preview';
  assert(
    mode === 'preview' || mode === 'pr' || mode === 'auto' || mode === 'merge',
    'invalid-mode',
  );
  const { product, identify } = credentials(env, mode !== 'preview');
  const reader = api(env.SOURCE_TOKEN ?? '');
  const get: Api = (path, ...args) =>
    [engine, native].some((repo) => path.startsWith(prefix(repo)))
      ? reader(path, ...args)
      : product(path, ...args);
  stage = 'sources';
  const src = await sources(get);
  assert(src.engine.sha === env.GITHUB_SHA, 'source-changed');
  const apply = mode === 'auto' || mode === 'merge';
  if (apply) await verifyMergedSources(reader, src);
  stage = 'targets';
  const { actor, repos, pat } = await identify(product);
  assert(repos.length > 0, 'no-targets');
  const pending: NonNullable<Awaited<ReturnType<typeof publish>>>[] = [];
  let current = 0,
    changed = 0,
    waiting = 0,
    absent = 0,
    blocked = 0,
    merged = 0,
    errors = 0;
  const holds: Record<string, number> = {};
  function hold(index: number, code: string) {
    record(stage, index, { code }, true);
    blocked++;
    holds[code] = (holds[code] ?? 0) + 1;
    console.log({ index, stage, code });
  }
  function report(index: number, error: unknown) {
    if (error instanceof Blocked) return hold(index, diagnostic(error));
    record(stage, index, failure(error));
    errors++;
    console.error({ index, stage, ...failure(error) });
  }
  for (const [i, repo] of repos.entries()) {
    stage = 'snapshot';
    try {
      const metadata = await get(prefix(repo).slice(0, -1));
      const branch = metadata.default_branch;
      const base = await head(get, repo, branch);
      const { changes, ci, adopted, config, guidanceOnly } = await snapshot(get, repo, base, src);
      if (!adopted || (metadata.fork && !config)) continue;
      if (config)
        assert(config.repository === 'han41858/' + repo && config.base === branch, 'configuration');
      if (!changes.size) {
        current++;
        continue;
      }
      changed++;
      if (mode === 'preview') continue;
      stage = mode === 'merge' ? 'inspect' : 'publish';
      const pr = await publish(
        get,
        { repo, branch, base, changes, ci, actor, pat, guidanceOnly },
        src,
        mode === 'merge',
      );
      if (!pr) {
        record(stage, i + 1, { code: 'absent' });
        absent++;
        continue;
      }
      if (apply) {
        if (!ci && !guidanceOnly) hold(i + 1, 'no-ci');
        else pending.push(pr);
      }
    } catch (error) {
      report(i + 1, error);
    }
  }
  let failures = 0;
  for (const item of pending) {
    const index = repos.indexOf(item.repo) + 1;
    stage = 'checks';
    if (failures >= 2) {
      hold(index, 'stopped');
      continue;
    }
    try {
      if (
        await merge(get, item, src, (step) => {
          stage = step;
        })
      )
        merged++;
      else {
        waiting++;
        record(stage, index, { code: 'waiting' });
        console.log({ index, stage, code: 'waiting' });
      }
    } catch (error) {
      report(index, error);
      if (!(error instanceof Blocked)) failures++;
    }
  }
  console.log({ current, changed, merged, waiting, absent, blocked, errors, holds });
  if (errors || blocked) process.exitCode = 1;
}
run().catch((error) => {
  const info = failure(error);
  record(stage, undefined, info);
  if (info.code === 'source-ci-pending') {
    console.log({ stage, ...info });
    return;
  }
  console.error({ stage, ...info });
  process.exitCode = 1;
});
