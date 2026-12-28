import { run } from './v2-pipeline.ts';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allowed, parsePolicy } from '../src/policy.ts';
import { planFor } from './v2-session.ts';
import { references } from '../src/dependencies.ts';
import { GitHub } from '../src/github/client.ts';

import { project, readConfig } from './fixtures.mjs';
import { edit, validate, explorer } from '../src/workspace.ts';
import { Development } from '../src/development.ts';
const raw = JSON.parse(readConfig('automatic'));
const config = {
  ...raw,
  dependencies: { body: true, githubCompletion: true, previousBases: ['dev'] },
};
const key = 'a'.repeat(32),
  merged = '1'.repeat(40),
  tip = '2'.repeat(40);
const record = {
  version: 1,
  issue: 5,
  status: 'completed',
  pr: 6,
  common: { issue: 5, status: 'completed', pullNumber: 6 },
};
function fixture(body = '선행 이슈: #5') {
  const issue = { number: 9, body, repository_url: 'local', labels: [] };
  const old = {
    ...issue,
    number: 5,
    body: '',
    state: 'closed',
    state_reason: 'completed',
    node_id: 'I_5',
  };
  const pr = {
    number: 6,
    base: { ref: 'main', repo: { full_name: config.repository } },
    state: 'closed',
    merged: true,
    merge_commit_sha: merged,
  };
  const links = [{ number: 6, repository: { nameWithOwner: config.repository } }];
  const native = [];
  const compare = { status: 'ahead', merge_base_commit: { sha: merged } };
  const comments = [];
  const api = new GitHub(config.repository, 'test', async (url, opts) => {
    assert.equal(url, 'https://api.github.com/graphql');
    assert.equal(JSON.parse(opts.body).variables.id, old.node_id);
    return Response.json({
      data: {
        node: {
          closedByPullRequestsReferences: { nodes: links, pageInfo: { hasNextPage: false } },
        },
      },
    });
  });
  api.head = async () => tip;
  api.call = async (p) => {
    if (p.endsWith('/parent')) return null;
    if (p === '/issues/5') return old;
    if (p === '/pulls/6') return pr;
    if (p === '/compare/' + merged + '...' + tip + '?per_page=1') return compare;
    assert.fail(p);
  };
  api.list = async (p) =>
    p === '/issues/9/dependencies/blocked_by' ? native : p === '/issues/5/comments' ? comments : [];
  const state = { issue: 9 };
  const run = (c = config) => planFor(api, c, key, state, issue);
  const mark = (data) =>
    comments.push({
      id: 1,
      user: { login: 'github-actions[bot]' },
      body:
        '<!-- automatic-ai-state:' + Buffer.from(JSON.stringify(data)).toString('base64') + ' -->',
    });
  return { issue, old, pr, links, native, compare, run, state, mark, api };
}
test('기존 완료 이슈는 실제 종료 PR과 이력으로만 확인하며 상태 복원에 사용하지 않는다', async () => {
  const f = fixture();
  assert.ok((await f.run()).ready);

  f.links.pop();
  assert.equal((await f.run()).ready, false);
});
test('유효하지 않은 엔진 기록을 GitHub 완료 근거로 우회하지 않는다', async () => {
  const f = fixture();
  f.mark({ ...record, engine: { version: 1 }, signature: 'invalid' });
  await assert.rejects(f.run(), { code: 'state_incompatible' });
});
test('본문·네이티브 관계를 모두 검사하고 선행 PR 변경과 순환을 차단한다', async () => {
  const f = fixture('선행 PR: #6\n선행 PR: #6');
  f.native.push(f.old);
  const plan = await f.run();
  assert.ok(plan.ready);
  f.old.state_reason = 'not_planned';
  assert.equal((await f.run()).ready, false);
  f.old.state_reason = 'completed';
  f.old.body = '선행 이슈: #9';
  await assert.rejects(f.run(), { code: 'dependency_cycle' });
  f.old.body = '';
  f.state.plan = plan.plan;
  f.issue.body = '';
  await assert.rejects(f.run(), { code: 'sequence_changed' });
});
test('본문 해석과 GitHub 완료 인정은 선택 사항이며 잘못된 선언은 차단한다', async () => {
  for (const body of [
    '선행 이슈 #1',
    '선행 PR: #9',
    '선행 이슈: 다른곳#2',
    '선행 PR: #1 #2',
    '선행 이슈: #0',
  ]) {
    const f = fixture(body);
    assert.ok((await f.run(raw)).ready);
    await assert.rejects(f.run(), { code: 'dependency_reference' });
  }
  assert.equal((await fixture().run({ ...raw, dependencies: { body: true } })).ready, false);
});
test('목록·인용·강조가 붙은 선행 선언도 같은 선언으로 해석하고 조용히 무시하지 않는다', () => {
  const parse = (body) => {
    const found = references({ number: 99, body });
    return { issues: [...found.issues], pulls: [...found.pulls] };
  };
  for (const body of [
    '선행 이슈: #12',
    '- 선행 이슈: #12',
    '* 선행 이슈: #12',
    '1. 선행 이슈: #12',
    '- [ ] 선행 이슈: #12',
    '> - 선행 이슈: #12',
    '**선행 이슈**: #12',
    '**선행 이슈: #12**',
    '- **선행 이슈:** #12',
    '`선행 이슈: #12`',
    '  - 선행 이슈: #12\r',
    '## 선행 이슈\n\n- 선행 이슈: #12',
    '__선행 이슈__: #12',
    '선행 이슈: **#12**',
    '## 선행 이슈\n- 선행 이슈: #12\n\n## 배경\n- #13 참고\n#14',
  ])
    assert.deepEqual(parse(body), { issues: [12], pulls: [] }, body);
  assert.deepEqual(parse('## 선행 이슈\n- 선행 이슈: #11\n## 선행 PR\n- 선행 PR: #12'), {
    issues: [11],
    pulls: [12],
  });
  assert.deepEqual(parse('+ 선행 PR: #15\n- 선행 이슈: #12'), { issues: [12], pulls: [15] });
  for (const body of [
    '- 선행 이슈 #12',
    '- 선행 이슈: #12, #13',
    '**선행 이슈**: 없음',
    '## 선행 이슈\n#12',
    '## 선행 PR\n없음',
    '- 선행 이슈: #99',
    // Each section is checked on its own, so a valid declaration elsewhere does not excuse it.
    '선행 이슈: #11\n## 선행 PR\n- #12',
    '## 선행 이슈\n- 선행 이슈: #11\n## 선행 PR\n없음',
    '## 선행 이슈\n- 선행 이슈: #11\n- #13',
    '선행 이슈: #12\n## 선행 이슈',
    // Emphasis is removed around words only. Inside a number it makes the reference invalid.
    '선행 이슈: #1_2',
    '- 선행 이슈: #1*2',
    // A run of several markers is one unit and is never split to join two numbers.
    '선행 이슈: #1**2',
    '선행 PR: #1__2',
    '선행 이슈: #12**34**',
    '선행 이슈: #1`~2',
    '선행**이슈: #12',
  ])
    assert.throws(() => parse(body), { code: 'dependency_reference' }, body);
  for (const body of [
    '선행 이슈가 끝나면 시작합니다',
    '- 이 작업은 선행 이슈: #12 뒤에 합니다',
    '<!-- 선행 이슈: #12 -->',
    '- 선행 작업: #12',
    '#12',
  ])
    assert.deepEqual(parse(body), { issues: [], pulls: [] }, body);
});
// Issue #122. Synthetic bodies only. A table row is [body, issues, pulls]; a string must halt.
const quote = (depth, text) => '> '.repeat(depth) + text;
const declarations = {
  '설명 문장과 완전히 지운 선언은 등록하지 않고 불명확한 줄은 중단한다': [
    ['선행 이슈 확인 후 진행합니다'],
    ['- 선행 이슈 확인 후 진행합니다.\r'],
    ['**선행 PR** 머지를 기다려 주세요.'],
    ['선행 이슈 확인 후 진행합니다.\n선행 이슈: #12', [12]],
    ['선행 이슈/PR을 확인합니다'],
    ['~~선행 이슈: #3~~'],
    ['- [ ] ~~선행 이슈: #3~~\r'],
    ['~선행 PR: #3~'],
    ['**~~선행 이슈: #3~~**'],
    ['~~**선행 이슈**: #3~~'],
    ['~~선행 이슈 #3~~'],
    ['> ~~선행 이슈: #3~~\n선행 이슈: #4', [4]],
    ['## 선행 이슈\n- ~~선행 이슈: #3~~\n- ~~#5~~\n- 선행 이슈: #4', [4]],
    ['## ~~선행 이슈~~\n- ~~선행 이슈: #3~~'],
    // No sentence, or one that may name a predecessor, stays ambiguous.
    '선행 이슈',
    '선행 이슈 없음',
    '선행 이슈 로그인 화면 개편',
    '선행 이슈 로그인 화면 개편 필요',
    '선행 이슈 로그인 화면 개편입니다',
    '선행 이슈 12번 확인 후 진행합니다',
    '선행 이슈 #12 확인 후 진행합니다',
    '선행 이슈 확인 후 진행합니다: #12',
    '선행 이슈 https://example.com/o/r/issues/12 확인 후 진행합니다',
    '선행 이슈 확인 후 진행합니다.\n\n- #12',
    // References listed under such a sentence stay ambiguous, however they are described.
    ...[
      '- #12 (로그인)',
      '- #12, #13.',
      '- [#12](https://example.com/o/r/issues/12)',
      '- [로그인](https://example.com/o/r/pull/12)',
      '- https://example.com/o/r/issues/12',
      '로그인(#12)이 먼저 끝나야 합니다.',
      '1. 로그인 기능 #12',
      '- [ ] 로그인 #12을 완료한다',
      '#12 로그인',
      '(#12)',
      '로그인 #12',
      '| #12 | 로그인 |',
      '> - #12 (로그인)',
      '대상은 아래와 같습니다.\n\n- #12 (로그인)',
      '선행 이슈: #11\n- #12 (로그인)',
      '> ## 배경\n\n- #12 (로그인)',
    ].map((next) => '선행 이슈 완료 후 시작합니다.\n' + next),
    '## 선행 이슈\n- 선행 이슈: #11\n- #12 (로그인)',
    // A line that starts with the label and names a reference must be a declaration.
    ...[
      '선행 이슈들: #12 (로그인)',
      '선행 이슈들: [#12](https://example.com/o/r/issues/12)',
      '선행 이슈들: [로그인](https://example.com/o/r/issues/12)',
      '선행 이슈들 #12 (로그인)',
      '선행 PR들: https://example.com/o/r/pull/12 (로그인)',
      '선행 이슈는 #12입니다',
      '선행 이슈는 로그인(#12)입니다.',
      '[선행 이슈: #12](https://example.com/o/r/issues/12)',
      '| 선행 이슈 | #12 |',
      '선행 이슈들: 12',
      '선행 이슈들: 로그인 화면 개편',
    ].flatMap((line) => [line, '## 선행 이슈\n- 선행 이슈: #11\n- ' + line]),
    ['## 선행 이슈\n<!-- 예: 선행 이슈: #12 -->\n- 선행 이슈: #11', [11]],
    ['선행 이슈 완료 후 시작합니다.\n<!-- 선행 이슈: #12 -->\n선행 이슈: #11', [11]],
    '## 선행 이슈\n- 선행 이슈: #11\n<!-- 참고 --> #12',
    '## 선행 이슈\n<!-- 선행 이슈: #12 -->',
    // A quoted sentence also lasts until the next heading outside the quote.
    '> 선행 이슈 확인 후 진행합니다.\n\n- #14 (참고)',
    ['> 선행 이슈 확인 후 진행합니다.\n\n## 참고\n- #14 (참고)'],
    ['선행 이슈들을 먼저 확인합니다.\n선행 이슈: #11', [11]],
    '## 선행 이슈\n- 선행 이슈: #11\n로그인(#12)이 먼저 끝나야 합니다.',
    ['## 선행 이슈\n- 선행 이슈: #11\n선행 이슈가 끝나면 시작합니다.', [11]],
    ['선행 이슈 완료 후 시작합니다.\n- 로그인 화면 개선\n## 배경\n로그인은 #5를 참고하세요.'],
    ['선행 이슈 완료 후 시작합니다.\n- 선행 이슈: #11\n- 선행 PR: #12', [11], [12]],
    ['선행 이슈 완료 후 시작합니다.\n## 작업\n- #12 (로그인)'],
    ['## 선행 이슈\n- 선행 이슈: #11\n\n## 배경\n- #12 (로그인)', [11]],
    '## 선행 이슈 확인 후 진행합니다',
    '## 선행 이슈\n선행 이슈 확인 후 진행합니다',
    // Only a line struck as a whole is withdrawn.
    '## 선행 이슈\n- ~~선행 이슈: #3~~',
    '## ~~선행 이슈~~\n- #5',
    '선행 이슈: ~~#3~~',
    '~~선행 이슈~~: #3',
    '~~선행 이슈: #3',
    '선행 이슈: #3~~',
    '~~ 선행 이슈: #3 ~~',
    '`~~선행 이슈: #3~~`',
    '~~선행 이슈: #3~~ #4',
    '~~선행 이슈: #3~~ 선행 이슈: #4',
    '~~선행 이슈: #3\n선행 이슈: #4~~',
  ],
  '깊은 인용과 인용된 제목은 같은 인용 단계의 구간으로 해석한다': [
    [quote(8, '선행 이슈: #12'), [12]],
    [quote(9, '선행 이슈: #12'), [12]],
    [quote(40, '- **선행 이슈**: #12'), [12]],
    ['>'.repeat(60_000) + '선행 이슈: #12', [12]],
    ['> ## 선행 이슈\r\n> - 선행 이슈: #12\r\n', [12]],
    [quote(9, '## 선행 PR\n') + quote(9, '- 선행 PR: #12'), [], [12]],
    ['> ## 선행 이슈\n\n> - 선행 이슈: #12', [12]],
    ['> ## 선행 이슈\n> - 선행 이슈: #12\n>\n> ## 배경\n> - #14', [12]],
    ['> ## 선행 이슈\n> - 선행 이슈: #12\n\n다음 설명\n- #14', [12]],
    ['## 선행 이슈\n- 선행 이슈: #12\n> ## 배경\n> #14', [12]],
    ['## 선행 이슈\n> ## 배경\n- 선행 이슈: #12', [12]],
    ['## 선행 이슈\n> - 선행 이슈: #12', [12]],
    quote(9, '선행 이슈 #12'),
    quote(9, '## 선행 이슈\n') + quote(9, '- #12'),
    '> ## 선행 이슈\n> - #12',
    '> ## 선행 이슈\n> 없음',
    '> ## 선행 이슈\n선행 이슈: #12',
    '## 선행 이슈\n- 선행 이슈: #12\n> ## 배경\n> 설명\n\n- #14',
    '## 선행 이슈\n> ## 선행 PR\n> - 선행 PR: #12',
    '> ## 선행 이슈\n> - 선행 이슈: #11\n> ## 선행 PR\n> 없음',
  ],
  '잘못된 구분자와 짝이 없는 밑줄은 중단하고 짝이 맞는 강조는 유지한다': [
    ['_선행 이슈: #12_', [12]],
    ['__선행 이슈: #12__', [12]],
    ['**_선행 이슈: #12_**', [12]],
    ['_**선행 이슈**: #12_', [12]],
    ['선행 이슈: _#12_', [12]],
    ['- _선행 이슈:_ __#12__', [12]],
    ['선행 이슈 : #12', [12]],
    '선행 이슈: #12_',
    '선행 이슈: #12__',
    '선행 이슈: #12 _',
    '**선행 이슈: #12_**',
    '_선행 이슈_: #12_',
    '_선행 이슈: #12__',
    '_선행 이슈: #1_2_',
    '선행 이슈: #1_2_3',
    '## 선행 이슈\n- 선행 이슈: #11\n- #12_',
    ...[';', '；', '：', '-', ' - ', '–', '=', '->', '→', ',', '.', '|', '::', '\\:'].map(
      (separator) => '선행 이슈' + separator + ' #12',
    ),
    '선행 이슈;12',
    '선행 이슈12',
    '선행이슈;#12',
    '선행 이슈(#12)',
    '선행 PR- https://example.com/o/r/pull/12',
    '선행 이슈들: #12',
    '선행 이슈#다른곳',
  ],
};
for (const [name, rows] of Object.entries(declarations))
  test(name, () => {
    for (const row of rows) {
      const [body, issues = [], pulls = []] = typeof row === 'string' ? [row] : row;
      const parse = () => references({ number: 99, body });
      const label = JSON.stringify(body.slice(0, 80));
      if (typeof row === 'string') assert.throws(parse, { code: 'dependency_reference' }, label);
      else assert.deepEqual(parse(), { issues: new Set(issues), pulls: new Set(pulls) }, label);
    }
  });
