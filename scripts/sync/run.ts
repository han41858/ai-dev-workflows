import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  api,
  targets,
  sources,
  prefix,
  head,
  snapshot,
  engine,
  native,
  type Api,
} from './github.ts';
import { publish, merge } from './publish.ts';

async function run() {
  const env = process.env;
  const mode = env.MODE;
  assert(mode === 'preview' || mode === 'pr' || mode === 'auto');
  const product = api(env.APP_TOKEN ?? '', mode !== 'preview');
  const reader = api(env.SOURCE_TOKEN ?? '');
  const get: Api = (path, ...args) =>
    [engine, native].some((repo) => path.startsWith(prefix(repo)))
      ? reader(path, ...args)
      : product(path, ...args);
  const bot = env.APP_SLUG + '[bot]';
  assert(env.APP_SLUG);
  const src = await sources(get);
  assert(src.engine.sha === env.GITHUB_SHA);
  const repos = await targets(get);
  assert(repos.length > 0);
  const pending: Awaited<ReturnType<typeof publish>>[] = [];
  let current = 0,
    changed = 0,
    blocked = 0,
    merged = 0,
    errors = 0;
  const approved = env.APPROVED_PAIR ?? '';
  for (const repo of repos) {
    try {
      const branch = (await get(prefix(repo).slice(0, -1))).default_branch;
      const base = await head(get, repo, branch);
      const { changes, ci, adopted, config } = await snapshot(get, repo, base, src);
      if (!adopted) continue;
      if (config) assert(config.repository === 'han41858/' + repo && config.base === branch);
      if (!changes.size) {
        current++;
        continue;
      }
      changed++;
      if (mode === 'preview') continue;
      const pr = await publish(get, { repo, branch, base, changes, ci, bot }, src);
      if (mode === 'auto') {
        if (!ci || approved !== src.engine.sha + ':' + src.native.sha) blocked++;
        else pending.push(pr);
      }
    } catch {
      errors++;
    }
  }
  const deadline = Date.now() + 30 * 60_000;
  let failures = 0;
  while (pending.length && Date.now() < deadline && failures < 2) {
    for (const item of [...pending]) {
      try {
        if (!(await merge(get, item, src, approved))) continue;
        merged++;
      } catch {
        errors++;
        failures++;
      }
      pending.splice(pending.indexOf(item), 1);
      if (failures >= 2) break;
    }
    if (pending.length && failures < 2) await sleep(45000);
  }
  blocked += pending.length;
  console.log({ current, changed, merged, blocked, errors });
  if (errors || blocked) process.exitCode = 1;
}
run().catch(() => {
  console.error('인증·원본 검증 또는 대상 조회 실패');
  process.exitCode = 1;
});
