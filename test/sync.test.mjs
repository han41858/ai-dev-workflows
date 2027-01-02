import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { updateSelfPin } from '../scripts/sync/self-release.ts';
import { publishRelease } from '../scripts/release.ts';
import { GitHubFailure } from '../scripts/sync/diagnostics.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { check, install } from '../scripts/installation.ts';
import { plan } from '../scripts/sync/plan.ts';
import { decideReleaseUpdate, lookupReleases } from '../scripts/sync/releases.ts';
import { api, targets, snapshot, source } from '../scripts/sync/github.ts';
import { publish, merge } from '../scripts/sync/publish.ts';
import { followup, waitingTarget } from '../scripts/sync/followup.ts';
const old = 'a'.repeat(40),
  version = 'b'.repeat(64),
  base = 'c'.repeat(40),
  sha = 'd'.repeat(40),
  tree = 'e'.repeat(40);
const doc = '# AGENTS.md\n\n소개\n\n## 작업 원칙\n\n[링크](docs/a.md)';
const src = {
  engine: { sha: version, changed: async () => true },
  native: {
    sha,
    changed: async () => true,
    read: async (ref) => (ref === old ? doc : doc + '\n\n추가'),
  },
};
const block =
  '앞\n<!-- ai-native:begin ' + old + ' -->\n\n' + doc + '\n\n<!-- ai-native:end -->\n뒤';