test('수동 PR과 이슈의 종료 PR 모두 실제 머지·기본 브랜치 포함·대상 저장소를 검사한다', async () => {
  for (const body of ['선행 PR: #6', '선행 이슈: #5']) {
    const f = fixture(body);
    f.pr.base.ref = 'dev';
    assert.ok((await f.run()).ready);
    f.pr.base.ref = 'other';
    assert.equal((await f.run()).ready, false);
    f.pr.base.ref = 'main';
    f.pr.merged = false;
    assert.equal((await f.run()).ready, false);
    f.pr.merged = true;
    f.compare.status = 'diverged';
    assert.equal((await f.run()).ready, false);
    f.compare.status = 'ahead';
    f.pr.base.repo.full_name = 'other/repo';
    assert.equal((await f.run()).ready, false);
  }
});
const edits = {
  extensions: ['.md', '.ts', '.tsx', '.css'],
  extraFiles: ['tests/rules.mjs'],
  excludeHidden: true,
  excludePatterns: ['*.config', '*.config.*'],
  strictNames: true,
  maxPathLength: 250,
};
const c = parsePolicy(JSON.stringify({ ...config, allow: ['tests/', 'src/', 'README.md'], edits }));
test('편집 예외는 확장자에만 적용하고 경로·숨김·설정·보호 제한을 유지한다', () => {
  for (const p of [
    'tests/rules.mjs',
    'src/문서.md',
    'README.md',
    'tests/a.ts',
    'src/a.tsx',
    'src/a.css',
  ])
    assert.ok(allowed(p, c), p);
  for (const p of [
    'tests/a.json',
    'tests/b.mjs',
    'tests/.a/b.ts',
    'tests/.foo.ts',
    'src/a.CONFIG.ts',
    'src/a.config/b.ts',
    'src/a b.ts',
    'src/' + 'a'.repeat(250) + '.ts',
    'src/internal/a.ts',
    'docs/a.md',
  ])
    assert.equal(allowed(p, c), false, p);
  assert.equal(allowed('tests/rules.mjs', { ...c, protect: ['tests/'] }), false);
  assert.throws(() => edit('', [{ path: 'tests/a.json', before: null, after: '{}' }], c), {
    code: 'protected_path',
  });
  assert.throws(() => validate('', new Map([['tests/a.json', null]]), c), {
    code: 'protected_path',
  });
});
test('파일명 편집 제한은 도우미 조회를 막지 않고 기존 보호 범위는 유지한다', (t) => {
  const { local } = project(t, 'automatic');
  const policy = {
    ...raw,
    protect: ['src/private.ts'],
    edits: { patterns: { 'src/': ['*.spec.ts'] }, excludePatterns: ['*.config.ts'] },
  };
  for (const name of ['helper.ts', 'private.ts', 'a.config.ts'])
    writeFileSync(join(local.dir, 'src', name), 'fixture');
  const inspect = explorer(local.dir, policy, '');
  assert.match(inspect('read_file', { path: 'src/helper.ts', line: 1 }), /fixture/);
  for (const name of ['private.ts', 'a.config.ts'])
    assert.doesNotMatch(inspect('read_file', { path: 'src/' + name, line: 1 }), /fixture/);
  assert.equal(allowed('src/helper.ts', policy), false);
  assert.equal(allowed('src/a.spec.TS', policy), false);
});
test('기존 파일 한정과 경로별 패턴은 전체 허용 범위를 좁힌다', (t) => {
  const { local } = project(t, 'automatic');
  const policy = parsePolicy(
    JSON.stringify({
      ...raw,
      allow: ['src/', 'spec/'],
      edits: { existingOnly: ['src/', 'spec/'], patterns: { 'spec/': ['*.spec.ts'] } },
    }),
  );
  assert.ok(allowed('spec/a.spec.ts', policy));
  for (const path of ['spec/helpers.ts', 'spec/sub/a.spec.ts'])
    assert.equal(allowed(path, policy), false);
  const path = 'src/sum.mjs';
  const before = readFileSync(join(local.dir, path), 'utf8');
  assert.ok(edit(local.dir, [{ path, before, after: 'new' }], policy));
  for (const change of [
    { path, before, after: null },
    { path: 'spec/new.spec.ts', before: null, after: 'new' },
  ]) {
    assert.throws(() => edit(local.dir, [change], policy), { code: 'existing_only' });
    assert.throws(() => validate(local.dir, new Map([[change.path, change.after]]), policy), {
      code: 'existing_only',
    });
  }
});
test('기존 파일에 한정한 편집은 실제 Git 게시와 기준 갱신 후에도 허용한다', async (t) => {
  const { rt, hooks, local } = project(t, 'automatic');
  rt.config.edits = { existingOnly: ['src/'], patterns: { 'src/': ['*.mjs'] } };
  const original = await run(rt, 'develop', hooks);
  assert.equal(original.status, 'waiting_merge');
  local.advance();
  const next = await run(rt, 'complete', hooks);
  assert.equal(next.status, 'waiting_ci');
  assert.notEqual(original.head, next.head);
  assert.equal(next.validated, next.reviewed);
});

