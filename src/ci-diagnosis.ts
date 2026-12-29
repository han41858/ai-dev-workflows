import { diagnoseCheck, type CheckFailureKind } from './check-diagnosis.ts';
import { positive } from './policy.ts';
import type { GitHub, Json } from './github/client.ts';

// Collection only. What of a log may be repeated is decided by diagnoseCheck(): this module
// chooses the lines of the failed steps and adds a kind from fixed signals, never any text.
export type CiFailureKind = CheckFailureKind | 'dependency' | 'timeout';
export type FailedRun = { runId: number; attempt: number; head: string; pr: number };
export type FailedJobSource = {
  name: string;
  steps: string[];
  // Present only when the row proves its own repository, run, attempt and head.
  id?: number;
  timedOut: boolean;
  windows: [number, number][];
};
export type FailedJob = {
  name: string;
  steps: string[];
  kind: CiFailureKind;
  evidence?: string;
  evidenceId?: string;
};
export const ciEvidenceLimits = {
  names: 8,
  jobs: 3,
  // Decoded bytes read of one log. The sanitizer keeps at most 384KiB of the chosen lines.
  download: 4 * 1024 * 1024,
  timeout: 20000,
  // Evidence is optional. Leave the remaining quota to the repair and its writes.
  reserve: 100,
};

const failedConclusions = new Set(['failure', 'timed_out']);
// A second resolution covers the whole second in which the step ended.
const time = (value: unknown) => {
  const at = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.floor(at / 1000) * 1000 : undefined;
};
const runUrl = (run: FailedRun, repo: string) =>
  'https://api.github.com/repos/' + repo + '/actions/runs/' + run.runId;
// A failed row that names another run, repository, head or attempt contradicts the approved run.
// That differs from a row that lacks a value, or from no row at all. Jobs that were not run again
// keep the attempt in which they passed, so only failed rows are compared.
export function contradictsRun(rows: Json[], run: FailedRun, repo: string) {
  const differs = (value: unknown, expected: unknown) =>
    value !== undefined && value !== null && value !== expected;
  return rows.some(
    (job) =>
      job &&
      failedConclusions.has(job.conclusion) &&
      (differs(job.run_id, run.runId) ||
        differs(job.run_url, runUrl(run, repo)) ||
        differs(job.head_sha, run.head) ||
        differs(job.run_attempt, run.attempt)),
  );
}
export function failedJobSources(rows: Json[], run: FailedRun, repo: string): FailedJobSource[] {
  const url = runUrl(run, repo);
  return rows
    .filter(
      (job) =>
        job.head_sha === run.head &&
        job.run_attempt === run.attempt &&
        // A row of another run or repository is not named either.
        (job.run_id === undefined || job.run_id === run.runId) &&
        (job.run_url === undefined || job.run_url === url) &&
        failedConclusions.has(job.conclusion) &&
        typeof job.name === 'string',
    )
    .slice(0, ciEvidenceLimits.names)
    .map((job) => {
      const steps: Json[] = (Array.isArray(job.steps) ? job.steps : [])
        .filter((step: Json) => step?.conclusion === 'failure' && typeof step.name === 'string')
        .slice(0, 8);
      const windows: [number, number][] = [];
      for (const step of steps) {
        const from = time(step.started_at),
          to = time(step.completed_at);
        if (from !== undefined && to !== undefined && from <= to) windows.push([from, to + 999]);
      }
      return {
        name: job.name.slice(0, 120),
        steps: steps.map((step) => step.name.slice(0, 120)),
        id:
          positive(job.id) && job.run_id === run.runId && job.run_url === url ? job.id : undefined,
        timedOut: job.conclusion === 'timed_out',
        windows,
      };
    });
}

const stamped = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d{1,9})?Z ?/;
// Messages of the runner itself and of package managers. They select a kind and nothing else.
const timedOut =
  /^##\[error\]The (?:action|job|step) .{0,300}(?:has timed out after \d+ minutes?|has exceeded the maximum execution time)/;
