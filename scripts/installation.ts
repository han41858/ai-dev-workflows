import { existsSync, readFileSync, lstatSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parse, parseDocument } from 'yaml';
import { hash, isSha, parsePolicy, positive, publisherEvents, requireThat } from '../src/policy.ts';

// SHA-256 of each supported caller after normalizing the engine pin.
const priorDevelopmentCallers = new Map([
  ['3e6e38995ac91f6174bb5445c7d2b56cebdbbc9dc97b9712007c75499791a929', 'standard'],
  ['3eee6d165b7079e000b361a2f55eb6e59c22448aa2bcfff22829e3fc608439bf', 'private-ghcr'],
  ['2c3159bee4c0de2bdb1123430a5d4975a031fb007477a3d01565cc00795af905', 'standard'],
  ['814608f199a1e73de04f258f70da37b2c0192772ae189b712733c484518c38f9', 'private-ghcr'],
  ['e7eb94cde5867d688b9267f56c43e3a0895f796258d2ca8baf25244169dec097', 'standard'],
  ['15bc612e445033e0eed63da0650274fbbbf17144104d00bdc456aacf1fc8d284', 'private-ghcr'],
  ['da623ee0cb6fee5d509c035ff6a5ef1ecfc3925ed3baef9cf92029efce893f72', 'standard'],
  ['ab77908a8a27ed4982c7798f23dc100e317ba7a7651551c5e15b8603328cc3a2', 'private-ghcr'],
]);
// Published callers before CI and with the two historical schedules.
const priorReconcileCallers = new Set([
  'cb879d826df67f1444742595b34b1591cf9ba3e85191390ec1582c2eaec487da',
  '61d09b04a541c0a6e554b330b0f9ab75e194f58bee5ff8065d42e7397be1ba37',
  '95ebcce5dd09655c5ea0a8d1769852d8eb5aadb4c700adfddec2e11c51dc4037',
]);
const callers = ['ai-development.yml', 'ai-reconcile.yml', 'ai-compatibility.yml'];
const engine = /han41858\/ai-dev-workflows@([0-9a-f]{40,64})\b/g;
const template = (name: string) =>
  readFileSync(join(import.meta.dirname, '../templates', name), 'utf8');
