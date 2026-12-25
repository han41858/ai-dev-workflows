// Read-only local collector. Keep raw logs out of the report and signing material out of gh.
import { execFileSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { report, type Attempt } from './outcomes.ts';
import { positive } from '../src/policy.ts';

function gh(...args: string[]) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
}
export function collect(repo: string, since: number, to: number, read = gh) {
  const runs: Attempt[] = [];
  const api = 'repos/' + repo + '/actions/';
  const incomplete: string[] = [];
  // A rerun keeps the original created_at. Scan metadata before filtering by updated_at.
  const list = read(
    'api',
    '--paginate',
    api + 'workflows/ai-development.yml/runs?per_page=100',
    '--jq',
    '.workflow_runs[] | [.id,.run_attempt,.created_at,.updated_at] | @tsv',
  );
  for (const row of list.trim().split('\n').filter(Boolean)) {
    const [idText, countText, created, updated] = row.split('\t');
    const id = Number(idText),
      count = Number(countText);
    assert(positive(id) && positive(count) && Number.isFinite(Date.parse(updated)));
    if (Date.parse(created) >= to || Date.parse(updated) < since) continue;
    for (let attempt = 1; attempt <= count; attempt++) {
      const label = id + '/' + attempt;
      try {
        const meta = JSON.parse(read('api', api + 'runs/' + id + '/attempts/' + attempt));
        const at = Date.parse(meta.run_started_at ?? meta.created_at);
        assert(
          meta.id === id &&
            meta.run_attempt === attempt &&
            meta.repository.full_name === repo &&
            meta.path === '.github/workflows/ai-development.yml' &&
            Number.isFinite(at),
        );
        if (at >= to || Date.parse(meta.updated_at) < since) continue;
        const r: Attempt = {
          id,
          attempt,
          at,
          conclusion: Date.parse(meta.updated_at) >= to ? null : meta.conclusion,
          lines: [],
        };
        runs.push(r);
        if (meta.status === 'completed')
          r.lines = read(
            'run',
            'view',
            String(id),
            '--repo',
            repo,
            '--attempt',
            String(attempt),
            '--log',
          )
            .split('\n')
            .filter((line) => line.includes('ai-outcome-v1.'));
        else incomplete.push(label);
      } catch {
        incomplete.push(label);
      }
    }
  }
  return { runs, incomplete };
}
if (import.meta.main) {
  const [repo, start, end, history] = process.argv.slice(2);
  const key = process.env.AI_STATE_KEY?.trim();
  delete process.env.AI_STATE_KEY;
  const from = Date.parse(start),
    to = Date.parse(end),
    since = Date.parse(history ?? start);
  assert(
    key && key.length >= 32 && /^[\w.-]+\/[\w.-]+$/.test(repo) && since <= from && from < to,
    '저장소, 조회 시작·끝, 이전 이력 시작 시각과 키 설정을 확인하세요.',
  );
  try {
    const { runs, incomplete } = collect(repo, since, to);
    console.log(JSON.stringify({ ...report(repo, key, runs, from, to), incomplete }, null, 2));
    if (incomplete.length) process.exitCode = 1;
  } catch {
    console.error('실행 목록을 확인할 수 없습니다. gh 인증과 Actions 읽기 권한을 확인하세요.');
    process.exitCode = 1;
  }
}
