import type { Json } from './github/client.ts';
import { hash, isSha, positive, publisherEvents, type PreviewPublisher } from './policy.ts';
import type { Session } from './session.ts';

// A status link is only a locator. Never fetch the supplied URL or trust a bot name alone.
export async function verifiedDeployment(
  { repo, config, s }: Pick<Session, 'repo' | 'config' | 's'>,
  publisher: PreviewPublisher,
  d: Json,
  status: Json,
  url: URL,
) {
  if (
    d.production_environment !== false ||
    status.environment !== d.environment ||
    !positive(status.id) ||
    status.environment_url !== url.origin ||
    typeof status.log_url !== 'string'
  )
    return;
  const prefix = 'https://github.com/' + config.repository + '/actions/runs/';
  const id = Number(status.log_url.slice(prefix.length));
  if (!positive(id) || status.log_url !== prefix + id) return;
  const path = '/actions/runs/' + id;
  const run = await repo.call(path, 'GET', undefined, true);
  // These events use the default branch workflow. Its SHA differs from the candidate HEAD.
  if (
    !run ||
    run.id !== id ||
    !positive(run.run_attempt) ||
    run.status !== 'completed' ||
    run.conclusion !== 'success' ||
    !publisherEvents.includes(run.event) ||
    run.path !== '.github/workflows/' + publisher.workflow ||
    run.head_branch !== config.base ||
    !isSha(run.head_sha) ||
    run.repository?.full_name !== config.repository ||
    !positive(run.repository.id) ||
    run.head_repository?.full_name !== config.repository ||
    run.head_repository.id !== run.repository.id
  )
    return;
  const artifacts = await repo.list(path + '/artifacts', 'artifacts');
  // The trusted run commits to the exact verification record in the artifact name.
  // Reading metadata avoids downloading and unpacking a workflow-supplied archive.
  const matches = artifacts.filter((a) => {
    const source = a.workflow_run;
    if (
      !positive(a.id) ||
      a.expired !== false ||
      !(Date.parse(a.expires_at) > Date.now()) ||
      source?.id !== id ||
      source.repository_id !== run.repository.id ||
      source.head_repository_id !== run.repository.id ||
      source.head_branch !== run.head_branch ||
      source.head_sha !== run.head_sha ||
      typeof a.name !== 'string'
    )
      return false;
    const match = /^ai-preview-v1-(dpl_[a-zA-Z0-9]+)-([0-9a-f]{64})$/.exec(a.name);
    if (!match) return false;
    const record = [
      config.repository,
      s.pullNumber,
      s.head,
      d.environment,
      publisher.projectId,
      match[1],
      status.environment_url,
      d.id,
      status.id,
      id,
      run.run_attempt,
    ];
    return hash(JSON.stringify(record)) === match[2];
  });
  if (matches.length === 1) return matches[0].name;
}