test('관리 영역만 갱신하고 상대 링크와 원본 SHA 링크 방식을 보존한다', async () => {
  for (const local of [true, false]) {
    const link = 'https://github.com/han41858/ai-native/blob/';
    const text = local ? block : block.replace('(docs/', '(' + link + old + '/docs/');
    const { changes, ci } = await plan('', new Map([['AGENTS.md', text]]), src);
    const next = changes.get('AGENTS.md');
    assert.equal(
      next,
      text.replaceAll(old, sha).replace('\n\n<!-- ai-native:end', '\n\n추가\n\n<!-- ai-native:end'),
    );
    assert.equal(ci, undefined);
    assert.equal((await plan('', changes, src)).changes.size, 0);
  }
});
test('수동 변경, 관리 경계 중복과 손상은 보류한다', async () => {
  for (const body of [block.replace('소개', '수정'), block + block, block.replace('end', 'broken')])
    await assert.rejects(plan('', new Map([['AGENTS.md', body]]), src));
});
function installed(t) {
  const root = mkdtempSync(join(tmpdir(), 'sync-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.github/workflows');
  mkdirSync(dir, { recursive: true });
  for (const f of ['ai-development.json', 'ci.yml'])
    writeFileSync(
      join(f === 'ci.yml' ? dir : join(root, '.github'), f),
      readFileSync('examples/automatic/' + f),
    );
  install(root, old);
  const files = new Map(
    readdirSync(dir).map((f) => ['.github/workflows/' + f, readFileSync(join(dir, f), 'utf8')]),
  );
  return { root, files };
}
const releaseRepo = 'repos/han41858/ai-dev-workflows/';
const releasePage = 'releases?per_page=100&page=';
function releaseFixture(tags, pins) {
  const rows = tags.map((tag_name, i) => ({
    id: i + 1,
    tag_name,
    draft: false,
    prerelease: false,
  }));
  const bodies = new Map([[releasePage + '1', rows]]);
  const links = new Map();
  for (const [i, tag] of tags.entries()) {
    const sha = pins[i];
    bodies.set('git/ref/tags/' + tag, { ref: 'refs/tags/' + tag, object: { type: 'commit', sha } });
    bodies.set('git/commits/' + sha, { sha, tree: { sha: tree }, parents: [] });
  }
  return {
    rows,
    bodies,
    links,
    async read(path) {
      assert(path.startsWith(releaseRepo));
      const key = path.slice(releaseRepo.length);
      assert(bodies.has(key), key);
      return { data: bodies.get(key), link: links.get(key) ?? null };
    },
  };
}

test('안정 릴리스 전체 페이지를 SemVer로 정렬하고 주석 태그를 전체 SHA까지 해석한다', async () => {
  const newer = 'f'.repeat(64);
  const f = releaseFixture(['v3.9.0', 'v3.10.0'], [version, newer]);
  const [first, second] = f.rows;
  f.bodies.set(releasePage + '1', [first]);
  f.bodies.set(releasePage + '2', [
    second,
    { ...first, id: 3, tag_name: 'v8.0.0', draft: true },
    { ...first, id: 4, tag_name: 'v9.0.0', prerelease: true },
    { ...first, id: 5, tag_name: 'v99.00.0' },
    { ...first, id: 6, tag_name: 'v99.0.0+build' },
  ]);
  f.links.set(
    releasePage + '1',
    `<https://api.github.com/${releaseRepo}${releasePage}2>; rel="next"`,
  );
  const tagPath = 'git/ref/tags/v3.10.0';
  const annotated = '1'.repeat(64);
  f.bodies.get(tagPath).object = { type: 'tag', sha: annotated };
  f.bodies.set('git/tags/' + annotated, { sha: annotated, object: { type: 'commit', sha: newer } });
  const catalog = await lookupReleases(f.read);
  assert.equal(catalog.latest.tag, 'v3.10.0');
  assert.equal(catalog.latest.sha, newer);
  assert.equal(catalog.releases.length, 2);
  f.bodies.delete(releasePage + '2');
  assert.equal(await lookupReleases(f.read), undefined);
});

test('건너뛴 페이지, 중복 버전·커밋, 움직인 태그와 달라진 증빙은 보류한다', async () => {
  for (const damage of [
    (f) =>
      f.links.set(
        releasePage + '1',
        `<https://api.github.com/${releaseRepo}${releasePage}3>; rel="next"`,
      ),
    (f) => f.rows.push({ ...f.rows[0], id: 3 }),
    (f) => (f.bodies.get('git/ref/tags/v3.0.1').object.sha = old),
    (f) => (f.rows[1].target_commitish = old),
    (f) => (f.bodies.get('git/commits/' + base).sha = sha),
    (f) => (f.bodies.get('git/ref/tags/v3.0.1').object.sha = base.slice(0, 8)),
  ]) {
    const f = releaseFixture(['v3.0.0', 'v3.0.1'], [old, base]);
    damage(f);
    assert.equal(await lookupReleases(f.read), undefined);
  }
  const f = releaseFixture(['v3.0.0'], [old]);
  for (const key of [releasePage + '1', 'git/ref/tags/v3.0.0']) {
    let calls = 0;
    const read = async (path) => {
      const result = await f.read(path);
      if (path === releaseRepo + key && ++calls === 2)
        result.data =
          key === releasePage + '1' ? [] : { ...result.data, object: { type: 'commit', sha } };
      return result;
    };
    assert.equal(await lookupReleases(read), undefined);
  }
  assert.equal(await lookupReleases(f.read, new Map([['v3.0.0', sha]])), undefined);
  assert.equal(await lookupReleases(f.read, new Map([['v3.1.0', base]])), undefined);
});

test('조회한 페이지와 양립할 수 없는 Link 증거는 보류한다', async () => {
  for (const [query, relation] of [
    ['per_page=50&page=2', 'next'],
    ['per_page=100&per_page=50&page=2', 'next'],
    ['per_page=100&page=1', 'prev'],
    ['per_page=100&page=2', 'first'],
  ]) {
    const f = releaseFixture(['v3.0.0', 'v2.0.0'], [old, base]);
    f.bodies.set(releasePage + '1', f.rows.slice(0, 1));
    f.bodies.set(releasePage + '2', f.rows.slice(1));
    f.links.set(
      releasePage + '1',
      `<https://api.github.com/${releaseRepo}releases?${query}>; rel="${relation}"`,
    );
    assert.equal(await lookupReleases(f.read), undefined);
    f.links.set(
      releasePage + '1',
      `<https://api.github.com/${releaseRepo}${releasePage}2>; rel="next"`,
    );
    assert.equal((await lookupReleases(f.read)).latest.tag, 'v3.0.0');
  }
});

test('설치 SHA와 안정 버전으로 유지·자동 후보·PR 전용·보류를 구분한다', async (t) => {
  const { root } = installed(t);
  for (const [tag, pin, kind] of [
    ['v3.0.0', old, 'keep'],
    ['v3.0.1', base, 'auto-candidate'],
    ['v3.10.0', base, 'auto-candidate'],
    ['v4.0.0', base, 'pr-only'],
    ['v2.9.9', base, 'hold'],
  ]) {
    const tags = tag === 'v3.0.0' || kind === 'hold' ? [tag] : ['v3.0.0', tag];
    const pins = tags.length === 1 ? [pin] : [old, pin];
    const f = releaseFixture(tags, pins);
    const catalog = await lookupReleases(f.read);
    const decision = await decideReleaseUpdate(f.read, root, catalog);
    assert.equal(decision.kind, kind);
    if (kind !== 'hold') {
      assert.deepEqual(decision.latest, { tag, sha: pin });
      assert.equal(decision.installed.pin, old);
      assert.equal(decision.installed.evidence, 'exact');
    }
  }
  const f = releaseFixture(['v3.0.0'], [old]);
  const catalog = await lookupReleases(f.read);
  const caller = join(root, '.github/workflows/ai-reconcile.yml');
  const original = readFileSync(caller, 'utf8');
  for (const replacement of [base, old.slice(0, 8)]) {
    writeFileSync(caller, original.replaceAll(old, replacement));
    assert.deepEqual(await decideReleaseUpdate(f.read, root, catalog), {
      kind: 'hold',
      reason: 'installation',
    });
  }
});

test('직전 단일 부모에서 완전한 문서 전용 차이만 동등 버전으로 인정한다', async (t) => {
  const { root } = installed(t);
  const f = releaseFixture(['v3.0.0', 'v3.0.1'], [base, sha]);
  const priorTree = '1'.repeat(40);
  const nextTreePath = 'git/trees/' + tree + '?recursive=1';
  const headCommit = f.bodies.get('git/commits/' + base);
  headCommit.parents = [{ sha: old }];
  f.bodies.set('git/commits/' + old, { sha: old, tree: { sha: priorTree }, parents: [] });
  const file = (path, sha, mode = '100644') => ({ path, sha, mode, type: 'blob' });
  f.bodies.set('git/trees/' + priorTree + '?recursive=1', {
    sha: priorTree,
    truncated: false,
    tree: [file('README.md', old)],
  });
  const treeResponse = { sha: tree, truncated: false, tree: [file('README.md', base)] };
  f.bodies.set(nextTreePath, treeResponse);
  const decide = async () => decideReleaseUpdate(f.read, root, await lookupReleases(f.read));
  const decision = await decide();
  assert.equal(decision.kind, 'auto-candidate');
  assert.deepEqual(decision.installed, {
    pin: old,
    release: { tag: 'v3.0.0', sha: base },
    evidence: 'documentation',
  });
  for (const path of ['src/run.ts', 'templates/caller.yml', 'package-lock.json', 'docs/run.js']) {
    f.bodies.set(nextTreePath, { ...treeResponse, tree: [...treeResponse.tree, file(path, sha)] });
    assert.equal((await decide()).kind, 'hold');
  }
  f.bodies.set(nextTreePath, { ...treeResponse, tree: [file('README.md', base, '100755')] });
  assert.equal((await decide()).kind, 'hold');
  const directory = (sha) => ({ path: 'docs', type: 'tree', mode: '040000', sha });
  const priorResponse = f.bodies.get('git/trees/' + priorTree + '?recursive=1');
  f.bodies.set('git/trees/' + priorTree + '?recursive=1', {
    ...priorResponse,
    tree: [...priorResponse.tree, directory(old), file('docs/guide.md', old)],
  });
  f.bodies.set(nextTreePath, {
    ...treeResponse,
    tree: [...treeResponse.tree, directory(base), file('docs/guide.md', base)],
  });
  assert.equal((await decide()).kind, 'auto-candidate');
  f.bodies.set(nextTreePath, {
    ...treeResponse,
    tree: [...treeResponse.tree, directory(base), file('docs/guide.md', old)],
  });
  assert.equal((await decide()).kind, 'hold');
  f.bodies.set(nextTreePath, {
    ...treeResponse,
    tree: [...treeResponse.tree, directory(old), file('docs/guide.md', base)],
  });
  assert.equal((await decide()).kind, 'hold');
  f.bodies.set('git/trees/' + priorTree + '?recursive=1', priorResponse);
  f.bodies.set(nextTreePath, { ...treeResponse, truncated: true });
  assert.equal((await decide()).kind, 'hold');
  f.bodies.set(nextTreePath, treeResponse);
  headCommit.parents = [{ sha: old }, { sha }];
  assert.equal((await decide()).kind, 'hold');
  headCommit.parents = [{ sha }];
  assert.equal((await decide()).kind, 'hold');
});

test('기존 대조 대기열만 설치와 전파에서 갱신하고 임의 변경은 보류한다', async (t) => {
  const { root, files } = installed(t);
  const path = '.github/workflows/ai-reconcile.yml';
  const current = files.get(path);
  const previous = current.replace(
    `jobs:
  reconcile:
    concurrency:
      group: ai-reconcile
      cancel-in-progress: false
`,
    `concurrency:
  group: ai-reconcile
  queue: max
jobs:
  reconcile:
`,
  );
  for (const body of [previous.replace('queue: max', 'cancel-in-progress: true'), previous]) {
    files.set(path, body);
    writeFileSync(join(root, path), body);
    assert.throws(() => check(root), { code: 'caller' });
    if (body !== previous) {
      await assert.rejects(plan(root, files, src), { code: 'caller' });
      assert.throws(() => install(root, version), { code: 'conflict' });
    }
  }
  const expected = current.replaceAll(old, version);
  assert.equal((await plan(root, files, src)).changes.get(path), expected);
  install(root, version);
  assert.equal(readFileSync(join(root, path), 'utf8'), expected);
  assert.equal(check(root).pin, version);
});
test('기본 호출부와 부가 참조를 함께 갱신하고 셸 검색 패턴을 유지한다', async (t) => {
  const { root, files } = installed(t);
  const extra = '.github/workflows/other.yml';
  files.set(
    extra,
    '  ENGINE_SHA: ' + old + ' # pinned\n  grep han41858/ai-dev-workflows@[[:xdigit:]]+',
  );
  files.set('AGENTS.md', block);
  const { changes } = await plan(root, files, src);
  assert.equal(changes.size, 5);
  assert.ok(changes.get('AGENTS.md').includes('추가'));
  changes.delete('AGENTS.md');
  for (const [path, value] of changes)
    assert.equal(value, files.get(path).replaceAll(old, version));
  const guide = 'docs/ai-development.md';
  const engineLink = 'https://github.com/han41858/ai-dev-workflows/blob/';
  const nativeLink = 'https://github.com/han41858/ai-native/blob/';
  const original =
    engineLink +
    old +
    '/docs/a.md ' +
    nativeLink +
    old +
    '/docs/b.md ' +
    old +
    ' ' +
    engineLink +
    base +
    '/src/b.ts';
  for (const withNative of [false, true]) {
    const input = new Map(files);
    if (!withNative) input.delete('AGENTS.md');
    let reads = 0;
    const result = await plan(root, input, src, async () => {
      reads++;
      input.set(guide, original);
      input.set('docs/history.md', original);
    });
    assert.equal(reads, 1);
    const expected = original.replace(engineLink + old, engineLink + version);
    assert.equal(
      result.changes.get(guide),
      withNative ? expected.replace(nativeLink + old, nativeLink + sha) : expected,
    );
    assert.equal(
      result.changes.get('docs/history.md'),
      withNative ? original.replace(nativeLink + old, nativeLink + sha) : undefined,
    );
  }
  files.set(extra, '  uses: han41858/ai-dev-workflows@main');
  await assert.rejects(plan(root, files, src));
});
test('미도입·잘린 트리·링크 경로를 구별하고 읽기 토큰으로 쓰지 않는다', async () => {
  assert.equal((await plan('', new Map(), src)).adopted, false);
  await assert.rejects(snapshot(async () => ({ truncated: true }), 'sample', sha, src));
  await assert.rejects(
    snapshot(async () => ({ tree: [{ path: 'AGENTS.md', mode: '120000' }] }), 'sample', sha, src),
  );
  await assert.rejects(api('fake')('example', 'POST'));
  const item = { owner: { login: 'han41858' }, name: 'sample' };
  assert.deepEqual(
    await targets(async () => ({
      repositories: [item, { ...item, archived: true }, { ...item, name: 'ai-native' }],
    })),
    ['sample'],
  );
});
test('원본보다 앞선 버전은 내리지 않고 무관한 변경은 생략한다', async () => {
  for (const status of ['ahead', 'diverged']) {
    const s = await source(
      async (p) =>
        p.includes('compare/') ? { status, files: [{ filename: 'README.md' }] } : { sha },
      'ai-native',
      '',
      '',
      /^docs/,
    );
    if (status === 'ahead') assert.equal(await s.changed(old), false);
    else await assert.rejects(s.changed(old));
  }
});
const change = {
  repo: 'sample',
  branch: 'dev',
  base,
  actor: 'sync[bot]',
  changes: new Map([['AGENTS.md', block]]),
  ci: { workflow: 'ci.yml', jobs: ['검증'] },
};
const ref = 'sync/common-' + base;
const pr = {
  number: 7,
  user: { login: change.actor },
  head: { ref, sha, repo: { full_name: 'han41858/sample' } },
  base: { ref: 'dev', sha: base },
  state: 'open',
  mergeable: true,
  mergeable_state: 'clean',
};
const pending = { ...change, ref, sha, tree, number: 7 };
function fixture(over = {}) {
  const writes = [];
  const get = async (path, method = 'GET', body) => {
    if (method !== 'GET') writes.push([method, path, body]);
    if (path.endsWith('commits/main')) return { sha: path.includes('ai-native') ? sha : version };
    if (path.endsWith('commits/dev'))
      return { sha: writes.some(([m]) => m === 'PUT') ? old : base };
    if (path.includes('pulls?')) return over.existing ?? [];
    if (path.includes('matching-refs')) return [];
    if (path.includes('compare/'))
      return (
        over.diff ?? {
          status: 'ahead',
          total_commits: 1,
          commits: [
            { author: pr.user, committer: pr.user, parents: [{}], commit: { tree: { sha: tree } } },
          ],
        }
      );
    if (path.endsWith('git/trees')) return { sha: tree };
    if (path.endsWith('git/commits')) return { sha };
    if (path.includes('git/commits/')) return { tree: { sha: tree } };
    if (path.endsWith('git/refs')) return { ref: body.ref, object: { sha: body.sha } };
    if (path.includes('reviews?')) return over.reviews ?? [];
    if (path.endsWith('/merge')) return { merged: true, sha: old };
    if (path.endsWith('/pulls') || path.endsWith('/pulls/7')) return over.pr ?? pr;
    if (path.includes('runs?event=')) {
      const file = path.split('/workflows/')[1].split('/')[0];
      return {
        workflow_runs: [
          {
            status: 'completed',
            conclusion: 'success',
            head_sha: sha,
            head_branch: ref,
            event: 'pull_request',
            head_repository: pr.head.repo,
            path: '.github/workflows/' + file,
            id: file === 'ci.yml' ? 1 : 2,
            run_attempt: 1,
            ...over.run,
          },
        ],
      };
    }
    if (path.includes('jobs?'))
      return {
        total_count: 1,
        jobs: [
          {
            name: path.includes('/1/') ? '검증' : '자동 개발 호환성',
            head_sha: sha,
            run_id: Number(path.split('/').at(-2)),
            run_attempt: 1,
            status: 'completed',
            conclusion: over.job ?? 'success',
          },
        ],
      };
    if (path.includes('runs?per_page'))
      return { workflow_runs: over.active ? [{ status: 'queued' }] : [] };
    throw Error(path);
  };
  return { get, writes };
}
test('새 PR 한 건을 만들고 같은 트리의 기존 PR은 재사용한다', async () => {
  const first = fixture();
  assert.deepEqual(await publish(first.get, change, src), pending);
  assert.equal(first.writes.filter(([, p]) => p.endsWith('/pulls')).length, 1);
  const repeat = fixture({ existing: [pr] });
  assert.deepEqual(await publish(repeat.get, change, src), pending);
  assert.equal(repeat.writes.length, 1);
  for (const existing of [[{ ...pr, user: { login: 'person' } }], [pr, pr]]) {
    const f = fixture({ existing });
    await assert.rejects(publish(f.get, change, src));
    assert.equal(f.writes.length, 0);
  }
});
test('최신 원본과 두 필수 검사를 대조한 뒤 검사한 HEAD만 squash한다', async () => {
  const f = fixture();
  assert.equal(await merge(f.get, pending, src), true);
  assert.deepEqual(f.writes, [
    ['PUT', 'repos/han41858/sample/pulls/7/merge', { sha, merge_method: 'squash' }],
  ]);
});
test('검사 실패·생략, 진행 중 개발, 리뷰 차단, 다른 SHA는 머지하지 않는다', async () => {
  for (const over of [
    { job: 'skipped' },
    { run: { conclusion: 'failure' } },
    { run: { head_sha: base } },
    { reviews: [{ state: 'CHANGES_REQUESTED' }] },
    { pr: { ...pr, head: { ...pr.head, sha: base } } },
    { pr: { ...pr, mergeable_state: 'blocked' } },
  ]) {
    const f = fixture(over);
    await assert.rejects(merge(f.get, pending, src));
    assert.equal(f.writes.length, 0);
  }
  const fullPage = fixture({
    reviews: Array.from({ length: 100 }, () => ({ state: 'COMMENTED' })),
  });
  await assert.rejects(merge(fullPage.get, pending, src), { message: 'review-limit' });
  assert.deepEqual(fullPage.writes, []);
  for (const over of [{ active: true }, { run: { status: 'in_progress' } }]) {
    const f = fixture(over);
    assert.equal(await merge(f.get, pending, src), false);
    assert.equal(f.writes.length, 0);
  }
});
test('중앙 동기화는 보호된 실행 설정을 유지하고 workflow_dispatch만 받는다', () => {
  const w = parse(readFileSync('.github/workflows/sync.yml', 'utf8'));
  assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(w.jobs), ['sync']);
  assert.equal(
    w.jobs.sync.if,
    "github.repository == 'han41858/ai-dev-workflows' && github.ref == 'refs/heads/main' && " +
      "github.ref_protected && github.event_name == 'workflow_dispatch' && " +
      "(inputs.mode == 'preview' || vars.SYNC_ENABLED == 'true')",
  );
  assert.equal(w.jobs.sync.env.MODE, "${{ inputs.mode || 'preview' }}");
  assert.doesNotMatch(JSON.stringify(w), /github.event.schedule|steps.gate/);
  assert.equal(w.jobs.sync.steps.find((step) => step.id === 'app').if, "env.SYNC_AUTH == 'app'");
  assert.deepEqual(w.on.workflow_dispatch.inputs.mode.options, ['preview', 'pr', 'auto', 'merge']);
  assert.equal(w.on.workflow_dispatch.inputs.mode.default, 'preview');
  assert.equal(w.on.workflow_dispatch.inputs.mode.type, 'choice');
  assert.equal(w.permissions['pull-requests'], 'read');
  assert.equal(w.concurrency['cancel-in-progress'], false);
  assert.equal(w.concurrency.queue, 'max');
  assert.deepEqual(w.on.workflow_dispatch.inputs.selection.options, ['both', 'engine', 'guidance']);
  assert.equal(w.jobs.sync.environment, 'common-sync');
  const run = w.jobs.sync.steps.at(-1);
  assert.doesNotMatch(JSON.stringify(w), /SYNC_MODE|APPROVED_PAIR/);
  assert.equal(run.run, 'node scripts/sync/run.ts');
});

