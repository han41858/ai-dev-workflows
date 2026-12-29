import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { Halt, hash, requireThat, type State } from './policy.ts';
import { publicModelText } from './review-report.ts';

type Purpose = 'ci' | 'review' | 'regression';
function keyFor(key: string, s: State, kind: Purpose) {
  return Buffer.from(
    hkdfSync(
      'sha256',
      key,
      'ai-dev-workflows/repair/v1',
      JSON.stringify([kind, s.repo, s.issue, s.approval, s.policy]),
      32,
    ),
  );
}
// Signed progress comments are visible to readers. Never serialize the clear text.
export function seal(key: string, s: State, kind: Purpose, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(key, s, kind), iv);
  return Buffer.concat([
    iv,
    cipher.update(JSON.stringify(value)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64url');
}
export function open<T>(key: string, s: State, kind: Purpose, data: string): T {
  try {
    const raw = Buffer.from(data, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', keyFor(key, s, kind), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(-16));
    return JSON.parse(
      Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString(),
    );
  } catch {
    throw new Halt('checkpoint_invalid', '보완 근거를 확인할 수 없습니다.');
  }
}
export type Contract = {
  issue: number;
  pr: number;
  base: string;
  head: string;
  source: string;
  requirement: string;
};
export function contract(note?: string): Contract | false | undefined {
  if (!note?.startsWith('approve-ci:')) return;
  try {
    const v = JSON.parse(note.slice('approve-ci:'.length));
    if (
      note.length <= 2000 &&
      Object.keys(v).sort().join(',') === 'base,head,issue,pr,requirement,source' &&
      typeof v.requirement === 'string' &&
      publicModelText(v.requirement)
    )
      return v;
  } catch {
    /* malformed approval must not become a diagnostic */
  }
  return false;
}
// Bind a scope hold to the failed candidate without retaining the free-form note.
export function ciScopeId(v: Omit<Contract, 'requirement'>, stop?: number) {
  return hash(JSON.stringify([v.issue, v.pr, v.base, v.head, v.source, stop]));
}
export function grant(key: string, s: State, actor: string, v: Contract) {
  return {
    actor,
    base: v.base,
    pr: v.pr,
    head: v.head,
    source: v.source,
    runId: s.runId,
    attempt: s.attempt,
    stop: s.confirmedStop,
    digest: hash(v.requirement),
    sealed: seal(key, s, 'ci', v.requirement),
  };
}
// The original grant is immutable. Only the signed branch advanced by the engine can
// carry it forward after a charged fast-forward of the base.
export function matchesGrantBase(
  grant: NonNullable<State['ciGrant']>,
  base: State['base'],
  head: State['head'],
  counts: State['counts'],
) {
  return (
    grant.base === base || (!!base && !!head && grant.head !== head && counts.base_refresh > 0)
  );
}
export function approved(key: string, s: State) {
  if (!s.ciGrant) return;
  const { sealed, ...facts } = s.ciGrant;
  const requirement = open<string>(key, s, 'ci', sealed);
  requireThat(
    facts.digest === hash(requirement) &&
      matchesGrantBase(s.ciGrant, s.base, s.head, s.counts) &&
      s.pullNumber === facts.pr &&
      s.confirmedStop === facts.stop &&
      s.counts.manual_ci === 1,
    'ci_candidate',
    '승인된 CI 조건의 대상이 다릅니다.',
  );
  return { ...facts, issue: s.issue, requirement };
}