test('게시 대상 트리의 기존 파일 삭제, 생성, 실행 권한 변경을 차단한다', async () => {
  for (const modes of [
    ['100644', ''],
    ['', '100644'],
    ['100644', '100755'],
  ]) {
    const work = {
      git(args) {
        return args[0] === 'diff' ? 'src/a.ts\0' : modes.shift();
      },
    };
    const config = { ...c, edits: { existingOnly: ['src/'] } };
    await assert.rejects(
      Development.prototype.publish.call(
        { work, ctx: { config, s: {} } },
        'tree',
        [],
        'base',
        'update',
      ),
      { code: 'existing_only' },
    );
  }
});
test('게시 직전 삭제·이름 변경의 양쪽 경로를 검사한다', async () => {
  const work = {
    git(args) {
      assert.ok(args.includes('--no-renames'));
      return 'tests/a.json\0src/a.ts\0';
    },
  };
  await assert.rejects(
    Development.prototype.publish.call(
      { work, ctx: { config: c, s: {} } },
      'tree',
      [],
      'base',
      'message',
    ),
    { code: 'protected_path' },
  );
});

test('순차 선행 작업과 본문 PR이 동시에 준비돼야 하며 뒤에 있는 형제를 참조하지 못한다', async () => {
  const f = fixture('선행 PR: #6');
  const parent = { ...f.issue, number: 1, state: 'open', labels: [{ name: 'ai:sequential' }] };
  const call = f.api.call,
    list = f.api.list;
  f.api.call = async (p) => (p === '/issues/9/parent' ? parent : call(p));
  f.api.writer = async () => true;
  f.api.list = async (p) =>
    p === '/issues/1/events'
      ? [{ event: 'labeled', id: 1, actor: { login: 'user' }, label: parent.labels[0] }]
      : p === '/issues/1/sub_issues'
        ? [f.old, f.issue, { ...f.issue, number: 10 }]
        : list(p);
  assert.ok((await f.run()).ready);
  f.old.state = 'open';
  assert.equal((await f.run()).ready, false);
  f.issue.body = '선행 이슈: #10';
  await assert.rejects(f.run(), { code: 'dependency_order' });
});

