import { has, type Json } from './github/client.ts';
import { verifiedDeployment } from './verified-deployment.ts';
import { positive, requireThat } from './policy.ts';
import type { Session } from './session.ts';

function publisherBot(author: Json | undefined, actions: boolean) {
  if (actions)
    return (
      author?.id === 41898282 && author.login === 'github-actions[bot]' && author.type === 'Bot'
    );
  return author?.id === 35613825 && author.login === 'vercel[bot]' && author.type === 'Bot';
}

function vercelHost(host: string, { project, scope }: { project: string; scope: string }) {
  // Only the generated deployment ID varies. Branch aliases can move to another HEAD.
  const build = host.slice(project.length + 1, -`-${scope}.vercel.app`.length);
  return /^[a-z0-9]{9}$/.test(build) && host === `${project}-${build}-${scope}.vercel.app`;
}

// Consume GitHub metadata only. No candidate files, artifact downloads or outbound requests to preview URLs.
export async function result(ctx: Pick<Session, 'repo' | 'config' | 's'>) {
  const { repo, config: c, s } = ctx;
  const p = c.preview;
  requireThat(
    p && s.head && s.pullNumber,
    'preview_config',
    '현재 HEAD의 프리뷰 제공 방법을 설정하세요.',
  );
  if ('artifact' in p) {
    const run = await repo.ciRun(c, s.head, s.pullNumber);
    if (!run || run.conclusion !== 'success' || !positive(run.id)) return;
    const artifacts = await repo.list('/actions/runs/' + run.id + '/artifacts', 'artifacts');
    const matches = artifacts.filter(
      (a) =>
        a.name === p.artifact &&
        positive(a.id) &&
        !a.expired &&
        Date.parse(a.expires_at) > Date.now() &&
        (!a.workflow_run || (a.workflow_run.head_sha === s.head && a.workflow_run.id === run.id)),
    );
    if (matches.length === 1)
      return {
        identity: 'artifact:' + matches[0].id,
        url:
          'https://github.com/' +
          s.repo +
          '/actions/runs/' +
          run.id +
          '/artifacts/' +
          matches[0].id,
      };
  } else {
    const deployments = await repo.list(
      '/deployments?sha=' + s.head + '&environment=' + encodeURIComponent(p.environment),
    );
    const d = deployments.find(
      (v) => v.sha === s.head && v.environment === p.environment && positive(v.id),
    );
    const publisher = 'vercel' in p ? p.vercel.publisher : undefined;
    if (!d || ('vercel' in p && !publisherBot(d.creator, !!publisher))) return;
    const [status] = await repo.list('/deployments/' + d.id + '/statuses');
    if (status?.state !== 'success' || !status.environment_url) return;
    if ('vercel' in p && !publisherBot(status.creator, !!publisher)) return;
    const u = new URL(status.environment_url);
    requireThat(
      u.protocol === 'https:' &&
        !u.username &&
        !u.password &&
        !u.port &&
        !u.search &&
        !u.hash &&
        ('vercel' in p
          ? vercelHost(u.hostname, p.vercel)
          : u.hostname === p.host || u.hostname.endsWith('.' + p.host)),
      'preview_host',
      '배포 URL과 허용 호스트를 확인하세요.',
    );
    let identity = 'deployment:' + d.id;
    if (publisher) {
      const verified = await verifiedDeployment(ctx, publisher, d, status, u);
      if (!verified) return;
      identity += ':' + verified;
    }
    return {
      identity,
      url: u.href.replaceAll(')', '%29').replaceAll('(', '%28'),
    };
  }
}

// A review belongs to one published artifact and one HEAD, even after a base refresh.
export async function previewReady(ctx: Session, issue: Json) {
  const { s, repo } = ctx;
  const events = await repo.list('/issues/' + s.issue + '/events');
  const last = (name: string) =>
    events.findLast((e) => e.label?.name === name && ['labeled', 'unlabeled'].includes(e.event));
  const manual = last('ai:manual-merge');
  if (!has(issue, 'ai:manual-merge') && manual)
    requireThat(
      manual.event === 'unlabeled' &&
        manual.actor?.login &&
        (await repo.writer(manual.actor.login)),
      'manual_release',
      '쓰기 권한자의 수동 머지 보류 해제를 확인하세요.',
    );
  const request = events.findLast((e) => e.label?.name === 'preview' && e.event === 'labeled');
  const active = has(issue, 'preview');
  if (!s.preview && !active && !request) return true;
  const head = s.head!;
  const item = await result(ctx);
  const url = item?.url;
  const old = s.preview;
  if (!old || old.head !== head || old.url !== url || old.identity !== item?.identity) {
    s.preview = {
      head,
      identity: item?.identity,
      url,
      published: url ? new Date().toISOString() : undefined,
    };
    return false;
  }
  if (!url || !old.published || active) return false;
  const release = last('preview');
  if (
    !request ||
    release?.event !== 'unlabeled' ||
    !positive(release.id) ||
    !release.actor?.login ||
    !(Date.parse(release.created_at) > Date.parse(old.published)) ||
    !(await repo.writer(release.actor.login))
  )
    return false;
  old.confirmed = release.id;
  return true;
}