const exited = /^##\[error\]Process completed with exit code (\d{1,3})\.$/;
const dependency = [
  /^npm (?:ERR!|error) code (?:E404|ETARGET|ERESOLVE|EINTEGRITY|ENOVERSIONS)\b/,
  /can only install packages when your package\.json and (?:package-lock\.json|npm-shrinkwrap\.json)/,
  /\bERR_PNPM_(?:OUTDATED_LOCKFILE|NO_MATCHING_VERSION|FETCH_404)\b|\bYN0028\b|Your lockfile needs to be updated/,
  /^error: (?:failed to select a version for|no matching package named)|failed to get `[^`]+` as a dependency|needs to be updated but --(?:locked|frozen) was passed/,
  /No matching distribution found for|Could not find a version that satisfies the requirement|missing go\.sum entry/,
];

// Only lines written while a failed step ran are read. Without such a line nothing is.
export function diagnoseJobLog(
  log: string,
  source: FailedJobSource,
  paths: string[],
): Omit<FailedJob, 'name' | 'steps'> {
  if (source.timedOut) return { kind: 'timeout' };
  const lines: string[] = [];
  let inside = false,
    exit: number | undefined,
    kind: CiFailureKind | undefined;
  for (const raw of source.windows.length ? log.split(/\r?\n/) : []) {
    const m = stamped.exec(raw);
    if (m) {
      const at = Date.parse(m[1] + 'Z');
      inside = source.windows.some(([from, to]) => at >= from && at <= to);
    }
    if (!inside) continue;
    const line = m ? raw.slice(m[0].length) : raw;
    const code = exited.exec(line);
    if (code) exit = Number(code[1]);
    if (timedOut.test(line)) kind = 'timeout';
    else if (kind !== 'timeout' && dependency.some((r) => r.test(line.trim()))) kind = 'dependency';
    // A problem matcher repeats the tool's own line behind this prefix.
    lines.push(line.replace(/^##\[error\]/, ''));
  }
  if (!lines.length) return { kind: 'unknown' };
  if (kind) return { kind };
  const found = diagnoseCheck({
    stage: source.steps[0] ?? source.name,
    exit,
    output: lines.join('\n'),
    paths,
  });
  return { kind: found.kind, evidence: found.text, ...(found.id ? { evidenceId: found.id } : {}) };
}

type Evidence = Omit<FailedJob, 'name' | 'steps'>;
// One job reads the logs of a failed attempt once. A job ID never names another attempt.
const collected = new WeakMap<object, Map<string, Evidence>>();
export async function collectCiEvidence(
  api: Pick<GitHub, 'jobLog' | 'repo'>,
  run: FailedRun,
  sources: FailedJobSource[],
  paths: string[],
): Promise<FailedJob[]> {
  let cache = collected.get(api);
  if (!cache) collected.set(api, (cache = new Map()));
  const key = (id: number) => [api.repo, run.pr, run.head, run.runId, run.attempt, id].join('/');
  const results: string[] = [];
  let reads = cache.size,
    stopped = false;
  const out: FailedJob[] = [];
  for (const source of sources) {
    const { name, steps, id } = source;
    let found: Evidence | undefined = source.timedOut ? { kind: 'timeout' } : undefined;
    if (!found && id !== undefined) found = cache.get(key(id));
    if (!found && id !== undefined && !stopped && reads < ciEvidenceLimits.jobs) {
      reads++;
      const reply = await api.jobLog(id, {
        max: ciEvidenceLimits.download,
        timeout: ciEvidenceLimits.timeout,
        reserve: ciEvidenceLimits.reserve,
      });
      if ('failed' in reply) {
        results.push(reply.failed);
        // An expired or damaged log says nothing about the next one. Any other refusal does.
        stopped = !['expired', 'corrupt', 'partial'].includes(reply.failed);
        found = { kind: 'unknown' };
      } else {
        results.push(reply.truncated ? 'truncated' : 'read');
        found = diagnoseJobLog(reply.text, source, paths);
      }
      cache.set(key(id), found);
    }
    out.push({ name, steps, ...(found ?? { kind: 'unknown' }) });
  }
  // Fixed codes only: which reads worked and what kind each job got.
  console.error(
    JSON.stringify({
      event: 'ci_evidence',
      jobs: out.length,
      results,
      kinds: out.map((v) => v.kind),
    }),
  );
  return out;
}
