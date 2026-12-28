import { failure, sharedFailure } from './diagnostics.ts';
import { appendFileSync } from 'node:fs';
import { prefix, type Api } from './github.ts';
import { isSha } from '../../src/policy.ts';

type Engine = { pin: string; target: string; schedule: boolean; events: boolean };
type Row = {
  label: string;
  runs?: string[];
  public: boolean;
  engine?: Engine;
  changed?: boolean;
  manual?: boolean;
  uncertain?: boolean;
  pr: string;
  opened?: number;
  history: string;
  received?: boolean;
};
const day = 86400000;
export function rollout(
  index: number,
  metadata?: { name: string; private: boolean; visibility: string },
  engine?: Engine,
  changed?: boolean,
): Row {
  const visible =
    metadata?.private === false &&
    metadata.visibility === 'public' &&
    /^[a-z0-9_.-]+$/i.test(metadata.name);
  return {
    label: visible ? metadata.name : '대상 ' + index,
    public: visible,
    engine,
    changed,
    pr: changed ? '조회 불가' : '—',
    history: '미확인',
  };
}
export function proposal(row: Row, pr?: { number: number; created_at: string }, created = false) {
  row.pr = pr
    ? (created ? '생성' : '대기') +
      (row.public && Number.isSafeInteger(pr.number) ? ' #' + pr.number : '')
    : '없음';
  if (pr) row.opened = Date.parse(pr.created_at);
}
// A write whose result was not read back must not appear as a plain failure.
export function uncertain(row: Row, error: unknown) {
  const { code, operation, outcome } = failure(error);
  if (outcome === 'unconfirmed' && operation === 'create-pull') row.pr = '확인 필요';
  if (outcome === 'applied' || code === 'merge-result') row.uncertain = true;
  if (outcome === 'unconfirmed' && operation === 'merge-pull') row.uncertain = true;
}
// merge() has verified both the resulting tree and the default branch tip.
export function applied(row: Row) {
  row.changed = false;
  row.received = false;
  row.pr = '머지' + (row.pr.match(/ #\d+$/)?.[0] ?? '');
  if (row.engine)
    row.engine = { ...row.engine, pin: row.engine.target, schedule: false, events: true };
}
export function candidates(pulls: any[], repo: string) {
  return pulls.filter(
    (p) => p.head.repo?.full_name === 'han41858/' + repo && p.head.ref.startsWith('sync/common-'),
  );
}
// Read-only context. Missing telemetry is optional, but shared authentication and quota failures still stop the batch.
type Tip = { branch: string; sha: string };
async function received(get: Api, repo: string, tip: Tip, since: string) {
  const path = prefix(repo) + 'actions/';
  const data = await get(
    path +
      'workflows/ai-development.yml/runs?event=workflow_dispatch&per_page=100&head_sha=' +
      tip.sha +
      '&created=' +
      since,
  );
  // Bound observation calls. A missing sample never proves that no handoff occurred.
  const candidates = data.workflow_runs.filter(
    (run: any) =>
      run.event === 'workflow_dispatch' &&
      run.actor?.login === 'github-actions[bot]' &&
      run.triggering_actor?.login === 'github-actions[bot]' &&
      run.head_repository?.full_name === 'han41858/' + repo &&
      run.path === '.github/workflows/ai-development.yml' &&
      run.head_branch === tip.branch &&
      run.head_sha === tip.sha &&
      Number.isSafeInteger(run.id) &&
      Number.isSafeInteger(run.run_attempt),
  );
  for (const run of candidates.slice(0, 3)) {
    const { jobs } = await get(path + 'runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs');
    if (
      jobs.some(
        (j: any) =>
          j.name === '개발 및 독립 리뷰' &&
          j.head_sha === tip.sha &&
          j.run_id === run.id &&
          j.run_attempt === run.run_attempt &&
          j.steps?.some(
            (st: any) => st.name === '자동 대조 인계 수신' && st.conclusion === 'success',
          ),
      )
    )
      return true;
  }
  return false;
}
export async function observe(get: Api, row: Row, repo: string, preview: boolean, tip?: Tip) {
  const path = prefix(repo);
  if (preview && row.changed) {
    try {
      const list = await get(path + 'pulls?state=open&per_page=100');
      const open = candidates(list, repo);
      if (list.length < 100 && open.length <= 1) proposal(row, open[0]);
    } catch (error) {
      if (sharedFailure(error)) throw error;
      row.pr = '조회 불가';
    }
  }
  if (!row.engine || !row.public) return;
  try {
    const since = encodeURIComponent('>=' + new Date(Date.now() - day).toISOString());
    const data = await get(
      path + 'actions/workflows/ai-reconcile.yml/runs?per_page=100&created=' + since,
    );
    const runs = data.workflow_runs;
    if (!Array.isArray(runs) || data.total_count !== runs.length) return;
    row.history = ['schedule', 'workflow_run', 'workflow_dispatch']
      .map(
        (event) =>
          runs.filter(
            (r) => r.event === event && (event === 'schedule' || r.conclusion === 'success'),
          ).length,
      )
      .join(' ㆍ ');
    if (
      tip &&
      row.engine.events &&
      runs.some((r) => r.event === 'workflow_run' && r.conclusion === 'success')
    )
      row.received = await received(get, repo, tip, since).catch((error) => {
        if (sharedFailure(error)) throw error;
        return false;
      });
  } catch (error) {
    if (sharedFailure(error)) throw error;
    row.history = '조회 불가';
  }
}
const short = (sha: string) => (isSha(sha) ? sha.slice(0, 8) : '미확인');
export function render(rows: Row[], now = Date.now()) {
  const lines = rows.map((r) => {
    const e = r.engine;
    const elapsed = r.changed && r.opened && r.opened <= now ? now - r.opened : undefined;
    const status = r.manual
      ? '호출부 수동 확인 필요'
      : r.uncertain
        ? '머지 결과 확인 필요'
        : r.changed === undefined
          ? '조회 불가'
          : !r.changed
            ? '반영 완료'
            : elapsed !== undefined && elapsed >= day
              ? '장기 대기'
              : '미반영';
    const version = e && r.public ? short(e.pin) + ' → ' + short(e.target) : e ? '비공개' : '—';
    const age =
      elapsed === undefined
        ? '—'
        : Math.floor(elapsed / 3600000) + '시간 ' + (Math.floor(elapsed / 60000) % 60) + '분';
    return (
      '| ' +
      [
        r.label,
        status,
        version,
        e ? (e.schedule ? '있음' : '없음') : '—',
        e ? (e.events ? '설정' : '미설정') : '—',
        r.pr,
        age,
        e ? r.history : '—',
        e ? (r.received ? '수신 확인' : '미확인') : '—',
        r.runs?.join(' · ') || '—',
      ].join(' | ') +
      ' |'
    );
  });
  return [
    '',
    '## 제품별 전파 현황',
    '',
    '기본 브랜치 기준입니다. 열린 전파 PR 생성 후 24시간부터 장기 대기입니다. 최근 24시간은 예약 실행 ㆍ workflow_run 성공 ㆍ 수동 실행 성공 건수입니다. 대조 성공만으로 개별 이슈의 인계를 확정하지 않습니다.',
    '',
    '| 대상 | 상태 | 현재 → 적용 목표 | 예약 | 이벤트 인계 | 전파 PR | 경과 | 최근 24시간 | 실제 인계 | 검사 실행 |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...lines,
    '',
  ].join('\n');
}
export function writeRollout(rows: Row[], mode: 'merge' | 'auto' | 'pr' | 'preview') {
  if (process.env.GITHUB_STEP_SUMMARY && rows.length)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      '\n동기화 모드 · ' + mode + '\n' + render(rows),
    );
}
