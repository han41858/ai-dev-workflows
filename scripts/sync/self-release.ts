import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireManualMerge } from '../../self/guard.mjs';
import { isSha } from '../../src/policy.ts';
import { check } from '../installation.ts';
import { failure } from './diagnostics.ts';
import {
  api,
  clock,
  engine,
  head,
  owner,
  prefix,
  verifyReleaseSources,
  type Api,
} from './github.ts';
import type { EngineOnlySources } from './plan.ts';
import { merge, publish, type Change } from './publish.ts';
import { decideReleaseUpdate, lookupReleases, type ReadReleaseEvidence } from './releases.ts';

const path = prefix(engine);
const workflows = [
  '.github/workflows/ai-development.yml',
  '.github/workflows/ai-reconcile.yml',
  '.github/workflows/ai-compatibility.yml',
];
const ci = { workflow: 'ci.yml', jobs: ['엔진 및 회귀 테스트'] };

// Wait for this release's dispatch even if it has not appeared yet. A skipped
// or failed run is settled, but an older release's completion is not evidence.
async function propagationSettled(read: Api, releaseId: string) {
  const listing = path + 'actions/workflows/sync.yml/runs?branch=main&per_page=100';
  const runs = (await read(listing)).workflow_runs;
  const title = '공통 변경 대조 · engine · auto · 릴리스 #' + releaseId;
  if (
    !runs.some(
      (run: any) =>
        run.event === 'workflow_dispatch' &&
        run.head_branch === 'main' &&
        run.head_repository?.full_name === owner + '/' + engine &&
        run.display_title === title &&
        run.status === 'completed',
    ) ||
    runs.some((run: any) => run.status !== 'completed')
  )
    return false;
  if (runs.length < 100) return true;
  const active = await Promise.all(
    ['queued', 'pending', 'requested', 'waiting', 'in_progress'].map(
      async (status) => (await read(listing + '&status=' + status)).workflow_runs.length,
    ),
  );
  return active.every((count) => count === 0);
}

export function planSelfPin(root: string, pin: string, next: string) {
  assert(isSha(pin) && isSha(next) && pin !== next, 'engine-pin');
  assert.equal(readFileSync(join(root, 'self/engine.sha'), 'utf8'), pin + '\n', 'engine-pin');
  const changes = new Map([['self/engine.sha', next + '\n']]);
  for (const file of workflows) {
    const body = readFileSync(join(root, file), 'utf8');
    const ref = owner + '/' + engine + '@';
    const pins = [...body.matchAll(/uses: han41858\/ai-dev-workflows@([a-f0-9]+)\b/g)];
    assert(pins.length && pins.every((match) => match[1] === pin), 'engine-pin');
    changes.set(file, body.replaceAll(ref + pin, ref + next));
  }
  return changes;
}

type Services = {
  read: Api;
  write: Api;
  readRelease: ReadReleaseEvidence;
  actor: string;
  root?: string;
  open?: typeof publish;
  finish?: typeof merge;
  sleep?: typeof clock.sleep;
};