test('정식 릴리스 요청은 제품 자격 증명 없이 보호된 main으로 전달된다', () => {
  const w = parse(readFileSync('.github/workflows/sync-release.yml', 'utf8'));
  assert.deepEqual(w.on, { release: { types: ['published'] } });
  assert.deepEqual(w.permissions, { actions: 'write' });
  const job = w.jobs.dispatch;
  assert.match(job.if, /!github\.event\.release\.draft && !github\.event\.release\.prerelease/);
  assert.equal(job.environment, undefined);
  assert.equal(job.steps.length, 1);
  const [step] = job.steps;
  assert.match(step.run, /ref:"main"/);
  assert.match(step.run, /selection:"engine"/);
  assert.doesNotMatch(JSON.stringify(w), /secrets\.|uses:|checkout/);
});

test('지침 변경 때만 README와 docs 직속 문서의 기존 고정 링크 및 검토 기록을 함께 갱신한다', async () => {
  const link = 'https://github.com/han41858/ai-native/blob/' + old + '/docs/a.md';
  const record = '| 검토한 ai-native 커밋      | `' + old + '`    |';
  const docs = {
    'AGENTS.md': link + '\n' + block,
    'README.md': '[링크](' + link + '#section) ' + old,
    'docs/development.md': record + '\n' + link + '\n| 기타 | `' + old + '` |',
    'docs/guide.md': link,
    'docs/sub/other.md': link,
    'docs/plain.md': old,
  };
  const calls = [];
  const get = async (path) => {
    if (path.includes('/trees/'))
      return {
        tree: Object.keys(docs).map((path, i) => ({
          path,
          type: 'blob',
          mode: '100644',
          sha: String(i).repeat(40),
        })),
      };
    const name = Object.keys(docs)[Number(path.at(-1))];
    calls.push(name);
    return {
      encoding: 'base64',
      size: docs[name].length,
      content: Buffer.from(docs[name]).toString('base64'),
    };
  };
  const { changes } = await snapshot(get, 'sample', base, src);
  assert.equal(changes.size, 4);
  assert.ok(changes.get('AGENTS.md').startsWith(link.replace(old, sha)));
  assert.equal(changes.get('README.md'), docs['README.md'].replace(old, sha));
  assert.equal(
    changes.get('docs/development.md'),
    record.replace(old, sha) + '\n' + link.replace(old, sha) + '\n| 기타 | `' + old + '` |',
  );
  assert.equal(changes.get('docs/guide.md'), link.replace(old, sha));
  assert(!calls.includes('docs/sub/other.md'));
  calls.length = 0;
  docs['AGENTS.md'] = changes.get('AGENTS.md');
  await snapshot(get, 'sample', base, src);
  assert.deepEqual(calls, ['AGENTS.md']);
});
test('전진한 기본 브랜치의 기존 PR은 쓰기 없이 별도 보류한다', async () => {
  const f = fixture({ existing: [{ ...pr, head: { ...pr.head, ref: 'sync/common-' + old } }] });
  await assert.rejects(publish(f.get, change, src), { message: 'base-advanced' });
  assert.deepEqual(f.writes, []);
});

