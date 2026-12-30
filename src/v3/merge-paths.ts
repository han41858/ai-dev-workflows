import { RateLimitError } from '../github/rate-limit.ts';
import type { GitHub, Json } from '../github/client.ts';
import { allowed, proof, requiresManualMerge, safePath, type Policy } from '../policy.ts';
import { publicModelText } from '../review-report.ts';
import type { MergePaths } from './decide.ts';

// GitHub's commit comparison returns at most 300 files on the first page.
// Bind the total to the current PR and retrieve the list for immutable commits.
export async function readMergePaths(
  api: Pick<GitHub, 'call'>,
  config: Policy,
  observed: Json,
  base: string,
): Promise<MergePaths | undefined> {
  const head = observed.head.sha;
  if (observed.base.sha !== base) return;
  try {
    const pr = await api.call('/pulls/' + observed.number);
    const total = pr?.changed_files;
    if (
      pr?.number !== observed.number ||
      pr.state !== 'open' ||
      pr.merged !== false ||
      pr.draft !== false ||
      pr.base?.ref !== config.base ||
      pr.base?.repo?.full_name !== config.repository ||
      pr.head?.ref !== observed.head.ref ||
      pr.head?.repo?.full_name !== config.repository ||
      pr.base?.sha !== base ||
      pr.head?.sha !== head ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      total > 300
    )
      return;
    const result = await api.call('/compare/' + base + '...' + head + '?per_page=1&page=1');
    const files = result?.files;
    if (
      result?.status !== 'ahead' ||
      result.base_commit?.sha !== base ||
      result.merge_base_commit?.sha !== base ||
      !Array.isArray(files) ||
      files.length !== total ||
      new Set(files.map((file) => file?.filename)).size !== total
    )
      return;
    const paths = new Set<string>();
    for (const file of files) {
      if (!safePath(file?.filename)) return;
      paths.add(file.filename);
      if (file.status === 'renamed' || file.status === 'copied') {
        if (!safePath(file.previous_filename) || file.previous_filename === file.filename) return;
        paths.add(file.previous_filename);
      } else if (
        !['added', 'modified', 'removed', 'changed'].includes(file.status) ||
        file.previous_filename !== undefined
      )
        return;
    }
    const identity = proof(base, head);
    if ([...paths].some((path) => !allowed(path, config)))
      return { kind: 'protected', proof: identity };
    const held = [...paths].filter((path) => requiresManualMerge(path, config)).sort();
    if (!held.length) return { kind: 'clear', proof: identity };
    return {
      kind: 'manual',
      proof: identity,
      count: held.length,
      paths: held
        .filter((path) => path.length <= 160 && publicModelText(path) === path)
        .slice(0, 5),
    };
  } catch (error) {
    if (error instanceof RateLimitError) throw error;
    // A failed comparison cannot prove that the PR is clear.
  }
}

export function mergePathNote(reason: string, evidence?: MergePaths) {
  if (reason === 'manual_merge_path' && evidence?.kind === 'manual') {
    const paths = evidence.paths.map((p) => '`' + p + '`').join(', ');
    const omitted = evidence.count - evidence.paths.length;
    return (
      '### 변경 경로 검토\n수동 머지 대상 ' +
      evidence.count +
      '개' +
      (paths ? ' · ' + paths : '') +
      (omitted ? ' · 생략 ' + omitted + '개' : '')
    );
  }
  if (reason === 'merge_paths_unknown')
    return '### 변경 경로 검토\n전체 변경 경로를 확인할 수 없어 자동 머지를 보류했습니다.';
  if (reason === 'protected_path')
    return '### 변경 경로 검토\n편집 권한이 없는 경로가 포함된 후보를 차단했습니다.';
}
