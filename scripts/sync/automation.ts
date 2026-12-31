import { strict as assert } from 'node:assert';
import { isSha } from '../../src/policy.ts';
import { Blocked } from './diagnostics.ts';
import { followup, type WaitingTarget } from './followup.ts';
import { clock, engine, native, prefix, type Api } from './github.ts';
import type { Selection, Sources } from './plan.ts';
import type { Change } from './publish.ts';

// Limit writes to the approved rollout audience. Eligibility is still discovered each run.
const managed = new Set([
  'agentopia',
  'ai-gauge',
  'commit-trail',
  'deep-night',
  'diffs',
  'money-flow',
  'videx',
  'dev-team-context',
]);
export function managedTargets(repos: string[]) {
  return repos.filter((repo) => managed.has(repo));
}

export function guardedWrites(get: Api, enabled: () => Promise<boolean>): Api {
  return async (path, method = 'GET', body) => {
    if (method !== 'GET' && !(await enabled())) throw new Blocked('stopped');
    return get(path, method, body);
  };
}

export async function switchState(get: Api) {
  const { name, value } = await get(prefix(engine) + 'actions/variables/SYNC_ENABLED');
  assert(name === 'SYNC_ENABLED' && (value === 'true' || value === 'false'), 'sync-switch-unknown');
  return value === 'true';
}

// Dispatch payloads are hints. The central runner determines the source SHA using GitHub.
export async function currentSignal(
  get: Api,
  env: NodeJS.ProcessEnv,
  selection: Selection,
  src: Sources,
) {
  const { SYNC_RELEASE_TAG: tag, SYNC_RELEASE_ID: id, SYNC_GUIDANCE_SHA: sha } = env;
  if (tag || id) {
    assert(
      selection === 'engine' && !sha && tag && id && /^[1-9][0-9]*$/.test(id),
      'invalid-signal',
    );
    if (tag !== src.release?.catalog.latest.tag) return false;
    const release = await get(prefix(engine) + 'releases/' + id);
    assert(
      String(release.id) === id &&
        release.tag_name === tag &&
        release.draft === false &&
        release.prerelease === false,
      'invalid-signal',
    );
  }
  if (sha) {
    assert(selection === 'guidance' && isSha(sha), 'invalid-signal');
    if (sha !== src.native.sha) {
      const diff = await get(
        prefix(native) + 'compare/' + sha + '...' + src.native.sha + '?per_page=1',
      );
      return diff.status === 'ahead' && diff.merge_base_commit?.sha === sha;
    }
  }
  return true;
}

type Ticket = { target: WaitingTarget; change: Change };
type Outcome = Awaited<ReturnType<typeof followup>>;

// Recheck the proposals already identified by this run at 30s, 2m, 5m and 12m.
export async function recheckWaiting(
  tickets: Ticket[],
  attempt: (ticket: Ticket) => Promise<Outcome>,
  report: (ticket: Ticket, result: Outcome) => void,
  sleep = clock.sleep,
) {
  let pending = tickets;
  for (const delay of [30_000, 90_000, 180_000, 420_000]) {
    if (!pending.length) return;
    await sleep(delay);
    const waiting = [];
    for (const ticket of pending) {
      const result = await attempt(ticket);
      if (result.status === 'timed-out') waiting.push(ticket);
      else report(ticket, result);
    }
    pending = waiting;
  }
  for (const ticket of pending) report(ticket, { status: 'timed-out' });
}