test('진단에는 허용한 상태 코드만 남기고 제품명과 본문은 버린다', async () => {
  const { diagnostic } = await import('../scripts/sync/diagnostics.ts');
  assert.equal(diagnostic(new Error('private/path secret')), 'unexpected');
  for (const [message, want] of [
    ['github-403', 'github-403'],
    ['ci-jobs', 'ci-jobs'],
    ['github-404 secret', 'validation'],
  ]) {
    assert.throws(
      () => assert(false, message),
      (error) => diagnostic(error) === want,
    );
  }
});

test('PAT로 소유 저장소를 자동 조회하고 기존 도입 여부 대조에 넘긴다', async () => {
  const { credentials } = await import('../scripts/sync/auth.ts');
  const env = { SYNC_AUTH: 'pat', AI_GITHUB_TOKEN: 'fixture' };
  const auth = credentials(env, false);
  const user = { login: 'han41858', type: 'User' };
  const entry = { owner: user, name: 'sample' };
  assert.deepEqual(
    await auth.identify(async (path) => {
      if (path === 'user') return user;
      assert.match(path, /^user\/repos\?affiliation=owner&per_page=100&page=/);
      return path.endsWith('1')
        ? Array(100).fill(entry)
        : [
            { ...entry, name: 'second' },
            { ...entry, name: 'ai-native' },
            { ...entry, name: 'ai-dev-workflows' },
            { ...entry, name: 'archive', archived: true },
            { ...entry, name: 'fork', fork: true },
          ];
    }),
    { actor: 'han41858', repos: ['sample', 'second', 'fork'], pat: true },
  );
  await assert.rejects(
    auth.identify(async () => ({ login: 'other', type: 'User' })),
    /unexpected-actor/,
  );
  assert.throws(() => credentials({ ...env, AI_GITHUB_TOKEN: '' }, true));
  await assert.rejects(auth.product('repos/han41858/sample/git/refs', 'POST', {}));
});
test('App 명시 시 기존 설치 목록과 봇을 사용하고 PAT와 섞지 않는다', async () => {
  const { credentials } = await import('../scripts/sync/auth.ts');
  const env = { SYNC_AUTH: 'app', APP_SLUG: 'sync', APP_TOKEN: 'fixture' };
  const auth = credentials(env, true);
  assert.deepEqual(
    await auth.identify(async (path) => {
      assert.match(path, /^installation\/repositories/);
      return { repositories: [{ name: 'sample', owner: { login: 'han41858' } }] };
    }),
    { actor: 'sync[bot]', repos: ['sample'], pat: false },
  );
  assert.throws(() => credentials({ ...env, AI_GITHUB_TOKEN: 'extra' }, false));
  const steps = parse(readFileSync('.github/workflows/sync.yml', 'utf8')).jobs.sync.steps;
  assert.match(steps.find((s) => s.id === 'app').if, /SYNC_AUTH == 'app'/);
  assert.match(steps.at(-1).env.AI_GITHUB_TOKEN, /SYNC_AUTH == 'pat' && secrets.AI_GITHUB_TOKEN/);
});
test('PAT의 같은 사용자 PR은 표시와 커밋 이력 및 전체 트리가 일치할 때만 재사용한다', async () => {
  const c = { ...change, actor: 'han41858', pat: true };
  const created = fixture();
  await publish(created.get, c, src);
  const { title, body } = created.writes.find(([, p]) => p.endsWith('/pulls'))[2];
  const user = { login: c.actor };
  const existing = { ...pr, user, title, body };
  const commit = {
    sha,
    parents: [{ sha: base }],
    author: user,
    committer: user,
    commit: { message: title, tree: { sha: tree } },
  };
  const diff = { status: 'ahead', total_commits: 1, commits: [commit] };
  const same = fixture({ existing: [existing], diff });
  assert.equal((await publish(same.get, c, src)).sha, sha);
  assert.equal(same.writes.length, 1);
  for (const extra of [
    { existing: [{ ...existing, body: '수동 PR' }] },
    { diff: { ...diff, commits: [{ ...commit, commit: { message: title, tree: { sha: old } } }] } },
    { diff: { ...diff, commits: [{ ...commit, parents: [{ sha: old }] }] } },
    { diff: { ...diff, total_commits: 2, commits: [commit, commit] } },
  ]) {
    const f = fixture({ existing: [existing], diff, ...extra });
    await assert.rejects(publish(f.get, c, src));
    assert(f.writes.every(([, path]) => path.endsWith('/git/trees')));
  }
  const merged = fixture({ pr: existing });
  assert.equal(await merge(merged.get, { ...pending, ...c }, src), true);
});

test('저장소 변수 없이 PAT와 읽기 전용 미리보기를 기본으로 사용한다', async () => {
  const { credentials } = await import('../scripts/sync/auth.ts');
  const auth = credentials({ AI_GITHUB_TOKEN: 'fixture' }, false);
  const result = await auth.identify(async (path) =>
    path === 'user' ? { login: 'han41858', type: 'User' } : [],
  );
  assert.equal(result.pat, true);
  await assert.rejects(auth.product('repos/han41858/sample/pulls', 'POST', {}));
  const job = parse(readFileSync('.github/workflows/sync.yml', 'utf8')).jobs.sync;
  assert.equal(job.env.MODE, "${{ inputs.mode || 'preview' }}");
  assert.equal(job.env.SYNC_AUTH, "${{ vars.SYNC_AUTH || 'pat' }}");
  const app = job.steps.find((step) => step.id === 'app');

  for (const key of ['permission-contents', 'permission-pull-requests'])
    assert.match(app.with[key], /env.MODE == 'preview' && 'read'/);
  assert.match(app.with['permission-workflows'], /env.MODE != 'preview'/);
});

test('두 원본의 main 끝 커밋이 각각 같은 저장소의 머지 결과여야 한다', async () => {
  const { verifyMergedSources } = await import('../scripts/sync/github.ts');
  const lookup = async (path) => {
    const [, owner, repo, , hash] = path.split('/');
    return [
      {
        merged_at: '2026-01-01T00:00:00Z',
        merge_commit_sha: hash,
        base: { ref: 'main', repo: { full_name: owner + '/' + repo } },
      },
    ];
  };
  await verifyMergedSources(lookup, src);
  for (const repo of ['ai-native', 'ai-dev-workflows']) {
    for (const change of [
      null,
      { merged_at: null },
      { merge_commit_sha: old },
      { base: { ref: 'dev' } },
      { base: { ref: 'main', repo: { full_name: 'other/repo' } } },
    ]) {
      await assert.rejects(
        verifyMergedSources(async (path) => {
          const records = await lookup(path);
          if (!path.includes('/' + repo + '/')) return records;
          return change ? [{ ...records[0], ...change }] : [];
        }, src),
        /source-not-merged/,
      );
    }
  }
});
test('실행 중 원본이 바뀌면 제품 머지를 거부한다', async () => {
  const f = fixture();
  await assert.rejects(
    merge(f.get, pending, { ...src, native: { ...src.native, sha: old } }),
    /source-changed/,
  );
  assert.deepEqual(f.writes, []);
});

test('sync HTTP failures distinguish publish operations without leaking response data', async (t) => {
  const { failure } = await import('../scripts/sync/diagnostics.ts');
  const cases = [
    [
      'GET',
      'pulls?state=open',
      'list-pulls',
      'Resource not accessible by personal access token',
      'pat-denied',
    ],
    [
      'GET',
      'git/matching-refs/heads/private',
      'list-refs',
      'API rate limit exceeded for private',
      'rate-limit',
    ],
    [
      'POST',
      'git/trees',
      'create-tree',
      'Resource not accessible by integration',
      'integration-denied',
    ],
    ['POST', 'git/commits', 'create-commit', 'private', 'unknown'],
    [
      'POST',
      'git/refs',
      'create-ref',
      'refusing to allow a Personal Access Token to create or update workflow private without workflows permission',
      'workflow-denied',
    ],
    [
      'POST',
      'pulls',
      'create-pull',
      'You have exceeded a secondary rate limit.',
      'secondary-rate-limit',
    ],
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('unexpected');
  });
  for (const [method, path, operation, message, reason] of cases) {
    mock.mock.mockImplementation(
      () =>
        new Response(JSON.stringify({ message, errors: ['private'] }), {
          status: 403,
          headers: {
            'x-accepted-github-permissions': 'contents=write, workflows=write; pull_requests=read',
            'x-other': 'private',
          },
        }),
    );
    await assert.rejects(api('private', true)('repos/private/private/' + path, method), (error) => {
      assert.deepEqual(failure(error), {
        code: 'github-403',
        operation,
        reason,
        acceptedPermissions: 'contents=write, workflows=write; pull_requests=read',
      });
      return true;
    });
  }
  assert.equal(mock.mock.callCount(), cases.length);
  mock.mock.mockImplementation(
    () =>
      new Response('private', {
        status: 403,
        headers: { 'x-accepted-github-permissions': 'contents=read, private=write' },
      }),
  );
  await assert.rejects(api('private')('private'), (error) => {
    assert.deepEqual(failure(error), {
      code: 'github-403',
      operation: 'other',
      reason: 'unknown',
      acceptedPermissions: 'unknown',
    });
    return true;
  });
});

