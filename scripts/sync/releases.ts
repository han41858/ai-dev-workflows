import { isSha, positive, safePath } from '../../src/policy.ts';
import { check } from '../installation.ts';
import { engine, prefix } from './repository.ts';

export type ReadReleaseEvidence = (path: string) => Promise<{ data: unknown; link: string | null }>;
type Version = readonly [bigint, bigint, bigint];
type Release = { readonly tag: string; readonly sha: string };
type Commit = { tree: string; parents: readonly string[] };
type VerifiedRelease = Release & Readonly<Commit>;
type Catalog = { readonly latest: VerifiedRelease; readonly releases: readonly VerifiedRelease[] };
type Decision =
  | { kind: 'hold'; reason: 'installation' | 'release-evidence' | 'unverified-pin' | 'downgrade' }
  | {
      kind: 'keep' | 'auto-candidate' | 'pr-only';
      installed: { pin: string; release: Release; evidence: 'exact' | 'documentation' };
      latest: Release;
    };

const repo = prefix(engine);
const pageSize = 100;
const pageLimit = 100;
const version = (tag: string): Version | undefined => {
  const match = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(tag);
  return match && match[0] === tag
    ? [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])]
    : undefined;
};
function compare(a: Version, b: Version) {
  for (const [i, part] of a.entries()) {
    if (part !== b[i]) return part < b[i] ? -1 : 1;
  }
  return 0;
}
export function compareReleaseTags(left: string, right: string) {
  const a = version(left);
  const b = version(right);
  evidence(a && b);
  return compare(a, b);
}
function evidence(ok: unknown): asserts ok {
  if (!ok) throw new Error('release-evidence');
}
function record(data: unknown) {
  evidence(data !== null && typeof data === 'object' && !Array.isArray(data));
  return data as Record<string, unknown>;
}

function pagination(link: string | null, page: number) {
  const relations = new Map<string, number>();
  if (link === null) return relations;
  evidence(typeof link === 'string');
  for (const part of link.split(',')) {
    const match = /^\s*<([^<>]+)>;\s*rel="(next|last|first|prev)"\s*$/.exec(part);
    evidence(match && !relations.has(match[2]));
    const url = new URL(match[1]);
    const [number, ...extra] = url.searchParams.getAll('page');
    const target = Number(number);
    const pageSizes = url.searchParams.getAll('per_page');
    evidence(
      url.origin === 'https://api.github.com' &&
        (url.pathname === '/' + repo + 'releases' ||
          /^\/repositories\/[0-9]+\/releases$/.test(url.pathname)) &&
        positive(target) &&
        String(target) === number &&
        extra.length === 0 &&
        pageSizes.length === 1 &&
        pageSizes[0] === String(pageSize),
    );
    relations.set(match[2], target);
  }
  evidence(!relations.has('first') || relations.get('first') === 1);
  evidence(!relations.has('prev') || (page > 1 && relations.get('prev') === page - 1));
  evidence(!relations.has('last') || relations.get('last')! >= page);
  evidence(!relations.has('next') || relations.get('next') === page + 1);
  return relations;
}

async function listReleases(read: ReadReleaseEvidence) {
  const ids = new Set<number>();
  const pages = [];
  let last: number | undefined;
  let advertised = false;
  for (let page = 1; page <= pageLimit; page++) {
    const { data, link } = await read(repo + `releases?per_page=${pageSize}&page=${page}`);
    const links = pagination(link, page);
    const next = links.has('next');
    const claimedLast = links.get('last');
    evidence(last === undefined || claimedLast === undefined || last === claimedLast);
    last ??= claimedLast;
    evidence(last === undefined || (next ? last > page : last <= page));
    evidence(Array.isArray(data) && data.length <= pageSize);
    evidence(data.length > 0 || (!advertised && !next && (last === undefined || last < page)));
    pages.push(
      data.map((item: unknown) => {
        const { id, tag_name: tag, draft, prerelease, target_commitish: target } = record(item);
        evidence(positive(id) && !ids.has(id));
        evidence(typeof tag === 'string' && typeof draft === 'boolean');
        evidence(
          typeof prerelease === 'boolean' && (target === undefined || typeof target === 'string'),
        );
        ids.add(id);
        return { id, tag, draft, prerelease, target };
      }),
    );
    if (!next && (data.length < pageSize || last === page)) return pages;
    advertised = next;
  }
  throw new Error('release-evidence');
}

async function readObject(read: ReadReleaseEvidence, path: string) {
  return record((await read(repo + path)).data);
}
function pointer(data: unknown) {
  const { type, sha } = record(data);
  evidence((type === 'commit' || type === 'tag') && isSha(sha));
  return { type, sha };
}
async function tagRef(read: ReadReleaseEvidence, tag: string) {
  const ref = 'tags/' + tag;
  const data = await readObject(read, 'git/ref/' + ref);
  evidence(data.ref === 'refs/' + ref);
  return pointer(data.object);
}
async function peelTag(read: ReadReleaseEvidence, ref: ReturnType<typeof pointer>) {
  const seen = new Set<string>();
  while (ref.type === 'tag') {
    evidence(!seen.has(ref.sha) && seen.size < 16);
    seen.add(ref.sha);
    const tag = await readObject(read, 'git/tags/' + ref.sha);
    evidence(tag.sha === ref.sha);
    ref = pointer(tag.object);
  }
  return ref.sha;
}
async function readCommit(read: ReadReleaseEvidence, sha: string): Promise<Commit> {
  const data = await readObject(read, 'git/commits/' + sha);
  const tree = record(data.tree).sha;
  evidence(data.sha === sha && isSha(tree) && Array.isArray(data.parents));
  const parents = data.parents.map((item: unknown) => {
    const parent = record(item).sha;
    evidence(isSha(parent));
    return parent;
  });
  evidence(new Set(parents).size === parents.length);
  return { tree, parents };
}

