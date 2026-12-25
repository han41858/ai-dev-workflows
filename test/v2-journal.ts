// Regression fixtures only. Production never writes a previous engine record.
import { CommentStore, readSigned, signedComment } from '../src/github/journal.ts';
import { stored } from '../src/outcome.ts';
import { Halt, type State, type Policy } from '../src/policy.ts';
type Limits = Policy['limits'];
export function encode(s: State, key: string, limits?: Limits) {
  return signedComment(s, key, limits, s);
}
export function decode(body: string, repo: string, issue: number, key: string): State | undefined {
  const record = readSigned(body, repo, issue, key);
  if (record?.version === 3) throw new Halt('state_incompatible', '기록 형식 불일치');
  return record;
}
export class Journal extends CommentStore {
  async load() {
    const c = await this.find();
    if (!c) return;
    this.id = c.id;
    this.last = c.body;
    return decode(c.body, this.api.repo, this.issue, this.key);
  }
  async save(s: State, limits?: Limits) {
    const previous = this.last;
    await this.publish(() => {
      if (['failed', 'needs_human', 'stopped', 'ci_failed'].includes(s.status) && !s.reasonCode)
        s.reasonCode = 'unknown';
      s.updatedAt = new Date().toISOString();
      return encode(s, this.key, limits);
    });
    stored(this.api, s, this.key, previous, this.last!);
  }
}
