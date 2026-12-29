import type { State } from '../policy.ts';
import type { Checkpoint } from '../github/checkpoint.ts';
import type { Json } from '../github/client.ts';
import { estimate } from './pricing.mjs';
import type { normalizeUsage } from './model-usage.mjs';

type Counts = State['counts'];
type Execution = Pick<State, 'status' | 'escalation' | 'updatedAt'>;
const prefix = (e: Execution) => (e.escalation ? 'up_' : 'basic_');
const scale = 1e9;

// The request count comes from durable reservations, including interrupted calls.
// A response contributes usage only once, at the end of that reservation.
export function recordAdaptive(s: State, row: Json, normalized: ReturnType<typeof normalizeUsage>) {
  if (s.models?.profile !== 'adaptive') return;
  function add(key: string, n: number) {
    const k = prefix(s) + key;
    s.counts[k] = (s.counts[k] ?? 0) + n;
  }
  if (Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0) {
    add('ms', row.elapsedMs);
    add('timed', 1);
  }
  if (!row.complete || normalized.cacheMismatch) return;
  const { input, output, read, write } = normalized;
  if (
    input !== undefined &&
    output !== undefined &&
    read !== undefined &&
    write !== undefined &&
    read + write <= input
  ) {
    add('input', input);
    add('output', output);
    add('read', read);
    add('write', write);
    add('measured', 1);
  }
  const cost = estimate({
    agent: row.agent,
    responseModel: row.responseModel,
    complete: row.complete,
    raw: row.usage,
    normalized,
  });
  if (cost !== undefined && Number.isSafeInteger(Math.round(cost * scale))) {
    add('nano', Math.round(cost * scale));
    add('priced', 1);
  }
}
function usage() {
  return {
    requests: 0,
    input: 0,
    output: 0,
    read: 0,
    write: 0,
    measured: 0,
    elapsedMs: 0,
    ms: 0,
    timed: 0,
    nano: 0,
    priced: 0,
  };
}
function collect(target: ReturnType<typeof usage>, counts: Counts, requests: number, key: string) {
  for (const name of Object.keys(target) as (keyof typeof target)[])
    target[name] += name === 'requests' ? requests : (counts[key + name] ?? 0);
}
function split(
  e: Execution,
  c: Counts,
  basic: ReturnType<typeof usage>,
  up: ReturnType<typeof usage>,
) {
  const total = c.requests ?? 0,
    first = e.escalation?.requests ?? total;
  collect(basic, c, first, 'basic_');
  collect(up, c, total - first, 'up_');
  const end = Date.parse(e.updatedAt);
  if (c.basic_started_ms)
    basic.elapsedMs += Math.max(0, (c.up_started_ms ?? end) - c.basic_started_ms);
  if (c.up_started_ms) up.elapsedMs += Math.max(0, end - c.up_started_ms);
}
function outcome(e: Execution) {
  if (e.status === 'completed') return 'success';
  if (e.status === 'failed') return 'failed';
  if (['needs_human', 'ci_failed', 'stopped'].includes(e.status)) return 'held';
  return 'pending';
}
function group() {
  return { ...usage(), jobs: 0, success: 0, failed: 0, held: 0, pending: 0 };
}
const ratio = (a: number, b: number) => (b ? a / b : undefined);

// Input is a set of already verified checkpoints, not untrusted issue comment text.
export function aggregateAdaptive(records: Checkpoint[]) {
  const latest = new Map<string, Checkpoint>();
  for (const c of records) {
    if (c.approval.models?.profile !== 'adaptive') continue;
    const key = JSON.stringify([c.request.repo, c.request.issue, c.approval.event]);
    const old = latest.get(key);
    if (!old || old.execution.updatedAt <= c.execution.updatedAt) latest.set(key, c);
  }
  const basic = usage(),
    handoff = group(),
    rebuild = group(),
    all = group();
  const reasons: Record<string, number> = {};
  for (const { execution: e, usage: c } of latest.values()) {
    const result = outcome(e);
    all.jobs++;
    all[result]++;
    const mode = e.escalation?.mode === 'rebuild' ? rebuild : handoff;
    split(e, c, basic, mode);
    if (e.escalation) {
      mode.jobs++;
      mode[result]++;
      const reason = e.escalation.reason;
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
  }
  const switched = handoff.jobs + rebuild.jobs,
    recovered = handoff.success + rebuild.success;
  const { jobs, success, held, failed, pending } = all;
  const groups = [basic, handoff, rebuild];
  const known = groups.every((g) => g.requests === g.priced);
  return {
    jobs,
    success,
    held,
    failed,
    pending,
    basic,
    handoff,
    rebuild,
    reasons,
    switched,
    recovered,
    baseSuccess: ratio(success - recovered, jobs),
    transition: ratio(switched, jobs),
    recovery: ratio(recovered, switched),
    costPerSuccess:
      known && success ? (basic.nano + handoff.nano + rebuild.nano) / scale / success : undefined,
  };
}
export function adaptiveSummary(models: State['models'], e: Execution, c: Counts) {
  if (models?.profile !== 'adaptive') return '';
  const basic = usage(),
    up = usage();
  split(e, c, basic, up);
  function line(u: ReturnType<typeof usage>) {
    return (
      u.requests +
      '요청 · 입력/출력/캐시 읽기/쓰기 ' +
      (u.measured ? [u.input, u.output, u.read, u.write].join('/') : '미상') +
      ' (' +
      u.measured +
      '/' +
      u.requests +
      ') · 추정 ' +
      (u.priced === u.requests && u.requests ? '$' + u.nano / scale : '미상') +
      ' (' +
      u.priced +
      '/' +
      u.requests +
      ') · 응답 ' +
      (u.timed === u.requests && u.requests ? u.ms + 'ms' : '미상') +
      ' · 경과 ' +
      u.elapsedMs +
      'ms'
    );
  }
  const change = e.escalation;
  return (
    '\n\nadaptive · ' +
    outcome(e) +
    ' · 결함 잔존율 미측정\n\n기본 ' +
    line(basic) +
    (change ? '\n\n상향 ' + change.mode + ' (' + change.reason + ') ' + line(up) : '')
  );
}