test('잘못된 옵션은 무시하지 않고 설정 오류로 처리한다', () => {
  for (const dependencies of [
    { body: 'true' },
    { githubCompletion: 1 },
    { previousBases: ['*'] },
    { unknown: true },
  ]) {
    assert.throws(() => parsePolicy(JSON.stringify({ ...raw, dependencies })), {
      code: 'dependency_config',
    });
  }
  for (const edits of [
    { existingOnly: ['src'] },
    { existingOnly: ['../'] },
    { patterns: { 'test/': ['*.ts'], 'test/sub/': ['*.ts'] } },
    { patterns: { 'test/': ['**.ts'] } },
    { patterns: { 'test/': ['sub/*.ts'] } },
    { extensions: [] },
    { extensions: ['ts'] },
    { extraFiles: ['src/one'] },
    { excludePatterns: ['**'] },
    { maxPathLength: -1 },
    { excludeHidden: 'false' },
  ]) {
    assert.throws(() => parsePolicy(JSON.stringify({ ...raw, edits })), { code: 'edit_config' });
  }
});

test('포맷 단계가 기존 JSON을 수정해도 후보를 거부한다', (t) => {
  const { local } = project(t, 'automatic');
  const path = join(local.dir, 'src', 'settings.json');
  writeFileSync(path, '{}');
  assert.throws(
    () =>
      validate(local.dir, new Map([['src/file.ts', 'export {}']]), c, (dir) => {
        writeFileSync(join(dir, 'src', 'settings.json'), '[]');
        return { ok: true };
      }),
    { code: 'format_scope' },
  );
  assert.equal(readFileSync(path, 'utf8'), '{}');
});

