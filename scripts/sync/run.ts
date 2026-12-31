import { Halt } from '../../src/policy.ts';
import type { Detail } from './check-detail.ts';
import { record } from './summary.ts';
import { credentials } from './auth.ts';
import { SyncGuard, Blocked, diagnostic, failure } from './diagnostics.ts';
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
import type { Selection } from './plan.ts';
import { waitingTarget, type WaitingTarget } from './followup.ts';

import { applied, observe, proposal, rollout, uncertain, writeRollout } from './rollout.ts';

let stage = 'setup';
const services = { credentials, api, sources, verifyMergedSources, snapshot, publish, merge };
export async function run(
  { credentials, api, sources, verifyMergedSources, snapshot, publish, merge } = services,
  env = process.env,
  selection: Selection = 'both',
) {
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
  assert(['both', 'engine', 'guidance'].includes(selection), 'invalid-selection');
  const src = await sources(get, reader.readRelease, selection);
  assert((src.execution ?? src.engine.sha) === env.GITHUB_SHA, 'source-changed');
  const apply = mode === 'auto' || mode === 'merge';
  if (apply) await verifyMergedSources(reader, src);
  stage = 'targets';
  const { actor, repos, pat } = await identify(product);
  assert(repos.length > 0, 'no-targets');
  const rows = new Map<number, ReturnType<typeof rollout>>();
  const pending: NonNullable<Awaited<ReturnType<typeof publish>>>[] = [];
  const updated = new Set<string>();
  const followups: WaitingTarget[] = [];
  let current = 0,
    changed = 0,
    waiting = 0,
    manual = 0,
    absent = 0,
    blocked = 0,
    merged = 0,
    errors = 0;
  const guard = new SyncGuard();
  const holds: Record<string, number> = {};
  function hold(index: number, code: string) {
    record(stage, index, { code }, true, { label: rows.get(index)?.label });
    blocked++;
    holds[code] = (holds[code] ?? 0) + 1;
    console.log({ index, stage, code });
  }
  function report(index: number, error: unknown, d: Detail = {}) {
    if (error instanceof Blocked) return hold(index, diagnostic(error));
    record(stage, index, failure(error), false, d);
    const row = rows.get(index);
    if (row) uncertain(row, error);
    errors++;
    console.error({ index, stage, ...failure(error) });
  }
  for (const [i, repo] of repos.entries()) {
    stage = 'snapshot';
    if (guard.stopped) {
      hold(i + 1, 'stopped');
      continue;
    }
    try {
      const metadata = await get(prefix(repo).slice(0, -1));
      rows.set(i + 1, rollout(i + 1, metadata.name === repo ? metadata : undefined));
      const branch = metadata.default_branch;
      const base = await head(get, repo, branch);
      const {
        changes,
        ci,
        adopted,
        config,
        guidanceOnly,
        releaseKind,
        rollout: version,
      } = await snapshot(get, repo, base, src);
      if (!adopted || (metadata.fork && !config)) {
        rows.delete(i + 1);
        continue;
      }
      if (config)
        assert(config.repository === 'han41858/' + repo && config.base === branch, 'configuration');
      const row = rollout(
        i + 1,
        metadata.name === repo ? metadata : undefined,
        version,
        changes.size > 0,
      );
      rows.set(i + 1, row);
      await observe(get, row, repo, mode === 'preview', { branch, sha: base });
      if (!changes.size) {
        current++;
        continue;
      }
      changed++;
      if (mode === 'preview') continue;
      if (mode === 'merge' && releaseKind === 'pr-only') {
        row.manual = true;
        manual++;
        continue;
      }
      stage = mode === 'merge' ? 'inspect' : 'publish';
      let previous: string | undefined;
      const pr = await publish(
        get,
        { repo, branch, base, changes, ci, actor, pat, guidanceOnly, releaseKind },
        src,
        mode === 'merge',
        (pr, created) => {
          if (!created) previous = pr?.head?.sha;
          proposal(row, pr, created);
        },
      );
      if (!pr) {
        record(stage, i + 1, { code: 'absent' });
        absent++;
        continue;
      }
      if (releaseKind === 'pr-only') {
        row.manual = true;
        manual++;
      } else if (apply) {
        if (!ci && !guidanceOnly) hold(i + 1, 'no-ci');
        else {
          pending.push(pr);
          if (mode === 'auto' && previous !== pr.sha) updated.add(repo);
        }
      }
    } catch (error) {
      if (stage === 'snapshot' && error instanceof Halt && error.code === 'caller') {
        const row = rows.get(i + 1) ?? rollout(i + 1);
        row.manual = true;
        rows.set(i + 1, row);
        manual++;
        continue;
      }
      if (!rows.has(i + 1)) rows.set(i + 1, rollout(i + 1));
      guard.note(error, false);
      report(i + 1, error);
    }
  }
  for (const item of pending) {
    const index = repos.indexOf(item.repo) + 1;
    stage = 'checks';
    if (guard.stopped) {
      hold(index, 'stopped');
      continue;
    }
    const row = rows.get(index)!;
    row.runs = [];
    const d: Detail = { label: row.label, runs: row.runs };
    try {
      if (
        await merge(
          get,
          item,
          src,
          (step) => {
            stage = step;
            if (step === 'merge') {
              delete d.check;
              delete d.id;
            }
          },
          d,
        )
      ) {
        merged++;
        applied(rows.get(index)!);
      } else {
        waiting++;
        if (updated.has(item.repo)) followups.push(waitingTarget(item, src));
        record(stage, index, { code: 'waiting' }, false, d);
        console.log({ index, stage, code: 'waiting' });
      }
    } catch (error) {
      report(index, error, d);
      guard.note(error, true);
    }
  }
  writeRollout([...rows.values()], mode);
  console.log({ current, changed, merged, waiting, manual, absent, blocked, errors, holds });
  if (errors || blocked) process.exitCode = 1;
  return followups;
}
if (import.meta.main)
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
