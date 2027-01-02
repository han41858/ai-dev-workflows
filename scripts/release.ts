import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { isSha, positive } from '../src/policy.ts';
import { GitHubFailure, failure } from './sync/diagnostics.ts';
import {
  api,
  engine,
  head,
  owner,
  prefix,
  verifyEngineCI,
  verifyMergedSources,
  type Api,
} from './sync/github.ts';
import { compareReleaseTags } from './sync/releases.ts';

const path = prefix(engine);
const tags = path + 'git/ref/tags/';
const releases = path + 'releases/';

export function releaseNotes(changelog: string, tag: string, previous: string) {
  assert(compareReleaseTags(tag, previous) > 0, 'release-order');
  const sections = changelog.split(/^## \[/m);
  const key = tag.slice(1) + ']';
  const matches = sections.filter((section) => section.split('\n', 1)[0].trim() === key);
  assert(matches.length === 1, 'release-notes');
  const notes = matches[0].slice(matches[0].indexOf('\n') + 1).trim();
  assert(notes && !notes.startsWith('['), 'release-notes');
  const repo = 'https://github.com/' + owner + '/' + engine;
  return (
    notes.replace(/\]\((docs\/[^)]+)\)/g, '](' + repo + '/blob/' + tag + '/$1)') +
    '\n\n[전체 변경 사항](' +
    repo +
    '/compare/' +
    previous +
    '...' +
    tag +
    ')'
  );
}

async function optional(get: Api, route: string) {
  try {
    return await get(route);
  } catch (error) {
    if (!(error instanceof GitHubFailure && error.code === 'github-404')) throw error;
  }
}

export async function publishRelease(get: Api, tag: string) {
  compareReleaseTags(tag, tag);
  const target = await head(get, engine, 'main');
  const refRoute = tags + tag;
  const releaseRoute = releases + 'tags/' + tag;
  const ref = 'refs/tags/' + tag;
  const currentTag = await optional(get, refRoute);
  const existing = await optional(get, releaseRoute);
  const latest = await get(releases + 'latest');
  assert(latest.draft === false && latest.prerelease === false, 'release-evidence');

  const atTarget = (row: any) =>
    row?.ref === ref && row.object?.type === 'commit' && row.object.sha === target;
  if (existing) {
    assert(
      currentTag?.ref === ref &&
        currentTag.object?.type === 'commit' &&
        isSha(currentTag.object.sha) &&
        existing.tag_name === tag &&
        existing.draft === false &&
        existing.prerelease === false &&
        positive(existing.id) &&
        existing.id === latest.id,
      'release-conflict',
    );
    const publishedSha = currentTag.object.sha;
    if (publishedSha !== target) {
      const diff = await get(path + 'compare/' + publishedSha + '...' + target + '?per_page=1');
      assert(
        diff.status === 'ahead' && diff.merge_base_commit?.sha === publishedSha,
        'tag-conflict',
      );
    }
    return existing.html_url as string;
  }
  if (currentTag) assert(atTarget(currentTag), 'tag-conflict');
  assert(compareReleaseTags(tag, latest.tag_name) > 0, 'release-order');

  const changelog = await get(path + 'contents/CHANGELOG.md?ref=' + target);
  assert(changelog.encoding === 'base64', 'release-notes');
  const notes = releaseNotes(
    Buffer.from(changelog.content, 'base64').toString('utf8'),
    tag,
    latest.tag_name,
  );
  await verifyMergedSources(get, {
    selection: 'engine',
    engine: { sha: target, changed: async () => false },
  });
  await verifyEngineCI(get, target, 'ci.yml', '엔진 및 회귀 테스트');

  const fresh = async () => {
    assert((await head(get, engine, 'main')) === target, 'source-changed');
    assert((await get(releases + 'latest')).id === latest.id, 'source-changed');
  };
  await fresh();
  if (!currentTag) {
    const created = await get(path + 'git/refs', 'POST', { ref, sha: target });
    assert(atTarget(created), 'tag-conflict');
  }
  await fresh();
  assert(atTarget(await get(refRoute)), 'tag-conflict');
  const release = await get(path + 'releases', 'POST', {
    tag_name: tag,
    target_commitish: target,
    name: tag,
    body: notes,
    draft: false,
    prerelease: false,
    make_latest: 'true',
  });
  assert(
    positive(release.id) &&
      release.tag_name === tag &&
      release.draft === false &&
      release.prerelease === false,
    'release-conflict',
  );
  const published = await get(releases + 'latest');
  assert(published.id === release.id && published.tag_name === tag, 'release-conflict');
  assert(atTarget(await get(refRoute)), 'tag-conflict');
  return published.html_url as string;
}

if (import.meta.main) {
  try {
    assert(process.argv.length === 3 && process.env.GITHUB_ACTIONS !== 'true', 'release-operator');
    const tag = process.argv[2];
    compareReleaseTags(tag, tag);
    const token = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const get = api(token, true);
    const user = await get('user');
    assert(user.login === owner && user.type === 'User', 'unexpected-actor');
    console.log(await publishRelease(get, tag));
  } catch (error) {
    console.error('릴리스 보류 · ' + failure(error).code);
    process.exitCode = 1;
  }
}
