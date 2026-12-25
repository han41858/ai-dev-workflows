import { createHmac, timingSafeEqual } from 'node:crypto';
import { hash, isSha, positive, type State } from './policy.ts';

// Separate domain from authority-bearing checkpoints. No comment, URL or free text.
const sign = (key: string, data: string) =>
  createHmac('sha256', key)
    .update('ai-outcome-v1.' + data)
    .digest();
const code = (v?: string) => (v && /^[a-z][a-z0-9_-]{0,63}$/.test(v) ? v : undefined);
function project(
  s: State,
  previous: string | undefined,
  body: string,
  target: boolean,
  manual: boolean,
) {
  const published = Boolean(
    s.reasonCode === 'waiting_preview' &&
    s.status === 'waiting_merge' &&
    s.phase === 'preview' &&
    s.preview?.url &&
    s.preview.published &&
    isSha(s.head) &&
    s.preview.head === s.head &&
    positive(s.pullNumber),
  );
  return {
    repo: s.repo,
    issue: s.issue,
    id: s.runId,
    attempt: s.attempt,
    at: Date.parse(s.updatedAt),
    prev: previous === undefined ? null : hash(previous),
    ref: hash(body),
    status: s.status,
    phase: code(s.phase),
    reason: code(s.reasonCode),
    repairs: s.counts.repairs ?? 0,
    target: target || published,
    published,
    manual,
    merged: isSha(s.mergedSha) && positive(s.pullNumber) && isSha(s.head),
  };
}
export type Transition = ReturnType<typeof project>;
export function receipt(
  s: State,
  key: string,
  previous: string | undefined,
  body: string,
  target: boolean,
  manual: boolean,
) {
  const data = Buffer.from(JSON.stringify(project(s, previous, body, target, manual))).toString(
    'base64url',
  );
  return 'ai-outcome-v1.' + data + '.' + sign(key, data).toString('hex');
}
export function verified(
  line: string,
  key: string,
  repo: string,
  id: number,
  attempt: number,
): Transition | undefined {
  const match = /ai-outcome-v1\.([a-zA-Z0-9_-]{1,4096})\.([0-9a-f]{64})$/.exec(line.trimEnd());
  if (!match || !timingSafeEqual(sign(key, match[1]), Buffer.from(match[2], 'hex'))) return;
  const t: Transition = JSON.parse(Buffer.from(match[1], 'base64url').toString());
  if (
    t.repo === repo &&
    t.id === id &&
    t.attempt === attempt &&
    positive(t.issue) &&
    positive(t.at) &&
    Number.isSafeInteger(t.repairs) &&
    t.repairs >= 0
  )
    return t;
}

// The CLI runs one issue per process. Reconcile and dependency reads do not emit results.
const observers = new WeakMap<
  object,
  {
    issue: number;
    id: number;
    attempt: number;
    manual: boolean;
    target: boolean;
    emit: (line: string) => void;
  }
>();
export function observeOutcomes(
  api: object,
  issue: number,
  id: number,
  attempt: number,
  manual: boolean,
  emit = (line: string) => console.log(line),
) {
  observers.set(api, { issue, id, attempt, manual, target: false, emit });
}
export function targetPreview(api: object, issue: number, target: boolean) {
  const o = observers.get(api);
  if (o?.issue === issue && target) o.target = true;
}
export function stored(
  api: object,
  s: State,
  key: string,
  previous: string | undefined,
  body: string,
) {
  const o = observers.get(api);
  if (!o || o.issue !== s.issue || o.id !== s.runId || o.attempt !== s.attempt || body === previous)
    return;
  try {
    o.emit(receipt(s, key, previous, body, o.target, o.manual));
  } catch {
    /* Reporting must not retry an already confirmed write. */
  }
}

// Transport only. Compare the original digest and reserve the same operation regardless of origin.
export function dispatchInput(checkpoint: string, manual: boolean) {
  return manual ? 'manual:' + checkpoint : checkpoint;
}
export function handoff(raw?: string) {
  const value = raw?.trim() ?? '';
  const tagged = value.startsWith('manual:');
  return { checkpoint: tagged ? value.slice(7) : value || undefined, manual: !value || !!tagged };
}