test('표가 처음 생기는 관리 블록도 정렬하고 다음 원본 대조를 통과한다', async () => {
  const incoming = doc + '\n\n| 구분 | 값 |\n| --- | --- |\n| 긴 항목 | A |\n\n> 설명\n> - 항목';
  const sources = {
    ...src,
    native: { ...src.native, read: async (ref) => (ref === old ? doc : incoming) },
  };
  const { changes } = await plan('', new Map([['AGENTS.md', block]]), sources);
  const result = changes.get('AGENTS.md');
  assert.match(result, /^\| -{4,}/m);
  assert.match(result, /> 설명\n>\n> - 항목/);
  assert.ok(result.startsWith('앞\n') && result.endsWith('\n뒤'));
  const second = await plan('', changes, {
    ...src,
    native: {
      ...src.native,
      sha: base,
      read: async (ref) => (ref === sha ? incoming : incoming + '\n\n추가'),
    },
  });
  assert.ok(second.changes.get('AGENTS.md').includes('추가'));
});

test('PAT 지침 PR을 같은 브랜치에서 갱신하고 재실행은 새 커밋 없이 끝낸다', async () => {
  const c = { ...change, actor: 'han41858', pat: true };
  const created = fixture();
  await publish(created.get, c, src);
  const { title, body } = created.writes.find(([, path]) => path.endsWith('/pulls'))[2];
  const user = { login: c.actor };
  const pin = '1'.repeat(40),
    prev = '2'.repeat(40),
    next = '3'.repeat(40);
  const firstBody = block.replace(old, pin).replace('소개', '이전');
  const native = {
    ...src.native,
    read: async (ref) => (ref === pin ? doc.replace('소개', '이전') : src.native.read(ref)),
  };
  const sources = { ...src, native };
  c.changes = (await plan('', new Map([['AGENTS.md', block]]), sources)).changes;
  const commit = (id, parent, hash) => ({
    sha: id,
    parents: [{ sha: parent }],
    author: user,
    committer: user,
    commit: { message: title, tree: { sha: hash } },
  });
  const first = commit(sha, base, prev);
  const existing = { ...pr, user, title, body };
  const diff = {
    status: 'ahead',
    total_commits: 1,
    commits: [first],
    files: [{ filename: 'AGENTS.md', sha: pin }],
  };
  const blob = (text) => ({
    encoding: 'base64',
    content: Buffer.from(text).toString('base64'),
    size: Buffer.byteLength(text),
  });
  function setup({ modified = false, moved = false } = {}) {
    const f = fixture({
      existing: [existing],
      diff,
      pr: moved ? { ...existing, head: { ...pr.head, sha: next } } : existing,
    });
    const get = async (path, method, data) => {
      if (path.includes('git/trees/'))
        return { tree: [{ path: 'AGENTS.md', type: 'blob', mode: '100644', sha: old }] };
      if (path.endsWith('git/blobs/' + old)) return blob(block);
      if (path.endsWith('git/blobs/' + pin)) return blob(firstBody);
      if (path.endsWith('git/trees') && data.tree[0].content === firstBody)
        return { sha: modified ? base : prev };
      if (path.endsWith('git/commits')) {
        f.writes.push([method, path, data]);
        return { sha: next };
      }
      if (method === 'PATCH') {
        f.writes.push([method, path, data]);
        return { ref: 'refs/heads/' + ref, object: { sha: data.sha } };
      }
      return f.get(path, method, data);
    };
    return { ...f, get };
  }
  for (const flags of [{ modified: true }, { moved: true }]) {
    const f = setup(flags);
    await assert.rejects(publish(f.get, c, sources));
    assert(!f.writes.some(([method, path]) => method === 'PATCH' || path.endsWith('/pulls')));
  }
  const f = setup();
  const result = await publish(f.get, c, sources);
  assert.equal(result.sha, next);
  assert.equal(result.number, 7);
  assert.deepEqual(f.writes.slice(-2), [
    ['POST', 'repos/han41858/sample/git/commits', { message: title, tree, parents: [sha] }],
    ['PATCH', 'repos/han41858/sample/git/refs/heads/' + ref, { sha: next, force: false }],
  ]);
  existing.head = { ...pr.head, sha: next };
  diff.commits.push(commit(next, sha, tree));
  diff.total_commits = 2;
  const repeat = setup();
  assert.equal((await publish(repeat.get, c, sources)).sha, next);
  assert(repeat.writes.every(([, path]) => path.endsWith('git/trees')));
  diff.commits[1].commit.message = '수동 편집';
  await assert.rejects(publish(setup().get, c, sources), /pat-pr-changed/);
});

test('이전 엔진 PR과 엔진·지침 동시 갱신 PR 모두 기존 트리를 재현해야 전진한다', async (t) => {
  const { root, files } = installed(t);
  const guide = 'docs/ai-development.md';
  files.set(guide, 'https://github.com/han41858/ai-dev-workflows/blob/' + old + '/docs/a.md');
  files.set('AGENTS.md', block);
  files.set(
    '.github/ai-development.json',
    readFileSync(join(root, '.github/ai-development.json'), 'utf8'),
  );
  const blobs = new Map();
  const add = (text) => {
    const id = String(blobs.size + 1).padStart(40, '0');
    blobs.set(id, {
      encoding: 'base64',
      content: Buffer.from(text).toString('base64'),
      size: Buffer.byteLength(text),
    });
    return id;
  };
  const entries = [...files].map(([path, text]) => ({
    path,
    type: 'blob',
    mode: '100644',
    sha: add(text),
  }));
  const { changes } = await plan(root, files, src);
  const c = { ...change, actor: 'han41858', pat: true, changes };
  const created = fixture();
  await publish(created.get, c, src);
  const { title, body } = created.writes.find(([, p]) => p.endsWith('/pulls'))[2];
  const user = { login: c.actor };
  const existing = { ...pr, user, title, body };
  const pin = '1'.repeat(64),
    previous = '2'.repeat(40);
  for (const legacy of [true, false]) {
    const { changes: prior } = await plan(root, files, {
      engine: { ...src.engine, sha: pin },
      native: { ...src.native, changed: async () => !legacy },
    });
    if (legacy) prior.delete(guide);
    const diff = {
      status: 'ahead',
      total_commits: 1,
      commits: [
        {
          sha,
          author: user,
          committer: user,
          parents: [{ sha: base }],
          commit: { message: title, tree: { sha: previous } },
        },
      ],
      files: [...prior].map(([filename, text]) => ({ filename, sha: add(text) })),
    };
    const f = fixture({ existing: [existing], diff, pr: existing });
    let trees = 0,
      patched = 0;
    const get = async (path, method, data) => {
      if (path.includes('git/trees/')) return { tree: entries };
      if (path.includes('git/blobs/')) return blobs.get(path.split('/').at(-1));
      if (path.endsWith('git/trees')) {
        const first = trees++ === 0;
        assert.deepEqual(
          new Map(data.tree.map((x) => [x.path, x.content])),
          first ? changes : prior,
        );
        return { sha: first ? tree : previous };
      }
      if (method === 'PATCH') {
        patched++;
        assert.equal(data.force, false);
        return { ref: 'refs/heads/' + ref, object: { sha: data.sha } };
      }
      if (path.endsWith('git/commits')) return { sha: old };
      return f.get(path, method, data);
    };
    assert.equal((await publish(get, c, src)).number, 7);
    assert.equal(trees, 2);
    assert.equal(patched, 1);
  }
});