export async function updateSelfPin(
  {
    read,
    write,
    readRelease,
    actor,
    root = '.',
    open = publish,
    finish = merge,
    sleep = clock.sleep,
  }: Services,
  {
    base,
    tag,
    id,
    followup,
  }: {
    base: string;
    tag: string;
    id: string;
    followup?: 'activity' | { ref: string; sha: string };
  },
) {
  assert(isSha(base) && /^[1-9][0-9]*$/.test(id), 'release-evidence');
  const latest = async () => {
    const release = await read(path + 'releases/latest');
    return (
      String(release.id) === id &&
      release.tag_name === tag &&
      release.author?.login === owner &&
      release.author?.type === 'User' &&
      release.draft === false &&
      release.prerelease === false
    );
  };
  if (!(await latest())) return 'superseded-signal';
  const catalog = await lookupReleases(readRelease);
  assert(catalog, 'release-evidence');
  if (catalog.latest.tag !== tag) return 'superseded-signal';
  assert((await head(read, engine, 'main')) === base, 'source-changed');
  const releaseSha = catalog.latest.sha;
  if (releaseSha !== base) {
    const diff = await read(path + 'compare/' + releaseSha + '...' + base + '?per_page=1');
    assert(
      diff.status === 'ahead' && diff.merge_base_commit?.sha === releaseSha,
      'release-not-on-main',
    );
  }

  const s: EngineOnlySources = {
    selection: 'engine',
    execution: base,
    engine: { sha: releaseSha, changed: async () => true },
    release: { catalog, read: readRelease },
  };
  const plan = await decideReleaseUpdate(readRelease, root, catalog);
  if (plan.kind === 'hold') return plan.reason;
  if (plan.kind === 'keep') return 'already-current';
  assert.equal(check(root).pin, plan.installed.pin, 'engine-pin');
  await verifyReleaseSources(read, s);
  requireManualMerge(await read(path + 'rules/branches/main'));

  const get: Api = async (route, method = 'GET', body) => {
    assert(route.startsWith(path), 'unexpected-actor');
    if (method === 'GET') return read(route);
    assert(await latest(), 'source-changed');
    if (method === 'PUT') {
      requireManualMerge(await read(path + 'rules/branches/main'));
      assert(await propagationSettled(read, id), 'propagation-active');
    }
    return write(route, method, body);
  };
  const changes = planSelfPin(root, plan.installed.pin, releaseSha);
  const baseline = await read(path + 'git/trees/' + base + '?recursive=1');
  assert(
    baseline.truncated === false &&
      [...changes.keys()].every((file) =>
        baseline.tree.some(
          (entry: { path: string; mode: string; type: string }) =>
            entry.path === file && entry.mode === '100644' && entry.type === 'blob',
        ),
      ),
    'tree-mismatch',
  );
  const change: Change = {
    repo: engine,
    branch: 'main',
    base,
    changes,
    ci,
    // Publication is the authorization for this pin-only PR, including MAJOR releases.
    releaseKind: 'auto-candidate',
    actor,
    selfRelease: true,
  };
  const pending = await open(get, change, s, !!followup);
  if (followup && !pending) return 'no-pending-proposal';
  if (
    followup &&
    followup !== 'activity' &&
    (pending?.ref !== followup.ref || pending?.sha !== followup.sha)
  )
    return 'stale-ci-signal';
  assert(pending, 'stale-proposal');
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '자기 개발 갱신 PR #' + pending.number + '\n');
  for (const delay of [0, 30_000, 90_000, 180_000, 420_000]) {
    if (delay) await sleep(delay);
    if (!(await latest())) return 'superseded-signal';
    if ((await head(read, engine, 'main')) !== base) return 'base-advanced';
    if (!(await propagationSettled(read, id))) return 'pending-propagation';
    if (await finish(get, pending, s)) return 'merged';
  }
  return 'pending-ci-or-development';
}

async function run(env: NodeJS.ProcessEnv) {
  assert(env.GITHUB_REPOSITORY === owner + '/' + engine && env.GITHUB_REF === 'refs/heads/main');
  const reader = api(env.SOURCE_TOKEN ?? '');
  assert(!(env.APP_TOKEN && env.AI_GITHUB_TOKEN), 'invalid-auth');
  const writer = api(env.APP_TOKEN || env.AI_GITHUB_TOKEN || '', true);
  const user = env.APP_TOKEN ? undefined : await writer('user');
  const actor = env.APP_TOKEN
    ? env.APP_SLUG && env.APP_SLUG + '[bot]'
    : user.login === owner && user.type === 'User' && owner;
  assert(actor, 'unexpected-actor');
  const followup =
    env.GITHUB_EVENT_NAME === 'workflow_run'
      ? env.CI_REF === 'main'
        ? 'activity'
        : { ref: env.CI_REF ?? '', sha: env.CI_HEAD ?? '' }
      : undefined;
  if (followup && followup !== 'activity')
    assert(/^sync\/self-release-[a-f0-9]{40,64}$/.test(followup.ref) && isSha(followup.sha));
  const release = followup ? await reader(path + 'releases/latest') : undefined;
  return updateSelfPin(
    { read: reader, write: writer, readRelease: reader.readRelease, actor },
    {
      base: env.GITHUB_SHA ?? '',
      tag: release?.tag_name ?? env.RELEASE_TAG ?? '',
      id: release ? String(release.id) : (env.RELEASE_ID ?? ''),
      followup,
    },
  );
}

if (import.meta.main) {
  let outcome: string;
  try {
    outcome = await run(process.env);
    if (
      ![
        'merged',
        'already-current',
        'superseded-signal',
        'stale-ci-signal',
        'no-pending-proposal',
        'pending-propagation',
      ].includes(outcome)
    )
      process.exitCode = 1;
  } catch (error) {
    const detail = failure(error);
    outcome = [detail.code, detail.operation, detail.outcome].filter(Boolean).join(' · ');
    process.exitCode = 1;
  }
  const summary = '자기 개발용 고정 SHA 갱신 · ' + outcome + '\n';
  console.log(summary.trim());
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
