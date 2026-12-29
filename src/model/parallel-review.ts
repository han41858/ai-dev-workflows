import { publicExcerpt } from '../review-report.ts';
import type { Json } from '../github/client.ts';
import type { Step } from './profile.ts';

export type Attempt = { step: Step; tools: boolean };

// Rendezvous at the transport boundaries. Both requests run concurrently, but a
// single writer reserves the whole round and records both outcomes before either
// conversation may ask for more. A finished reviewer drops out of later rounds.
class Round<T> {
  waiting: { value: T; resolve: () => void; reject: (error: unknown) => void }[] = [];
  commit: (values: T[]) => Promise<void>;
  constructor(commit: (values: T[]) => Promise<void>) {
    this.commit = commit;
  }
  join(value: T, active: number) {
    return new Promise<void>((resolve, reject) => {
      this.waiting.push({ value, resolve, reject });
      this.flush(active);
    });
  }
  flush(active: number) {
    if (!active || this.waiting.length !== active) return;
    const group = this.waiting.splice(0);
    this.commit(group.map((item) => item.value)).then(
      () => group.forEach((item) => item.resolve()),
      (error) => group.forEach((item) => item.reject(error)),
    );
  }
}

export class ParallelReview {
  active = 2;
  before: Round<Attempt>;
  after: Round<Json>;
  constructor(
    start: (values: Attempt[]) => Promise<void>,
    finish: (rows: Json[]) => Promise<void>,
  ) {
    this.before = new Round(start);
    this.after = new Round(finish);
  }
  async run(ask: (step: Step) => Promise<Json>) {
    const results = await Promise.allSettled(
      (['review', 'second_review'] as const).map(async (step) => {
        try {
          return await ask(step);
        } catch (error) {
          this.before.commit = async () => {
            throw error;
          };
          throw error;
        } finally {
          this.active--;
          this.before.flush(this.active);
        }
      }),
    );
    const [first, second] = results;
    if (first.status === 'rejected') throw first.reason;
    if (second.status === 'rejected') throw second.reason;
    return combineReviews(first.value, second.value);
  }
}

function combineReviews(a: Json, b: Json) {
  const both = [a, b];
  const held = both.find((r) => r.status === 'needs_human');
  const verdict = both.some((r) => r.verdict === 'major')
    ? 'major'
    : both.some((r) => r.verdict === 'minor')
      ? 'minor'
      : 'approve';
  const findings = new Map<string, Json>();
  for (const r of both)
    for (const f of r.findings) {
      const key = JSON.stringify([f.level, f.path, f.line, f.defect]);
      if (!findings.has(key)) findings.set(key, f);
    }
  // Holds suppress free text, but keep the safe location hints from both reviews.
  if (held) return { ...held, findings: [...findings.values()] };
  return {
    status: verdict === 'approve' ? 'pass' : 'changes_requested',
    verdict,
    reviewNotes: both.map((r) => r.summary),
    summary: both
      .map(
        (r, i) =>
          (i ? '추가 독립 리뷰' : '독립 리뷰') +
          ' (' +
          r.verdict +
          ') ' +
          publicExcerpt(r.summary, 165),
      )
      .join(' / '),
    findings: [...findings.values()],
    boundaries: both.flatMap((r) => r.boundaries ?? []),
  };
}
