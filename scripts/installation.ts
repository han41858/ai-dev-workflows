import { existsSync, readFileSync, lstatSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { parse } from 'yaml';
import { isSha, parsePolicy, positive, publisherEvents, requireThat } from '../src/policy.ts';

const callers = ['ai-development.yml', 'ai-reconcile.yml', 'ai-compatibility.yml'];
const engine = /han41858\/ai-dev-workflows@([0-9a-f]{40,64})\b/g;
const template = (name: string) =>
  readFileSync(join(import.meta.dirname, '../templates', name), 'utf8');
function callerTemplates(name: string, image: string, names: string[], base: string) {
  // workflow_run matches the CI workflow by its display name, so the caller must carry it.
  // A replacer function keeps `$&` and similar patterns in the name literal.
  const source = template(name).replace(/BASE_BRANCH|CI_WORKFLOW_NAME/g, (field) =>
    field === 'BASE_BRANCH'
      ? base
      : names.map((name) => "'" + name.replaceAll("'", "''") + "'").join(', '),
  );
  if (name !== 'ai-development.yml' || !image.startsWith('ghcr.io/')) return [source];
  const authenticated = source
    .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
    .replace(
      /^(          stage: (?:v3-issue|v3-followup))$/gm,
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
  requireThat(
    ['develop', 'complete', 'followup'].every(
      (id) => caller.jobs[id]['timeout-minutes'] >= c.limits.minutes + 5,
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
// Pin only engine references. A CI name may itself contain the placeholder text.
function withPin(source: string, pin: string) {
  return source.replaceAll(
    'han41858/ai-dev-workflows@ENGINE_SHA',
    () => 'han41858/ai-dev-workflows@' + pin,
  );
}
// Accept only the previous stock concurrency stanza during an upgrade.
// The full result must still match a generated template.
function migrateReconcile(body: string) {
  return body.replace(
    `concurrency:
  group: ai-reconcile
  queue: max
jobs:
  reconcile:
`,
    `jobs:
  reconcile:
    concurrency:
      group: ai-reconcile
      cancel-in-progress: false
`,
  );
}
// Normalize only the two former stock trigger expressions during a caller upgrade.
function migrateDevelopment(body: string) {
  return body
    .replace(
      "(github.event.label.name == 'ai:develop' || github.event.label.name == 'ai:develop:claude')",
      "github.event.label.name == 'ai:develop'",
    )
    .replace(
      "(contains(github.event.issue.labels.*.name, 'ai:develop') || contains(github.event.issue.labels.*.name, 'ai:develop:claude'))",
      "contains(github.event.issue.labels.*.name, 'ai:develop')",
    );
}

// Both stock runner lines are valid while installations still pin the previous engine.
function migrateRunner(name: string, body: string) {
  if (name === 'ai-reconcile.yml' || name === 'ai-compatibility.yml')
    return body.replace(/^    runs-on: ubuntu-24\.04$/m, '    runs-on: ubuntu-slim');
  return body;
}

// Full template comparison still rejects all other local edits.
export function migrateCaller(name: string, body: string) {
  if (name === 'ai-development.yml') return migrateDevelopment(body);
  return migrateRunner(name, name === 'ai-reconcile.yml' ? migrateReconcile(body) : body);
}

export function check(root: string, upgrading = false) {
  const { config: c, names } = configuration(root);
  const refs = new Set<string>();
  for (const name of callers) {
    const content = readWorkflow(root, name);
    const templates = callerTemplates(name, c.image, names, c.base);
    const current = upgrading ? migrateCaller(name, content) : migrateRunner(name, content);
    const normalized = current.replace(engine, (_m, ref) => {
      requireThat(isSha(ref), 'pin', '전체 커밋 SHA를 지정하세요.');
      refs.add(ref);
      return 'han41858/ai-dev-workflows@ENGINE_SHA';
    });
    requireThat(
      templates.includes(normalized) &&
        current !== normalized &&
        !content.includes('han41858/ai-dev-workflows@ENGINE_SHA'),
      'caller',
      name + '의 이벤트·입력·권한·실행 조건을 현재 templates와 대조하세요.',
    );
  }
  requireThat(refs.size === 1, 'version', '모든 호출부를 같은 SHA로 갱신하세요.');
  return { mode: 'v3', config: c, pin: [...refs][0] };
}
export function install(root: string, pin: string, updates = false) {
  requireThat(isSha(pin), 'pin', '전체 SHA가 필요합니다.');
  const { config: c, names } = configuration(root);

  const changes = new Map<string, string>();
  for (const name of [...callers, ...(updates ? ['dependabot.yml'] : [])]) {
    const path = name === 'dependabot.yml' ? pathFor(root, name) : pathFor(root, 'workflows', name);
    const original = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    const templates = callerTemplates(name, c.image, names, c.base);
    const current = original === undefined ? undefined : migrateCaller(name, original);
    const normalized = current?.replace(engine, 'han41858/ai-dev-workflows@ENGINE_SHA');
    const source = templates.find((text) => text === normalized) ?? templates[0];
    const next = withPin(source, pin);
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
