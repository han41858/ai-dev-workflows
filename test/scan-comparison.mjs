import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world } from './graphql-world.mjs';
test('신호 10건의 대조 모의 측정', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 28, 10) });
  const w = await world(t);
  w.etags = true;
  w.remaining = 10000;
  const scans = Number(process.argv[2] ?? 2);
  for (let i = 0; i < scans; i++) {
    const { result } = await w.scan();
    if (result instanceof Error) throw result;
  }
  assert.deepEqual([...w.dispatched].sort(), [301, 302, 303, 304, 401, 402]);
  t.diagnostic(
    JSON.stringify({
      scans,
      rest: w.rest.length,
      notModified: w.notModified,
      charged: w.rest.length - w.notModified,
      graphql: w.queries,
      targets: w.dispatched.length,
    }),
  );
});

test('한도 초기화와 후속 신호 사이의 모의 지연', async (t) => {
  const start = Date.UTC(2026, 11, 28, 10);
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const w = await world(t);
  w.remaining = 0;
  const stop = await w.scan();
  assert.equal(w.dispatched.length, 0);
  const first = w.reset + 17000;
  t.mock.timers.setTime(first);
  w.clear();
  const wakes = [];
  w.onRest = (path) => {
    if (path.endsWith('/dispatches')) wakes.push(Date.now());
  };
  await w.scan();
  await w.scan();
  assert.deepEqual([...w.dispatched].sort(), [301, 302, 303, 304, 401, 402]);
  assert.equal(wakes.length, 6);
  assert.equal(wakes[0] - w.reset, 17000);
  t.diagnostic(JSON.stringify({ stop: stop.result?.code, delay: wakes[0] - w.reset }));
});