type Mode = 'v2' | 'mixed';
function installedMode(root: string): Mode {
  const paths = callers.slice(0, 2).map((name) => pathFor(root, 'workflows', name));
  const mixed = paths.map(
    (path) =>
      existsSync(path) &&
      /^          stage: (select|mixed-reconcile)$/m.test(readFileSync(path, 'utf8')),
  );
  requireThat(mixed[0] === mixed[1], 'caller', '개발과 대조 호출부의 설치 방식이 다릅니다.');
  return mixed[0] ? 'mixed' : 'v2';
}
function callerTemplates(name: string, image: string, names: string[], base: string, mode: Mode) {
  // workflow_run matches the CI workflow by its display name, so the caller must carry it.
  // A replacer function keeps `$&` and similar patterns in the name literal.
  const source = template(
    mode === 'mixed' && callers.slice(0, 2).includes(name) ? 'v3/' + name : name,
  ).replace(/BASE_BRANCH|CI_WORKFLOW_NAME/g, (field) =>
    field === 'BASE_BRANCH'
      ? base
      : names.map((name) => "'" + name.replaceAll("'", "''") + "'").join(', '),
  );
  if (name !== 'ai-development.yml' || !image.startsWith('ghcr.io/')) return [source];
  const authenticated = source
    .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
    .replace(
      /^(          stage: (?:develop|complete|select|v3-followup))$/gm,
      "$1\n          private-ghcr: 'true'",
    );
  return [source, authenticated];
}
const pathFor = (root: string, ...parts: string[]) => {
  let path = root;
  const pieces = ['.github', ...parts];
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
const readWorkflow = (root: string, file: string) =>
  readFileSync(pathFor(root, 'workflows', file), 'utf8');
function workflowEvents(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on ?? {});
}
function configuration(root: string) {
  const c = parsePolicy(readFileSync(pathFor(root, 'ai-development.json'), 'utf8'));
  const ci = parse(readWorkflow(root, c.ci.workflow));
  const preview = c.preview;
  const publisher = preview && 'vercel' in preview ? preview.vercel.publisher : undefined;
  let publisherName: string | undefined;
  if (publisher) {
    const path = pathFor(root, 'workflows', publisher.workflow);
    requireThat(
      lstatSync(path, { throwIfNoEntry: false })?.isFile(),
      'publisher_workflow',
      '프리뷰 게시 워크플로 파일을 확인하세요. ' + publisher.workflow,
    );
    const workflow = parse(readFileSync(path, 'utf8'));
    const events = workflowEvents(workflow?.on);
    publisherName = workflow?.name ?? '.github/workflows/' + publisher.workflow;
    requireThat(
      typeof publisherName === 'string' &&
        /^[^\p{Cc}]{1,100}$/u.test(publisherName) &&
        publisherName === publisherName.trim(),
      'publisher_workflow',
      '게시 워크플로 표시 이름을 확인하세요.',
    );
    requireThat(
      publisherEvents.some((event) => events.includes(event)),
      'publisher_event',
      publisher.workflow + '에 프리뷰 게시 이벤트가 필요합니다. ' + publisherEvents.join(', '),
    );
  }
  requireThat(
    workflowEvents(ci?.on).includes('pull_request'),
    'ci_event',
    '필수 CI는 pull_request에서 실행해야 합니다.',
  );
  const ciName = ci?.name;
  requireThat(
    typeof ciName === 'string' && /^[^\p{Cc}]{1,100}$/u.test(ciName) && ciName === ciName.trim(),
    'ci_workflow_name',
    '필수 CI 워크플로의 name을 한 줄로 지정하세요.',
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
  const mixedCaller = parse(template('v3/ai-development.yml'));
  requireThat(
    ['develop', 'complete'].every(
      (id) => caller.jobs[id]['timeout-minutes'] >= c.limits.minutes + 5,
    ) &&
      ['develop', 'complete', 'followup', 'legacy'].every(
        (id) => mixedCaller.jobs[id]['timeout-minutes'] >= c.limits.minutes + 5,
      ),
    'timeout',
    'Job 시간 안에 정리 시간을 5분 이상 남기세요.',
  );
  const names = publisherName ? [ciName, publisherName] : [ciName];
  requireThat(
    new Set([...names, 'AI 자동 개발', 'AI 후속 작업 대조']).size === names.length + 2,
    'ci_workflow_name',
    'CI, 게시, 개발과 대조 표시 이름을 구분하세요.',
  );
  return { config: c, names };
}
// Only migrate known callers or published event blocks. The complete caller must still match a template.
function migrateCaller(
  name: string,
  text: string,
  [standard, authenticated]: string[],
  mode: Mode = 'v2',
) {
  if (name === 'ai-development.yml') {
    if (mode === 'mixed') {
      const stripHandoff = (source: string) =>
        source.replace(/      - name: 자동 대조 인계 수신[\s\S]*?\n  complete:/, '  complete:');
      if (text === stripHandoff(standard)) return standard;
      if (authenticated && text === stripHandoff(authenticated)) return authenticated;
      return text;
    }
    const previous = priorDevelopmentCallers.get(hash(text));
    if (previous === 'standard') return standard;
    if (previous === 'private-ghcr' && authenticated) return authenticated;
  }
  if (name === 'ai-reconcile.yml') {
    // Accept the exact previous push caller, preserving the configured base and publishers.
    const beforeHandover = standard
      .replace('closed, reopened, edited, unlabeled]', 'closed, reopened, edited]')
      .replace(
        "      (github.event_name != 'issues' || github.event.action != 'unlabeled' || github.event.label.name == 'ai:stop') &&\n",
        '',
      );
    if (text === beforeHandover) return standard;
    // Only migrate the published target caller with the configured CI/publisher list.
    const workflows = standard.split('\n').find((line) => line.startsWith('    workflows: '))!;
    if (
      hash(text.replace(workflows, "    workflows: [CI_WORKFLOW_NAME, 'AI 자동 개발']")) ===
        'd5c4c8818eb7eea76f7f9e6240bbc1f61c10df1d1953eca519dd96e1d34c86fb' &&
      text.includes(workflows)
    )
      return standard;
    const prior = text.replace(
      /^ {4}workflows: \['(?:[^'\n]|'')*'\]$/m,
      '    workflows: [CI_WORKFLOW_NAME]',
    );
    if (
      priorReconcileCallers.has(hash(prior)) &&
      (prior !== text || !text.includes('CI_WORKFLOW_NAME'))
    )
      return standard;
  }
  if (name === 'ai-compatibility.yml')
    return text.replace(
      "on:\n  pull_request:\n  schedule:\n    - cron: '23 3 * * 1'\n  workflow_dispatch:",
      'on:\n  pull_request:\n  workflow_dispatch:',
    );
  return text;
}
// Pin only engine references. A CI name may itself contain the placeholder text.
function withPin(source: string, pin: string) {
  return source.replaceAll(
    'han41858/ai-dev-workflows@ENGINE_SHA',
    () => 'han41858/ai-dev-workflows@' + pin,
  );
}
export function check(root: string) {
  // Report the legacy trigger even if an earlier caller also needs migration.
  const name = 'ai-reconcile.yml';
  if (existsSync(pathFor(root, 'workflows', name))) {
    const doc = parseDocument(readWorkflow(root, name), { logLevel: 'silent' });
    if (doc.hasIn(['on', 'schedule']))
      console.warn(
        '::warning file=.github/workflows/ai-reconcile.yml::정기 대조 schedule이 남아 있습니다. 검토한 공통 엔진에서 node scripts/adopt.ts <제품 경로>로 갱신하고 사용자 변경은 수동 통합한 뒤 --check로 다시 확인하세요.',
      );
  }
  return inspect(root);
}
export function checkForUpdate(root: string) {
  const migrations = new Map<string, string>();
  return { ...inspect(root, migrations), migrations };
}
function inspect(root: string, migrations?: Map<string, string>) {
  const { config: c, names } = configuration(root);
  const mode = installedMode(root);
  const refs = new Set<string>();
  for (const name of callers) {
    const content = readWorkflow(root, name);
    const templates = callerTemplates(name, c.image, names, c.base, mode);
    const normalized = content.replace(engine, (_m, ref) => {
      requireThat(isSha(ref), 'pin', '전체 커밋 SHA를 지정하세요.');
      refs.add(ref);
      return 'han41858/ai-dev-workflows@ENGINE_SHA';
    });
    const target =
      migrations &&
      (mode === 'v2' ||
        (mode === 'mixed' && name === 'ai-development.yml') ||
        name === 'ai-compatibility.yml')
        ? migrateCaller(name, normalized, templates, mode)
        : normalized;
    requireThat(
      templates.includes(target) &&
        content !== normalized &&
        !content.includes('han41858/ai-dev-workflows@ENGINE_SHA'),
      'caller',
      name + '의 이벤트·입력·권한·실행 조건을 현재 templates와 대조하세요.',
    );
    if (target !== normalized)
      migrations?.set('.github/workflows/' + name, withPin(target, [...refs][0]));
  }
  requireThat(refs.size === 1, 'version', '모든 호출부를 같은 SHA로 갱신하세요.');
  return { mode, config: c, pin: [...refs][0] };
}
export function install(root: string, pin: string, updates = false, requested?: Mode) {
  requireThat(isSha(pin), 'pin', '전체 SHA가 필요합니다.');
  const { config: c, names } = configuration(root);
  const mode = installedMode(root);
  const nextMode = requested ?? mode;
  const changes = new Map<string, string>();
  for (const name of [...callers, ...(updates ? ['dependabot.yml'] : [])]) {
    const path = name === 'dependabot.yml' ? pathFor(root, name) : pathFor(root, 'workflows', name);
    const original = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const templates = callerTemplates(name, c.image, names, c.base, mode);
    const unpinned = original?.replace(engine, 'han41858/ai-dev-workflows@ENGINE_SHA');
    const normalized =
      unpinned && (mode === 'v2' || (mode === 'mixed' && name === 'ai-development.yml'))
        ? migrateCaller(name, unpinned, templates, mode)
        : unpinned;
    const source = templates.find((text) => text === normalized) ?? templates[0];
    const variant = templates.indexOf(source);
    const next = withPin(callerTemplates(name, c.image, names, c.base, nextMode)[variant], pin);
    if (original === next) continue;
    // Only the generated single CI name may differ after the required CI workflow is renamed.
    // A list the project extended is its own change and is kept as a conflict.
    const generatedCiName = /^ {4}workflows: \['(?:[^'\n]|'')*'(?=, )/m;
    const sameExceptCiName = (text: string) =>
      generatedCiName.test(text) &&
      text.replace(generatedCiName, '') === source.replace(generatedCiName, '');
    requireThat(
      original === undefined ||
        normalized === source ||
        (name === 'ai-reconcile.yml' && !!normalized && sameExceptCiName(normalized)),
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