test('지침 전용은 제품 규칙의 GitHub Actions 필수 작업만 현재 PR에서 확인한다', async () => {
  const p = { ...pending, ci: undefined, guidanceOnly: true };
  const job = {
    name: '제품 검증',
    status: 'completed',
    conclusion: 'success',
    head_sha: sha,
    run_id: 123,
    run_attempt: 1,
  };
  const run = {
    id: 123,
    path: '.github/workflows/ci.yml',
    head_repository: pr.head.repo,
    head_sha: sha,
    head_branch: ref,
    run_attempt: 1,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    pull_requests: [],
    created_at: '2026-01-02T00:00:00Z',
  };
  const rules = [
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: job.name, integration_id: 15368 }] },
    },
  ];
  function setup(over = {}) {
    const f = fixture({ pr: { ...pr, created_at: '2026-01-01T00:00:00Z' }, reviews: over.reviews });
    const get = async (path, ...args) => {
      if (path.includes('rules/branches/dev')) return over.rules ?? rules;
      if (path.includes('actions/runs?'))
        return { workflow_runs: [{ ...run, ...over.run }], total_count: 1 };
      if (path.includes('actions/runs/123/jobs'))
        return { jobs: over.jobs ?? [job], total_count: over.jobs?.length ?? 1 };
      assert(!path.includes('actions/workflows/'));
      return f.get(path, ...args);
    };
    return { ...f, get };
  }
  const f = setup();
  assert.equal(await merge(f.get, p, src), true);
  assert.equal(f.writes.length, 1);
  for (const over of [
    { rules: [] },
    {
      rules: [
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [{ context: job.name, integration_id: 99 }] },
        },
      ],
    },
    { run: { head_sha: old } },
    { run: { pull_requests: [{ number: 8 }] } },
    { run: { created_at: '2025-01-01T00:00:00Z' } },
    { jobs: [job, job] },
    { jobs: [{ ...job, conclusion: 'skipped' }] },
    { jobs: [{ ...job, run_attempt: 2 }] },
    { jobs: [{ ...job, run_id: 456 }] },
    { reviews: [{ state: 'CHANGES_REQUESTED' }] },
  ]) {
    const bad = setup(over);
    await assert.rejects(merge(bad.get, p, src));
    assert.deepEqual(bad.writes, []);
  }
  const busy = setup({ run: { status: 'in_progress' } });
  assert.equal(await merge(busy.get, p, src), false);
  assert.deepEqual(busy.writes, []);
});
test('머지 전용은 PR 없이 새 브랜치를 만들지 않으며 대기 루프가 없다', async () => {
  const f = fixture();
  assert.equal(await publish(f.get, change, src, true), undefined);
  assert.deepEqual(f.writes, []);
  assert.doesNotMatch(readFileSync('scripts/sync/run.ts', 'utf8'), /sleep\(|while \(pending/);
});

test('머지 전용은 SHA·파일 모드·전체 경로가 현재 계획과 같은 기존 PR만 선택한다', async () => {
  const { createHash } = await import('node:crypto');
  const file = { path: 'AGENTS.md', type: 'blob', mode: '100644', sha: old };
  const actual = {
    ...file,
    sha: createHash('sha1')
      .update('blob ' + Buffer.byteLength(block) + '\0' + block)
      .digest('hex'),
  };
  const f = fixture({ existing: [pr] });
  function read(entries, truncated = false) {
    return async (path, method = 'GET') => {
      assert.equal(method, 'GET');
      if (path.includes('git/trees/'))
        return { tree: path.includes(base) ? [file] : entries, truncated };
      return f.get(path, method);
    };
  }
  assert.deepEqual(await publish(read([actual]), change, src, true), pending);
  for (const entries of [
    [file],
    [{ ...actual, mode: '100755' }],
    [actual, { ...actual, path: 'extra' }],
  ]) {
    await assert.rejects(publish(read(entries), change, src, true), /stale-proposal/);
  }
  await assert.rejects(publish(read([actual], true), change, src, true), /tree-mismatch/);
  assert.deepEqual(f.writes, []);
});
test('자동 개발 설정이 일부 남아 있는 제품은 지침 전용으로 판정하지 않는다', async () => {
  const files = new Map([['AGENTS.md', block]]);
  assert.equal((await plan('', files, src)).guidanceOnly, true);
  for (const file of [
    '.github/ai-development.json',
    '.github/workflows/ai-development.yml',
    '.github/workflows/ai-compatibility.yml',
  ]) {
    assert.equal((await plan('', new Map([...files, [file, '']]), src)).guidanceOnly, false);
  }
});

test('이전 개발 호출부는 자동으로 바꾸지 않고 수동 정리를 요구한다', async (t) => {
  const { root, files } = installed(t);
  const path = '.github/workflows/ai-development.yml';
  const prior = readFileSync('test/fixtures/v2-last.txt', 'utf8').replaceAll('ENGINE_SHA', old);
  files.set(path, prior);
  writeFileSync(join(root, path), prior);
  await assert.rejects(plan(root, files, src), { code: 'caller' });
  assert.equal(readFileSync(join(root, path), 'utf8'), prior);
});

test('v3 설치는 공통 동기화 후에도 같은 호출부와 동일 고정을 유지한다', async (t) => {
  const { root, files } = installed(t);
  install(root, old);
  for (const [path] of files) files.set(path, readFileSync(join(root, path), 'utf8'));
  const { changes } = await plan(root, files, src);
  assert.equal(changes.size, 3);
  for (const [path, body] of changes) assert.equal(body, files.get(path).replaceAll(old, version));
});

test('제품 검사와 충돌은 해당 대상만 막고 다음 정상 HEAD를 한 번 머지한다', async () => {
  const { SyncGuard } = await import('../scripts/sync/diagnostics.ts');
  const guard = new SyncGuard();
  const results = [],
    writes = [];
  for (const over of [
    { run: { conclusion: 'failure' } },
    { run: { conclusion: 'cancelled' } },
    { run: { conclusion: 'timed_out' } },
    { job: 'skipped' },
    { run: { head_sha: base } },
    { pr: { ...pr, mergeable: false, mergeable_state: 'dirty' } },
    { run: { status: 'queued' } },
    {},
  ]) {
    const f = fixture(over);
    if (guard.stopped) results.push('stopped');
    else
      try {
        results.push(await merge(f.get, pending, src));
      } catch (error) {
        guard.note(error, true);
        results.push(error.message);
      }
    writes.push(f.writes.length);
  }
  assert.deepEqual(results, [
    'ci-run',
    'ci-run',
    'ci-run',
    'ci-jobs',
    'ci-run',
    'merge-policy',
    false,
    true,
  ]);
  assert.deepEqual(writes, [0, 0, 0, 0, 0, 0, 0, 1]);
});

test('폐지된 승인 조건은 표준 호출부에서만 제거하고 임의 변경은 보류한다', async (t) => {
  const { root, files } = installed(t);
  const path = '.github/workflows/ai-development.yml';
  const current = files.get(path);
  const previous = current
    .replace(
      "github.event.label.name == 'ai:develop'",
      "(github.event.label.name == 'ai:develop' || github.event.label.name == 'ai:develop:claude')",
    )
    .replace(
      "contains(github.event.issue.labels.*.name, 'ai:develop')",
      "(contains(github.event.issue.labels.*.name, 'ai:develop') || contains(github.event.issue.labels.*.name, 'ai:develop:claude'))",
    );
  assert.notEqual(previous, current);
  const changed = previous.replace('issues: write', 'issues: read');
  files.set(path, changed);
  writeFileSync(join(root, path), changed);
  await assert.rejects(plan(root, files, src), { code: 'caller' });
  assert.throws(() => install(root, version), { code: 'conflict' });

  files.set(path, previous);
  writeFileSync(join(root, path), previous);
  assert.throws(() => check(root), { code: 'caller' });
  const expected = current.replaceAll(old, version);
  assert.equal((await plan(root, files, src)).changes.get(path), expected);
  install(root, version);
  assert.equal(readFileSync(join(root, path), 'utf8'), expected);
  assert.equal(check(root).pin, version);
});

test('표준 러너를 설치와 동기화에서 함께 전환하고 사용자 변경을 보존한다', async (t) => {
  const { root, files } = installed(t);
  const oldFiles = new Map(files);
  const paths = ['ai-reconcile.yml', 'ai-compatibility.yml'].map(
    (name) => '.github/workflows/' + name,
  );
  const replace = (path, body) => {
    files.set(path, body);
    writeFileSync(join(root, path), body);
  };
  for (const path of paths) {
    const previous = files.get(path).replace('runs-on: ubuntu-slim', 'runs-on: ubuntu-24.04');
    assert.notEqual(previous, files.get(path));
    replace(path, previous);
    oldFiles.set(path, previous);
  }
  const [path] = paths;
  const custom = files.get(path).replace('runs-on: ubuntu-24.04', 'runs-on: ubuntu-latest');
  replace(path, custom);
  await assert.rejects(plan(root, files, src), { code: 'caller' });
  assert.throws(() => install(root, version), { code: 'conflict' });
  for (const [file, body] of files) assert.equal(readFileSync(join(root, file), 'utf8'), body);

  replace(path, oldFiles.get(path));
  assert.equal(check(root).pin, old);
  const { changes } = await plan(root, files, src);
  assert.equal(changes.size, 3);
  assert.equal(install(root, version), 3);
  for (const [file, body] of changes) {
    const expected = oldFiles.get(file).replaceAll(old, version);
    assert.equal(
      body,
      paths.includes(file)
        ? expected.replace('runs-on: ubuntu-24.04', 'runs-on: ubuntu-slim')
        : expected,
    );
    assert.equal(readFileSync(join(root, file), 'utf8'), body);
  }
  assert.equal(check(root).pin, version);
  assert.equal(install(root, version), 0);
});

test('정식 메이저 릴리스는 PR 전용이며 지침 요청은 엔진 고정을 유지한다', async (t) => {
  const { root, files } = installed(t);
  const f = releaseFixture(['v3.0.0', 'v4.0.0'], [old, version]);
  const catalog = await lookupReleases(f.read);
  const release = { catalog, read: f.read };
  const source = { ...src, release, execution: base, selection: 'engine' };
  const enginePlan = await plan(root, files, source);
  assert.equal(enginePlan.releaseKind, 'pr-only');
  assert.equal(enginePlan.changes.size, 3);
  assert([...enginePlan.changes.values()].every((body) => body.includes(version)));
  const guidancePlan = await plan(root, files, { ...source, selection: 'guidance' });
  assert.equal(guidancePlan.changes.size, 0);
  await assert.rejects(
    merge(
      async () => assert.fail('메이저 PR은 API 호출 전에 보류해야 합니다.'),
      { ...pending, releaseKind: 'pr-only' },
      source,
    ),
    /release-manual/,
  );
});

test('후속 대조는 같은 후보를 읽기 전용으로 다시 확인하고 머지만 한 번 요청한다', async () => {
  const { createHash } = await import('node:crypto');
  const file = { path: 'AGENTS.md', type: 'blob', mode: '100644', sha: old };
  const applied = {
    ...file,
    sha: createHash('sha1')
      .update('blob ' + Buffer.byteLength(block) + '\0' + block)
      .digest('hex'),
  };
  const f = fixture({ existing: [pr] });
  const writes = [];
  const get = async (path, method = 'GET', body) => {
    if (method !== 'GET') {
      writes.push([method, path, body]);
      return {};
    }
    if (path.includes('git/trees/'))
      return { tree: [path.includes(base) ? file : applied], truncated: false };
    return f.get(path, method, body);
  };
  const target = waitingTarget(pending, src);
  let now = 0;
  let runs = 0;
  const control = {
    enabled: async () => true,
    attempts: 2,
    timeoutMs: 100,
    intervalMs: 10,
    now: () => now,
    sleep: async (ms) => (now += ms),
  };
  const result = await followup(get, target, change, src, control, async (api, candidate) => {
    assert.equal(candidate.sha, sha);
    if (++runs === 1) return false;
    await api('repos/han41858/sample/pulls/7/merge', 'PUT', { sha, merge_method: 'squash' });
    return true;
  });
  assert.deepEqual(result, { status: 'applied' });
  assert.deepEqual(writes, [
    ['PUT', 'repos/han41858/sample/pulls/7/merge', { sha, merge_method: 'squash' }],
  ]);
  assert.equal(now, 10);
  assert.deepEqual(await followup(get, target, change, src, control, async () => false), {
    status: 'timed-out',
  });
  assert.deepEqual(
    await followup(get, target, change, src, { ...control, enabled: async () => false }),
    { status: 'blocked', code: 'stopped' },
  );
  assert.deepEqual(await followup(get, { ...target, head: old }, change, src, control), {
    status: 'blocked',
    code: 'stale-proposal',
  });
  assert.equal(writes.length, 1);
});

test('이미 반영된 후속 후보는 다시 머지하지 않는다', async () => {
  const target = waitingTarget(pending, src);
  const result = await followup(
    async (path, method = 'GET') => {
      assert.equal(method, 'GET');
      if (path.endsWith('/pulls/7')) {
        return { ...pr, state: 'closed', merged: true, merge_commit_sha: version };
      }
      if (path.includes('git/commits/')) return { tree: { sha: tree } };
      return { sha: version };
    },
    target,
    change,
    src,
    { enabled: async () => true },
    async () => assert.fail('이미 머지된 후보'),
  );
  assert.deepEqual(result, { status: 'already-applied' });
});

function protectedReleaseRun(target) {
  const mainCi = {
    id: 91,
    head_sha: target,
    head_repository: { full_name: 'han41858/ai-dev-workflows' },
    event: 'push',
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
  };
  return {
    run: mainCi,
    row(route) {
      if (route === 'commits/main') return { sha: target };
      if (route === 'commits/' + target + '/pulls?per_page=100')
        return [
          {
            merged_at: '2027-01-01T00:00:00Z',
            merge_commit_sha: target,
            base: { ref: 'main', repo: { full_name: 'han41858/ai-dev-workflows' } },
          },
        ];
      if (route.startsWith('actions/workflows/ci.yml/runs?event=push'))
        return { workflow_runs: [mainCi] };
      if (route === 'actions/runs/91/jobs?per_page=100')
        return { total_count: 1, jobs: [{ ...mainCi, name: '엔진 및 회귀 테스트', run_id: 91 }] };
    },
  };
}

test('릴리스 발행 도구는 변경 이력과 main CI를 대조하고 태그와 Latest를 한 번만 만든다', async () => {
  const target = version;
  const tag = 'v3.2.0';
  const main = protectedReleaseRun(target);
  const writes = [];
  let ref,
    release,
    currentMain = target;
  const get = async (path, method = 'GET', body) => {
    const route = path.slice(releaseRepo.length);
    if (method !== 'GET') {
      writes.push([route, body]);
      if (route === 'git/refs')
        return (ref = { ref: body.ref, object: { sha: body.sha, type: 'commit' } });
      if (route === 'releases')
        return (release = { ...body, id: 2, html_url: 'https://example.test/release' });
      assert.fail(route);
    }
    if (route === 'releases/latest')
      return release ?? { id: 1, tag_name: 'v3.1.0', draft: false, prerelease: false };
    if (route === 'commits/main') return { sha: currentMain };
    if (route === 'compare/' + target + '...' + base + '?per_page=1')
      return { status: 'ahead', merge_base_commit: { sha: target } };
    if (route === 'git/ref/tags/' + tag || route === 'releases/tags/' + tag) {
      const value = route.startsWith('git') ? ref : release;
      if (!value) throw new GitHubFailure('github-404', 'other');
      return value;
    }
    if (route.startsWith('contents/CHANGELOG.md?ref='))
      return {
        encoding: 'base64',
        content: Buffer.from(
          '## [3.2.0]\n\n- 기능 [문서](docs/updates.md)\n\n## [3.1.0]\n',
        ).toString('base64'),
      };
    const result = main.row(route);
    assert(result, route);
    return result;
  };
  main.run.conclusion = 'failure';
  await assert.rejects(publishRelease(get, tag), /source-ci/);
  assert.deepEqual(writes, []);
  main.run.conclusion = 'success';
  ref = { ref: 'refs/tags/' + tag, object: { sha: old, type: 'commit' } };
  await assert.rejects(publishRelease(get, tag), /tag-conflict/);
  assert.deepEqual(writes, []);
  ref = undefined;
  assert.equal(await publishRelease(get, tag), 'https://example.test/release');
  assert.deepEqual(
    writes.map(([route]) => route),
    ['git/refs', 'releases'],
  );
  assert.equal(writes[0][1].sha, target);
  assert.equal(writes[1][1].make_latest, 'true');
  assert.match(writes[1][1].body, /blob\/v3\.2\.0\/docs\/updates\.md/);
  assert.match(writes[1][1].body, /compare\/v3\.1\.0\.\.\.v3\.2\.0/);
  currentMain = base;
  assert.equal(await publishRelease(get, tag), 'https://example.test/release');
  assert.equal(writes.length, 2);
});

function selfPinFixture(t) {
  const { root } = installed(t);
  mkdirSync(join(root, 'self'));
  writeFileSync(join(root, 'self/engine.sha'), old + '\n');
  const target = version;
  const releaseTag = 'v4.0.0';
  const f = releaseFixture(['v3.2.0', releaseTag], [old, target]);
  const main = protectedReleaseRun(target);
  const headRef = 'sync/self-release-' + target;
  const repository = { full_name: 'han41858/ai-dev-workflows' };
  const user = { login: 'han41858', type: 'User' };
  const writes = [];
  let latest = { ...f.rows[1], author: user };
  let proposal,
    mode = 'pending',
    modified = false,
    propagation = 'completed',
    propagationId = 2,
    propagationStartsBeforeMerge = false,
    treeRows = [];
  const read = async (url) => {
    assert(url.startsWith(releaseRepo), url);
    const route = url.slice(releaseRepo.length);
    if (route === 'releases/latest') return latest;
    if (route.startsWith('actions/workflows/sync.yml/runs?')) {
      const runs = propagation
        ? [
            {
              id: 94,
              event: 'workflow_dispatch',
              head_branch: 'main',
              head_repository: repository,
              display_title: '공통 변경 대조 · engine · auto · 릴리스 #' + propagationId,
              status: propagation,
            },
          ]
        : [];
      return { total_count: runs.length, workflow_runs: runs };
    }
    if (route === 'rules/branches/main')
      return [
        { type: 'pull_request' },
        {
          type: 'required_status_checks',
          parameters: {
            strict_required_status_checks_policy: true,
            required_status_checks: [{ context: '엔진 및 회귀 테스트' }],
          },
        },
      ];
    if (route === 'commits/main' && writes.some(([method]) => method === 'PUT'))
      return { sha: base };
    const row = main.row(route);
    if (row) return row;
    if (route.startsWith('pulls?state=open')) return proposal ? [proposal] : [];
    if (route === 'pulls/7') {
      if (propagationStartsBeforeMerge) propagation = 'in_progress';
      return proposal;
    }
    if (route.startsWith('git/matching-refs/')) return [];
    if (
      route === 'git/commits/' + target ||
      route === 'git/commits/' + sha ||
      route === 'git/commits/' + base
    )
      return { tree: { sha: tree } };
    if (route === 'compare/' + target + '...' + sha)
      return {
        status: 'ahead',
        total_commits: 1,
        files: [],
        commits: [
          {
            sha,
            author: user,
            committer: user,
            parents: [{ sha: target }],
            commit: { tree: { sha: tree }, message: proposal.title },
          },
        ],
      };
    if (route === 'git/trees/' + target + '?recursive=1')
      return {
        truncated: false,
        tree: [
          'self/engine.sha',
          '.github/workflows/ai-development.yml',
          '.github/workflows/ai-reconcile.yml',
          '.github/workflows/ai-compatibility.yml',
        ].map((path) => ({ path, mode: '100644', type: 'blob', sha: old })),
      };
    if (route === 'git/trees/' + tree + '?recursive=1')
      return {
        truncated: false,
        tree: modified ? [...treeRows, { ...treeRows[0], path: 'unrelated' }] : treeRows,
      };
    if (route.startsWith('pulls/7/reviews?')) return [];
    if (route.includes('/runs?per_page=')) return { workflow_runs: [] };
    if (route.includes('/runs?event=pull_request')) {
      const file = route.split('/workflows/')[1].split('/')[0];
      return {
        workflow_runs:
          mode === 'pending'
            ? []
            : [
                {
                  status: 'completed',
                  conclusion: mode,
                  head_sha: sha,
                  head_branch: headRef,
                  event: 'pull_request',
                  head_repository: repository,
                  path: '.github/workflows/' + file,
                  id: file === 'ci.yml' ? 92 : 93,
                  run_attempt: 1,
                },
              ],
      };
    }
    const jobs = /^actions\/runs\/(92|93)\/jobs/.exec(route);
    if (jobs) {
      const run = Number(jobs[1]);
      return {
        total_count: 1,
        jobs: [
          {
            head_sha: sha,
            run_id: run,
            run_attempt: 1,
            status: 'completed',
            conclusion: mode,
            name: run === 92 ? '엔진 및 회귀 테스트' : '자동 개발 호환성',
          },
        ],
      };
    }
    assert.fail(route);
  };
  const write = async (url, method, body) => {
    const route = url.slice(releaseRepo.length);
    writes.push([method, route, body]);
    if (route === 'git/trees') {
      treeRows = body.tree.map(({ path, mode, content }) => ({
        path,
        mode,
        type: 'blob',
        sha: createHash('sha1')
          .update('blob ' + Buffer.byteLength(content) + '\0')
          .update(content)
          .digest('hex'),
      }));
      return { sha: tree };
    }
    if (route === 'git/commits') return { sha };
    if (route === 'git/refs') return { ref: body.ref, object: { sha } };
    if (route === 'pulls')
      return (proposal = {
        ...body,
        number: 7,
        user,
        state: 'open',
        draft: false,
        head: { sha, ref: headRef, repo: repository },
        base: { sha: target, ref: 'main' },
        mergeable: true,
        mergeable_state: 'clean',
      });
    if (route === 'pulls/7/merge') return { merged: true, sha: base };
    assert.fail(route);
  };
  const run = (followup) =>
    updateSelfPin(
      {
        root,
        read,
        write,
        readRelease: f.read,
        actor: user.login,
        sleep: async () => undefined,
      },
      { base: target, tag: releaseTag, id: '2', followup },
    );
  return {
    writes,
    run,
    headRef,
    finish: (result) => (mode = result),
    modify: () => (modified = true),
    duringMerge: () => (propagationStartsBeforeMerge = true),
    propagation: (status, id = 2) => {
      propagation = status;
      propagationId = id;
    },
    supersede: () => (latest = { ...latest, id: 3 }),
  };
}

test('자기 개발 릴리스 PR 한 건만 생성하고 지연된 CI에서 동일 PR을 자동 머지한다', async (t) => {
  const f = selfPinFixture(t);
  assert.equal(await f.run(), 'pending-ci-or-development');
  assert.equal(f.writes.filter(([, route]) => route === 'pulls').length, 1);
  assert.equal(f.writes[0][2].tree.length, 4);
  assert(f.writes[0][2].tree.some((file) => file.path === 'self/engine.sha'));
  assert.equal(await f.run(), 'pending-ci-or-development');
  assert.equal(f.writes.length, 4);
  f.finish('success');
  assert.equal(await f.run({ ref: f.headRef, sha: old }), 'stale-ci-signal');
  assert.equal(f.writes.length, 4);
  assert.equal(await f.run({ ref: f.headRef, sha }), 'merged');
  assert.deepEqual(f.writes.at(-1), ['PUT', 'pulls/7/merge', { sha, merge_method: 'squash' }]);
});

test('자기 개발 갱신의 CI 실패, 외부 변경 및 오래된 릴리스는 자동 머지하지 않는다', async (t) => {
  const f = selfPinFixture(t);
  assert.equal(await f.run(), 'pending-ci-or-development');
  f.finish('failure');
  await assert.rejects(f.run({ ref: f.headRef, sha }), /ci-run/);
  f.finish('success');
  f.modify();
  await assert.rejects(f.run({ ref: f.headRef, sha }), /stale-proposal/);
  f.supersede();
  assert.equal(await f.run(), 'superseded-signal');
  assert.equal(f.writes.length, 4);
});

test('같은 릴리스의 제품 전파가 끝날 때까지 자기 개발 SHA 머지를 보류한다', async (t) => {
  const f = selfPinFixture(t);
  f.finish('success');
  f.propagation('completed', 1);
  assert.equal(await f.run(), 'pending-propagation');
  f.propagation('in_progress');
  assert.equal(await f.run({ ref: f.headRef, sha }), 'pending-propagation');
  assert.equal(f.writes.length, 4);
  f.propagation('completed');
  assert.equal(await f.run('activity'), 'merged');
  assert.deepEqual(f.writes.at(-1), ['PUT', 'pulls/7/merge', { sha, merge_method: 'squash' }]);
});

test('머지 직전에 새 전파가 시작되면 쓰기를 보류한다', async (t) => {
  const f = selfPinFixture(t);
  assert.equal(await f.run(), 'pending-ci-or-development');
  f.finish('success');
  f.duringMerge();
  await assert.rejects(f.run({ ref: f.headRef, sha }), /propagation-active/);
  assert.equal(f.writes.length, 4);
});

test('릴리스 자기 개발 신호는 보호된 main에서만 처리하고 CI 후속 호출은 고정 PR로 한정한다', () => {
  const event = parse(readFileSync('.github/workflows/sync-release.yml', 'utf8')).jobs['self-pin'];
  assert.match(event.if, /github\.actor == github\.repository_owner/);
  assert.match(event.steps[0].run, /ref:"main".*release_tag/);
  const work = parse(readFileSync('.github/workflows/self-release.yml', 'utf8'));
  assert.deepEqual(work.on.workflow_run.types, ['completed']);
  for (const name of ['공통 엔진과 지침 동기화', 'AI 자동 개발', 'AI 후속 작업 대조'])
    assert(work.on.workflow_run.workflows.includes(name));
  const sync = parse(readFileSync('.github/workflows/sync.yml', 'utf8'));
  assert.match(sync['run-name'], /format\(' · 릴리스 #\{0\}', inputs\.release_id\)/);
  assert.match(work.jobs.pin.if, /github\.ref_protected/);
  assert.match(work.jobs.pin.if, /github\.event\.workflow\.name\b/);
  assert.doesNotMatch(work.jobs.pin.if, /github\.event\.workflow_run\.name\b/);
  assert.match(
    work.jobs.pin.if,
    /startsWith\(github\.event\.workflow_run\.head_branch, 'sync\/self-release-'\)/,
  );
  assert.equal(
    work.jobs.pin.steps.find((step) => step.id === 'app').with.repositories,
    'ai-dev-workflows',
  );
});
