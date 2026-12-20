import { Blocked } from './diagnostics.ts';
import { check } from '../installation.ts';
import { isSha } from '../../src/policy.ts';
import { strict as assert } from 'node:assert';
import { format } from 'prettier';

export type Files = Map<string, string>;
export type Version = { sha: string; changed: (old: string) => Promise<boolean> };
export type Sources = {
  engine: Version;
  native: Version & { read: (sha: string) => Promise<string> };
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
  if (/^\| *-{4,}/m.test(body))
    next = (await format(next, { parser: 'markdown', proseWrap: 'preserve' })).trim();
  return file.replace(
    begin,
    () => `<!-- ai-native:begin ${source.sha} -->\n\n${next}\n\n<!-- ai-native:end -->`,
  );
}
const caller =
  /^(\s*(?:- )?uses: han41858\/ai-dev-workflows@|\s*ENGINE_SHA: )([a-f0-9]+)(?=[ \t]*(?:#.*)?$)/gm;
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
  loadDocuments?: () => Promise<void>,
) {
  const changes: Files = new Map();
  const { engine, native } = sources;
  assert(isSha(engine.sha) && isSha(native.sha));
  const workflows = [...files].filter(([path]) => path.startsWith('.github/workflows/'));
  const usesEngine = workflows.some(([, body]) => body.includes('han41858/ai-dev-workflows@'));
  const policy = usesEngine ? check(root) : undefined;
  if (policy && policy.pin !== engine.sha && (await engine.changed(policy.pin))) {
    for (const [path, body] of workflows) {
      const next = body.replace(caller, (_, prefix, ref) => {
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
  const doc = files.get('AGENTS.md') ?? '';
  const next = await guidelines(doc, native);
  if (next !== doc) {
    const old = doc.match(begin)![1];
    changes.set('AGENTS.md', updateReferences(next, old, native.sha));
    await loadDocuments?.();
    for (const [path, text] of files) {
      if (!documentPath.test(path)) continue;
      const updated = updateReferences(text, old, native.sha);
      if (updated !== text) changes.set(path, updated);
    }
  }
  return {
    changes,
    ci: policy?.config.ci,
    config: policy?.config,
    adopted: usesEngine || begin.test(doc),
  };
}