export async function lookupReleases(
  read: ReadReleaseEvidence,
  previous?: ReadonlyMap<string, string>,
): Promise<Catalog | undefined> {
  try {
    const pages = await listReleases(read);
    const candidates = pages.flat().flatMap(({ tag, draft, prerelease, target }) => {
      const number = version(tag);
      return !draft && !prerelease && number ? [{ tag, number, target }] : [];
    });
    if (!candidates.length) return;
    candidates.sort((a, b) => compare(b.number, a.number));
    const refs = new Map<string, ReturnType<typeof pointer>>();
    const pins = new Map<string, string>();
    const commits = new Set<string>();
    const releases: VerifiedRelease[] = [];
    for (const { tag, target } of candidates) {
      evidence(!refs.has(tag));
      const ref = await tagRef(read, tag);
      refs.set(tag, ref);
      const sha = await peelTag(read, ref);
      const hint = target?.toLowerCase();
      evidence(!commits.has(sha) && (!isSha(hint) || hint === sha));
      commits.add(sha);
      pins.set(tag, sha);
      releases.push({ tag, sha, ...(await readCommit(read, sha)) });
    }
    for (const [tag, sha] of previous ?? []) evidence(pins.get(tag) === sha);
    evidence(JSON.stringify(pages) === JSON.stringify(await listReleases(read)));
    for (const [tag, before] of refs) {
      const after = await tagRef(read, tag);
      evidence(before.type === after.type && before.sha === after.sha);
    }
    return { latest: releases[0], releases };
  } catch {
    return undefined;
  }
}

const modes = new Map([
  ['040000', 'tree'],
  ['100644', 'blob'],
  ['100755', 'blob'],
  ['120000', 'blob'],
  ['160000', 'commit'],
]);
const document =
  /^(?:(?:README|AGENTS|CHANGELOG|CONTRIBUTING)\.md|docs\/(?:[^/.][^/]*\/)*[^/.][^/]*\.md)$/;
const documentDirectory = /^docs(?:\/[^/.][^/]*)*$/;
async function readTree(read: ReadReleaseEvidence, sha: string) {
  const data = await readObject(read, 'git/trees/' + sha + '?recursive=1');
  evidence(data.sha === sha && data.truncated === false && Array.isArray(data.tree));
  const entries = new Map<string, { mode: string; sha: string }>();
  for (const item of data.tree) {
    const { path, type, mode, sha } = record(item);
    evidence(typeof path === 'string' && safePath(path) && !entries.has(path));
    evidence(typeof mode === 'string' && typeof type === 'string' && modes.get(mode) === type);
    evidence(isSha(sha));
    entries.set(path, { mode, sha });
  }
  for (const path of entries.keys()) {
    const slash = path.lastIndexOf('/');
    if (slash !== -1) evidence(entries.get(path.slice(0, slash))?.mode === '040000');
  }
  return entries;
}
async function onlyDocumentation(read: ReadReleaseEvidence, pin: string, release: VerifiedRelease) {
  const commit = await readCommit(read, pin);
  const before = await readTree(read, commit.tree);
  const after = await readTree(read, release.tree);
  const changedDirectories = new Set<string>();
  const documentAncestors = new Set<string>();
  let changedDocument = false;
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(path);
    const b = after.get(path);
    if (a?.sha === b?.sha && a?.mode === b?.mode) continue;
    const mode = a?.mode ?? b?.mode;
    if (a && b && a.mode !== b.mode) return false;
    if (mode === '040000' && documentDirectory.test(path)) {
      changedDirectories.add(path);
      continue;
    }
    if (mode !== '100644' || !document.test(path)) return false;
    changedDocument = true;
    const segments = path.split('/');
    while (segments.length > 1) {
      segments.pop();
      documentAncestors.add(segments.join('/'));
    }
  }
  return (
    changedDocument &&
    [...changedDirectories].every((path) => documentAncestors.has(path)) &&
    [...documentAncestors].every((path) => changedDirectories.has(path))
  );
}

export async function decideReleaseUpdate(
  read: ReadReleaseEvidence,
  productRoot: string,
  catalog: Catalog | undefined,
): Promise<Decision> {
  if (!catalog) return { kind: 'hold', reason: 'release-evidence' };
  let pin: string;
  try {
    pin = check(productRoot, true).pin;
  } catch {
    return { kind: 'hold', reason: 'installation' };
  }
  let installed = catalog.releases.find((release) => release.sha === pin);
  const provenance = installed ? 'exact' : 'documentation';
  if (!installed) {
    const parents = catalog.releases.filter((r) => r.parents.length === 1 && r.parents[0] === pin);
    if (parents.length !== 1) return { kind: 'hold', reason: 'unverified-pin' };
    try {
      if (!(await onlyDocumentation(read, pin, parents[0])))
        return { kind: 'hold', reason: 'unverified-pin' };
      installed = parents[0];
    } catch {
      return { kind: 'hold', reason: 'release-evidence' };
    }
  }
  const current = version(installed.tag)!;
  const next = version(catalog.latest.tag)!;
  const order = compare(next, current);
  if (order < 0) return { kind: 'hold', reason: 'downgrade' };
  return {
    kind: order === 0 ? 'keep' : next[0] === current[0] ? 'auto-candidate' : 'pr-only',
    installed: { pin, release: { tag: installed.tag, sha: installed.sha }, evidence: provenance },
    latest: { tag: catalog.latest.tag, sha: catalog.latest.sha },
  };
}
