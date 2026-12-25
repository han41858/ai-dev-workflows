import { strict as assert } from 'node:assert';
import type { Pending } from './publish.ts';
import { owner } from './github.ts';

export type Detail = {
  label?: string;
  runs?: string[];
  check?: '제품 CI' | '자동 개발 호환성' | '지침 필수 검사';
  id?: number;
  cause?: string;
  next?: string;
};
export function requireCheck(d: Detail, ok: unknown, cause: string, next: string, code = 'ci-run') {
  if (ok) return;
  d.cause = cause;
  d.next = next;
  assert.fail(code);
}
export function identifyRun(d: Detail, run: any) {
  d.id = Number.isSafeInteger(run?.id) && run.id > 0 ? run.id : undefined;
  if (d.check && d.id) d.runs?.push(d.check + ' #' + d.id);
  if (!run) {
    d.cause = '실행 미확인';
    d.next = 'PR에서 검사 시작 여부 확인';
  } else if (run.status !== 'completed') {
    d.cause = ['queued', 'waiting', 'pending', 'in_progress', 'requested'].includes(run.status)
      ? '진행 중'
      : '상태 미확인';
  }
}
export function verifyRun(d: Detail, run: any, p: Pending, workflow?: string) {
  for (const [name, value, expected] of [
    ['HEAD', run.head_sha, p.sha],
    ['브랜치', run.head_branch, p.ref],
    ['이벤트', run.event, 'pull_request'],
    ['저장소', run.head_repository?.full_name, owner + '/' + p.repo],
    [
      '워크플로',
      run.path,
      workflow ? '.github/workflows/' + workflow : /^\.github\/workflows\/[^/]+\.ya?ml$/,
    ],
  ] as const) {
    requireCheck(
      d,
      expected instanceof RegExp ? expected.test(value) : value === expected,
      name + (value ? ' 불일치' : ' 미확인'),
      'PR과 실행의 ' + name + ' 대조',
    );
  }
}
export function success(d: Detail, result: unknown, job = false) {
  const reason =
    result === 'failure'
      ? '실패'
      : result === 'cancelled'
        ? '취소'
        : result === 'timed_out'
          ? '시간 초과'
          : result === 'skipped'
            ? '건너뜀'
            : result === 'neutral'
              ? '중립'
              : result === 'startup_failure'
                ? '시작 실패'
                : result === 'action_required'
                  ? '조치 필요'
                  : '결론 미확인';
  requireCheck(
    d,
    result === 'success',
    (job ? '필수 작업 ' : '검사 ') + reason,
    result === 'failure' ? '실패 로그 확인 후 수정' : '해당 시도 결론 확인 후 재검증',
    job ? 'ci-jobs' : 'ci-run',
  );
}
export function completeList(d: Detail, data: any, key: 'jobs' | 'workflow_runs') {
  requireCheck(
    d,
    Array.isArray(data?.[key]) && data.total_count === data[key].length,
    Number.isInteger(data?.total_count) ? '목록 불완전' : '목록 미확인',
    '전체 목록과 응답 건수 확인',
    key === 'jobs' ? 'ci-jobs' : 'ci-run',
  );
}
