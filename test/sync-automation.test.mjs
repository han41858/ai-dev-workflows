import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  currentSignal,
  guardedWrites,
  managedTargets,
  recheckWaiting,
  switchState,
} from '../scripts/sync/automation.ts';

const sha = 'a'.repeat(40);
const next = 'b'.repeat(40);
const source = {
  release: { catalog: { latest: { tag: 'v3.1.0', sha } } },
  native: { sha: next },
};

test('only approved and currently accessible products are passed to snapshot', () => {
  assert.deepEqual(managedTargets(['agentopia', 'fork', 'diffs']), ['agentopia', 'diffs']);
});

test('draft, prerelease and obsolete release dispatches cannot start deployment', async () => {
  const env = { SYNC_RELEASE_TAG: 'v3.1.0', SYNC_RELEASE_ID: '42' };
  const release = { id: 42, tag_name: 'v3.1.0', draft: false, prerelease: false };
  const get = async (path) => {
    assert.equal(path, 'repos/han41858/ai-dev-workflows/releases/42');
    return release;
  };
  assert.equal(await currentSignal(get, env, 'engine', source), true);
  assert.equal(
    await currentSignal(get, { ...env, SYNC_RELEASE_TAG: 'v3.0.0' }, 'engine', source),
    false,
  );
  for (const change of [{ draft: true }, { prerelease: true }, { id: 41 }]) {
    await assert.rejects(
      currentSignal(async () => ({ ...release, ...change }), env, 'engine', source),
      /invalid-signal/,
    );
  }
});

test('guidance queued behind another merged change follows the current verified main', async () => {
  const env = { SYNC_GUIDANCE_SHA: sha };
  const compare = async () => ({ status: 'ahead', merge_base_commit: { sha } });
  assert.equal(await currentSignal(compare, env, 'guidance', source), true);
  assert.equal(
    await currentSignal(async () => ({ status: 'diverged' }), env, 'guidance', source),
    false,
  );
  await assert.rejects(currentSignal(compare, env, 'engine', source), /invalid-signal/);
});

test('each write checks the live switch, and unavailable settings fail closed', async () => {
  const sent = [];
  const states = ['true', 'false', undefined];
  const control = async () => {
    const value = states.shift();
    if (!value) throw new Error('variables unavailable');
    return { name: 'SYNC_ENABLED', value };
  };
  const get = guardedWrites(
    async (path, method) => sent.push([path, method]),
    () => switchState(control),
  );
  await get('product', 'GET');
  await get('product', 'POST');
  await assert.rejects(get('product', 'PUT'), /stopped/);
  await assert.rejects(get('product', 'PATCH'), /unavailable/);
  assert.deepEqual(sent, [
    ['product', 'GET'],
    ['product', 'POST'],
  ]);
});

test('long CI is retried only for still-waiting proposals and the retry budget ends', async () => {
  const [passed, failed, pending] = [{ id: 1 }, { id: 2 }, { id: 3 }];
  const attempts = new Map();
  const results = [];
  const delays = [];
  await recheckWaiting(
    [passed, failed, pending],
    async (ticket) => {
      const count = (attempts.get(ticket) ?? 0) + 1;
      attempts.set(ticket, count);
      if (ticket === passed && count === 3) return { status: 'applied' };
      if (ticket === failed) return { status: 'blocked', code: 'ci-failed' };
      return { status: 'timed-out' };
    },
    (ticket, result) => results.push([ticket.id, result.status]),
    async (delay) => delays.push(delay),
  );
  assert.deepEqual([...attempts.values()], [3, 1, 4]);
  assert.deepEqual(results, [
    [2, 'blocked'],
    [1, 'applied'],
    [3, 'timed-out'],
  ]);
  assert.equal(
    delays.reduce((sum, delay) => sum + delay, 0),
    720_000,
  );
});
