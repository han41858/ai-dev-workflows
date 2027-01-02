import { Blocked } from './diagnostics.ts';
import { check, migrateCaller } from '../installation.ts';
import { isSha } from '../../src/policy.ts';
import { strict as assert } from 'node:assert';

import { format } from 'prettier';
import { decideReleaseUpdate, type lookupReleases, type ReadReleaseEvidence } from './releases.ts';

export type Files = Map<string, string>;
export type Version = { sha: string; changed: (old: string) => Promise<boolean> };
export type Selection = 'both' | 'engine' | 'guidance';
export type Sources = {
  selection?: Selection;
  execution?: string;
  release?: {
    catalog: NonNullable<Awaited<ReturnType<typeof lookupReleases>>>;
    read: ReadReleaseEvidence;
  };
  engine: Version;
  native: Version & { read: (sha: string) => Promise<string> };
};
export type EngineOnlySources = Omit<Sources, 'selection' | 'native'> & {
  selection: 'engine';
  native?: never;
};
const origin = 'https://github.com/han41858/ai-native/blob/';
const begin = /^<!-- ai-native:begin ([a-f0-9]+) -->\n([\s\S]*?)\n<!-- ai-native:end -->$/m;
const canonical = (s: string) =>
  s
    .trim()
    .split('\n')
    .filter((line) => line !== '>')
    .map((line) =>
      line.startsWith('|')
        ? line
            .split('|')
            .map((cell) => cell.trim().replace(/^-+$/, '---'))
            .join('|')
        : line,
    )
    .join('\n');
async function guidelines(file: string, source: Sources['native']) {
  if (!/<!--\s*ai-native:/.test(file)) return file;
  const match = file.match(begin);
  assert(match && isSha(match[1]) && file.split(/<!--\s*ai-native:/).length === 3);
  const [, old, body] = match;
  if (old === source.sha || !(await source.changed(old))) return file;
  const local = !body.includes(origin);
  const render = (s: string) => {
    const start = body.trimStart().startsWith('# ')
      ? 0
      : body.trimStart().startsWith('## ')
        ? s.indexOf('\n## ')
        : s.indexOf('\n');
    assert(start >= 0 && s.startsWith('# AGENTS.md\n') && !s.includes('<!-- ai-native:'));
    return s.slice(start).trim();
  };
  assert.equal(
    canonical(body.replaceAll(origin + old + '/', '')),
    canonical(render(await source.read(old))),
    'guidance-modified',
  );
  let next = render(await source.read(source.sha));
  if (!local) next = next.replaceAll('](docs/', '](' + origin + source.sha + '/docs/');
  const table = /^\| *:?-{3,}:? *\|/m;
  if (/^\| *-{4,}/m.test(body) || (!table.test(body) && table.test(next))) {
    const formatted = (
      await format(next, {
        parser: 'markdown',
        proseWrap: 'preserve',
        embeddedLanguageFormatting: 'off',
      })
    ).trim();
    assert.equal(canonical(formatted), canonical(next), 'guidance-modified');
    next = formatted;
  }
  return file.replace(
    begin,
    () => `<!-- ai-native:begin ${source.sha} -->\n\n${next}\n\n<!-- ai-native:end -->`,
  );
}
const caller =
  /^(\s*(?:- )?uses: han41858\/ai-dev-workflows@|\s*ENGINE_SHA: )([a-f0-9]+)(?=[ \t]*(?:#.*)?$)/gm;
const engineGuide = 'docs/ai-development.md';
const engineOrigin = 'https://github.com/han41858/ai-dev-workflows/blob/';
export const documentPath = /^(?:README\.md|docs\/[^/]+\.md)$/;
function updateReferences(text: string, old: string, sha: string) {
  const updated = text.replaceAll(origin + old + '/', origin + sha + '/');
  return updated.replace(
    /^(\|[ \t]+검토한 ai-native 커밋[ \t]+\|[ \t]+`)([0-9a-f]+)(`[ \t]*\|[ \t]*\r?)$/gm,
    (_, prefix, pin, suffix) => {
      if (pin !== old && pin !== sha) throw new Blocked('document-pin-conflict');
      return prefix + sha + suffix;
    },
  );
}
export async function plan(
  root: string,
  files: Files,
  sources: Sources,
  loadDocuments?: (include: (path: string) => boolean) => Promise<void>,
) {
  const changes: Files = new Map();
  const { engine, native } = sources;
  assert(isSha(engine.sha) && isSha(native.sha));
  const workflows = [...files].filter(([path]) => path.startsWith('.github/workflows/'));
  const usesEngine = workflows.some(([, body]) => body.includes('han41858/ai-dev-workflows@'));
  const policy = usesEngine ? check(root, true) : undefined;
  const release =
    sources.selection !== 'guidance' && policy && sources.release
      ? await decideReleaseUpdate(sources.release.read, root, sources.release.catalog)
      : undefined;
  if (release?.kind === 'hold') throw new Blocked(release.reason);
  const upgrade =
    sources.selection !== 'guidance' &&
    policy &&
    policy.pin !== engine.sha &&
    (release ? release.kind !== 'keep' : await engine.changed(policy.pin));
  if (policy && upgrade) {
    for (const [path, body] of workflows) {
      const current = migrateCaller(path.slice('.github/workflows/'.length), body);
      const next = current.replace(caller, (_, prefix, ref) => {
        if (prefix.includes('ENGINE_SHA')) assert(body.includes('han41858/ai-dev-workflows'));
        assert.equal(ref, policy.pin);
        return prefix + engine.sha;
      });
      assert(!next.includes(policy.pin), 'engine-pin');
      for (const line of next.split('\n'))
        if (/^\s*(?:- )?uses:.*han41858\/ai-dev-workflows@/.test(line))
          assert(
            line
              .split(/\s+#/)[0]
              .trimEnd()
              .endsWith('@' + engine.sha),
            'engine-pin',
          );
      if (next !== body) changes.set(path, next);
    }
    assert(changes.size >= 3);
  }
  const enginePin = upgrade ? policy?.pin : undefined;
  const doc = files.get('AGENTS.md') ?? '';
  const next = sources.selection === 'engine' ? doc : await guidelines(doc, native);
  const nativePin = next !== doc ? doc.match(begin)![1] : undefined;
  if (nativePin) changes.set('AGENTS.md', updateReferences(next, nativePin, native.sha));
  if (enginePin || nativePin) {
    const include = (path: string) => (nativePin ? documentPath.test(path) : path === engineGuide);
    await loadDocuments?.(include);
    for (const [path, text] of files) {
      if (!include(path)) continue;
      let updated = nativePin ? updateReferences(text, nativePin, native.sha) : text;
      if (enginePin && path === engineGuide)
        updated = updated.replaceAll(
          engineOrigin + enginePin + '/',
          engineOrigin + engine.sha + '/',
        );
      if (updated !== text) changes.set(path, updated);
    }
  }
  return {
    rollout: policy && {
      pin: policy.pin,
      target: upgrade ? engine.sha : policy.pin,
      schedule: false,
      events: true,
    },
    changes,
    releaseKind: release?.kind,
    guidanceOnly:
      !usesEngine &&
      !files.has('.github/ai-development.json') &&
      !workflows.some(([path]) =>
        /^\.github\/workflows\/ai-(development|reconcile|compatibility)\.ya?ml$/.test(path),
      ) &&
      changes.has('AGENTS.md'),
    ci: policy?.config.ci,
    config: policy?.config,
    adopted: usesEngine || begin.test(doc),
  };
}
