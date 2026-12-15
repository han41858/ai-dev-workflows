import { existsSync, readFileSync, lstatSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parse } from 'yaml';
import { isSha, parsePolicy, positive, requireThat } from '../src/policy.ts';

const callers = ['ai-development.yml', 'ai-reconcile.yml', 'ai-compatibility.yml'];
const engine = /han41858\/ai-dev-workflows@([0-9a-f]{40,64})\b/g;
const template = (name: string) =>
  readFileSync(join(import.meta.dirname, '../templates', name), 'utf8');
function callerTemplates(name: string, image: string) {
  const source = template(name);
  if (name !== 'ai-development.yml' || !image.startsWith('ghcr.io/')) return [source];
  const authenticated = source
    .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
    .replace(/^(          stage: (?:develop|complete))$/gm, "$1\n          private-ghcr: 'true'");
  return [source, authenticated];
}
const pathFor = (root: string, name: string) => {
  let path = root;
  const pieces =
    name === 'dependabot.yml' || name === 'ai-development.json'
      ? ['.github', name]
      : ['.github', 'workflows', name];
  for (const item of pieces) {
    path = join(path, item);
    requireThat(
      !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(),
      'link',
      '설정 경로의 심볼릭 링크를 확인하세요.',
    );
  }
  return path;
};
const read = (root: string, file: string) => readFileSync(pathFor(root, file), 'utf8');
function configuration(root: string) {
  const c = parsePolicy(read(root, 'ai-development.json'));
  const ci = parse(read(root, c.ci.workflow));
  const events = Array.isArray(ci?.on)
    ? ci.on
    : typeof ci?.on === 'string'
      ? [ci.on]
      : Object.keys(ci?.on ?? {});
  requireThat(
    events.includes('pull_request'),
    'ci_event',
    '필수 CI는 pull_request에서 실행해야 합니다.',
  );
  const jobs = Object.entries<any>(ci.jobs ?? {});
  for (const name of c.ci.jobs) {
    const selected = jobs.filter(([id, j]) => (j?.name ?? id) === name);
    requireThat(
      selected.length === 1 && positive(selected[0][1]['timeout-minutes']),
      'ci_name',
      '필수 CI의 Job 표시 이름과 제한 시간을 확인하세요.',
    );
  }
  const caller = parse(template('ai-development.yml'));
  requireThat(
    ['develop', 'complete'].every(
      (id) => caller.jobs[id]['timeout-minutes'] >= c.limits.minutes + 5,
    ),
    'timeout',
    'Job 시간 안에 정리 시간을 5분 이상 남기세요.',
  );
  return c;
}
export function check(root: string) {
  const c = configuration(root);
  const refs = new Set<string>();
  for (const name of callers) {
    const content = read(root, name);
    const normalized = content.replace(engine, (_m, ref) => {
      requireThat(isSha(ref), 'pin', '전체 커밋 SHA를 지정하세요.');
      refs.add(ref);
      return 'han41858/ai-dev-workflows@ENGINE_SHA';
    });
    requireThat(
      callerTemplates(name, c.image).includes(normalized) && content !== normalized,
      'caller',
      name + '의 이벤트·입력·권한·실행 조건을 현재 templates와 대조하세요.',
    );
  }
  requireThat(refs.size === 1, 'version', '모든 호출부를 같은 SHA로 갱신하세요.');
  return { config: c, pin: [...refs][0] };
}
export function install(root: string, pin: string, updates = false) {
  requireThat(isSha(pin), 'pin', '전체 SHA가 필요합니다.');
  const c = configuration(root);
  const changes = new Map<string, string>();
  for (const name of [...callers, ...(updates ? ['dependabot.yml'] : [])]) {
    const path = pathFor(root, name);
    const original = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const [standard, authenticated] = callerTemplates(name, c.image);
    const normalized = original?.replace(engine, 'han41858/ai-dev-workflows@ENGINE_SHA');
    const source = authenticated && normalized === authenticated ? authenticated : standard;
    const next = source.replaceAll('ENGINE_SHA', pin);
    if (original === next) continue;
    requireThat(
      original === undefined || normalized === source,
      'conflict',
      name + '에 별도 변경이 있습니다. templates와 비교해 수동으로 통합하세요.',
    );
    changes.set(path, next);
  }
  for (const [path, text] of changes) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  check(root);
  return changes.size;
}

export async function latest(request: typeof fetch = fetch) {
  const url = 'https://api.github.com/repos/han41858/ai-dev-workflows';
  const options = { signal: AbortSignal.timeout(10000) };
  const release = await request(url + '/releases/latest', options);
  if (release.status === 404) return;
  requireThat(release.ok, 'release', '릴리스를 조회할 수 없습니다.');
  const info = (await release.json()) as { tag_name: string };
  const commit = await request(url + '/commits/' + encodeURIComponent(info.tag_name), options);
  const data = (await commit.json()) as { sha: string };
  requireThat(commit.ok && isSha(data.sha), 'release', '릴리스 SHA를 확인하세요.');
  return data.sha;
}
