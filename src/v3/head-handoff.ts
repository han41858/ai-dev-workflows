import { authorPattern, recordAuthor } from '../model/profile.ts';
import { isSha, positive, type State } from '../policy.ts';

export interface HeadHandoff {
  pull: number;
  head: string;
  authors: string[];
}

export interface HeadHandoffRecord extends HeadHandoff {
  actor: string;
  runId: number;
  base: string;
  from: Pick<State, 'validated' | 'reviewed'> & { base: string; head: string };
}

// review_head alone keeps its original same-HEAD meaning. Older engines
// reject an unrecognized handoff because the supplied HEAD has no signed proof.
export function headHandoff(note?: string, head?: string): HeadHandoff | false | undefined {
  if (!note?.startsWith('handoff-pr:')) return;
  const match = /^handoff-pr:([1-9]\d*) (\S+)$/.exec(note);
  const pull = Number(match?.[1]);
  if (!match || !positive(pull) || !isSha(head)) return false;
  const authors = match[2] === 'human' ? [] : match[2].split(',').map((id) => id.toLowerCase());
  if (
    authors.length > 8 ||
    new Set(authors).size !== authors.length ||
    authors.some((id) => !authorPattern.test(id) || /:(?:unknown|unconfirmed)$/.test(id))
  )
    return false;
  return { pull, head, authors };
}

export function handoffAuthors(current: State['authors'], authors: readonly string[]) {
  const ledger = { authors: current?.slice() };
  for (const id of authors) {
    const colon = id.indexOf(':');
    recordAuthor(ledger, id.startsWith('codex:') ? 'codex' : 'claude', id.slice(colon + 1));
  }
  return ledger.authors;
}
