import { hash, type State } from './policy.ts';
import type { Json } from './github/client.ts';
import { open, seal } from './repair-context.ts';

export const comparisonGuide =
  'previousBlockers는 이전 판단을 검증할 참고 자료입니다. 누적 검사를 통과해도 삭제·약화된 테스트와 승인 범위 변경 여부를 독립적으로 확인하세요. deltaStart는 직전 후보 대비 수정분의 앞부분입니다. truncated가 참이면 read_revision_diff로 1줄부터 line과 count를 지정해 나머지 수정분까지 확인하세요. 지적 범위 밖에서 기존 동작이나 정상 입력을 좁히거나 바꾼 회귀도 확인하세요. 현재 후보 전체와 검사 결과를 독립 평가하세요. 해결된 지적은 다시 요구하지 마세요. 같은 원인이 남으면 evidence 첫머리에 [R1:unchanged] 또는 [R1:partial]처럼 해당 번호와 진전 여부를 적고 현재 근거를 제시하세요. 새 결함은 번호 없이 독립적으로 기록하세요. 판단 불가는 승인하지 마세요.';
function finding(f: Json) {
  const text = (v: string) => v.replace(/^\[R\d+:(unchanged|partial)\]\s*/, '').trim();
  const evidence = text(f.evidence).replaceAll(f.path + ':' + f.line, f.path + ':line');
  return {
    path: f.path as string,
    line: f.line as number,
    defect: f.defect.slice(0, 110) as string,
    fix: f.fix.slice(0, 100) as string,
    evidence: evidence.slice(0, 90),
    cause: hash(JSON.stringify([f.path, evidence, f.impact, f.fix])),
  };
}
type Prior = { head: string; base: string; items: ReturnType<typeof finding>[] };
export function prior(key: string, s: State) {
  if (!s.priorReview) return;
  const p = open<Prior>(key, s, 'review', s.priorReview);
  if (p.base === s.base && p.head !== s.head) return p;
}
export function comparison(p: Prior, head: string, delta: string, paths: ReadonlySet<string>) {
  return {
    from: p.head,
    to: head,
    items: p.items.map(({ cause, ...item }, i) => ({
      ...item,
      id: 'R' + (i + 1),
      changed: paths.has(item.path),
    })),
    deltaStart: delta.slice(0, 3200),
    truncated: delta.length > 3200,
  };
}
export function compareBlockers(
  s: State,
  key: string,
  blockers: Json[],
  previous?: ReturnType<typeof comparison>,
  old?: Prior,
) {
  const mark = hash(JSON.stringify(blockers.map((v) => [v.path, v.defect]).sort()));
  const items = blockers.map(finding);
  const matched = new Set<number>();
  const pending = new Set<number>();
  let added = 0;
  let unchanged = true;
  for (const [index, item] of items.entries()) {
    const tag = /^\[R(\d+):(unchanged|partial)\]/.exec(blockers[index].evidence);
    const possible =
      old?.items.flatMap((v, i) => (v.path === item.path && v.cause === item.cause ? [i] : [])) ??
      [];
    const i = tag ? Number(tag[1]) - 1 : possible.length === 1 ? possible[0] : -1;
    const before = previous?.items[i];
    if (!before || before.path !== item.path) {
      added++;
      unchanged = false;
      continue;
    }
    matched.add(i);
    if (tag?.[2] === 'partial') pending.add(i);
    if (tag ? tag[2] !== 'unchanged' : before.changed) unchanged = false;
  }
  const remaining = matched.size;
  const absent = (old?.items.length ?? 0) - remaining;
  const repeated = !!(
    old &&
    previous &&
    old.head !== s.head &&
    (mark === s.lastFinding || (unchanged && !absent))
  );
  if (old)
    s.comparison = {
      remaining,
      absent,
      added,
      repeated,
      states: old.items.map((_, i) =>
        pending.has(i) ? 'partial' : matched.has(i) ? 'open' : 'absent',
      ),
    };
  if (!repeated) {
    s.lastFinding = mark;
    // Original findings, provider conversations and raw diffs never enter the journal.
    const snapshot: Prior = { head: s.head!, base: s.base!, items };
    if (key) s.priorReview = seal(key, s, 'review', snapshot);
  }
  return repeated;
}

export const progressGuide =
  '모든 이전 차단이 해결되고 별개의 새 차단만 남았다면 summary에 이전 항목마다 [R1:resolved] 뒤에 변경과 해결 근거를 한 줄로 명시하세요. 부분 해결이나 판단 불가에는 사용하지 마세요.';

// Only grant a new attempt when the old code was actually replaced and the new
// location is independently identifiable. Missing blobs and ambiguous moves abstain.
export function resolvedBeforeNew(
  old: Prior | undefined,
  head: string,
  blockers: Json[],
  notes: string[],
  read: (ref: string, path: string) => string | undefined,
) {
  if (!old?.items.length || old.head === head || !notes.length || !blockers.length) return false;
  const cache = new Map<string, string[]>();
  function lines(ref: string, p: string) {
    const k = ref + ':' + p;
    if (!cache.has(k))
      cache.set(
        k,
        read(ref, p)
          ?.split('\n')
          .map((l) => l.trim()) ?? [],
      );
    return cache.get(k)!;
  }
  const changed = new Set<string>();
  const previousLines = new Set<string>();
  for (const [i, f] of old.items.entries()) {
    const tag = '[R' + (i + 1) + ':resolved]';
    if (
      !notes.every(
        (note) =>
          note.split(tag).length === 2 &&
          note
            .split(tag)[1]
            .split(/[\r\n\[]/)[0]
            .trim().length >= 8 &&
          !/\[R\d+:(partial|unchanged)\]/.test(note),
      )
    )
      return false;
    const before = lines(old.head, f.path)?.[f.line - 1],
      after = lines(head, f.path);
    if (!before || !after?.[f.line - 1] || after.includes(before)) return false;
    previousLines.add(before);
    changed.add(f.path + ':' + f.line);
  }
  return blockers.every((f) => {
    if (
      changed.has(f.path + ':' + f.line) ||
      /\[R\d+:/.test(f.evidence) ||
      old.items.some((v) => v.defect === f.defect.slice(0, 110) || v.cause === finding(f).cause)
    )
      return false;
    const code = lines(head, f.path)?.[f.line - 1];
    return (
      !!code &&
      !previousLines.has(code) &&
      (!old.items.some((v) => v.path === f.path) || lines(old.head, f.path)?.[f.line - 1] === code)
    );
  });
}