test('선행 PR이 열려 있으면 모델을 호출하지 않고, 완료 증거가 사라지면 머지하지 않는다', async (t) => {
  const { rt, hooks, local } = project(t, 'automatic');
  hooks.runner = () => ({ ok: true });
  rt.config.dependencies = { body: true };
  local.issue.body = '선행 PR: #6';
  const call = rt.repo.call;
  let ready = false;
  rt.repo.call = async (p, ...args) =>
    p === '/pulls/6'
      ? {
          number: 6,
          state: ready ? 'closed' : 'open',
          merged: ready,
          base: { ref: raw.base, repo: { full_name: raw.repository } },
          merge_commit_sha: local.git('rev-parse', raw.base),
        }
      : call(p, ...args);
  assert.equal((await run(rt, 'develop', hooks)).status, 'waiting_dependency');
  assert.equal(local.modelCalls, 0);
  ready = true;
  await run(rt, 'develop', hooks);
  assert.equal(local.prCount, 1);
  ready = false;
  const state = await run(rt, 'complete', hooks);
  assert.equal(state.status, 'waiting_dependency');
  assert.equal(local.mergeCount, 0);
});

test('독립 하위 실행은 기존 순차 계획을 우회할 수 없다', async () => {
  const f = fixture('');
  f.api.call = async () => ({
    number: 2,
    state: 'open',
    repository_url: 'local',
    labels: [{ name: 'ai:tracking-only' }],
  });
  assert.ok((await f.run()).ready);
  f.state.parentOrder = 'previous';
  await assert.rejects(f.run(), { code: 'sequence_changed' });
});

test('검증 누락과 다른 기준 또는 HEAD의 검증은 리뷰 요청 전에 차단한다', async () => {
  for (const validated of [undefined, 'base:other', 'other:head']) {
    const ctx = { s: { base: 'base', head: 'head', validated } };
    await assert.rejects(Development.prototype.review.call({ ctx }), {
      code: 'missing_validation',
    });
  }
});

test('독립 실행 도중 순차 라벨을 잘못 적용해도 원래 계획으로만 복귀한다', async () => {
  const f = fixture('');
  const parent = { number: 1, repository_url: 'local', state: 'open', labels: [] };
  const events = [];
  f.api.call = async () => parent;
  f.api.list = async (path) => (path === '/issues/1/events' ? events : []);
  f.state.plan = (await f.run()).plan;
  parent.labels = [{ name: 'ai:sequential' }];
  await assert.rejects(f.run(), { code: 'sequence_changed' });
  parent.labels = [];
  events.push({ event: 'unlabeled', label: { name: 'ai:sequential' } });
  assert.ok((await f.run()).ready);
  delete f.state.plan;
  await assert.rejects(f.run(), { code: 'sequence_changed' });
});
