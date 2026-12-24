import { CommentStore, readSigned } from '../github/journal.ts';
import type { GitHub } from '../github/client.ts';
import { positive, requireThat } from '../policy.ts';

// Read the signed version before interpreting any version-specific fields.
export async function owner(repo: GitHub, issue: number, key: string) {
  const comment = await new CommentStore(repo, issue, key).find();
  if (!comment) return;
  const prefix = '<!-- ' + repo.repo.split('/')[1] + '-ai-state:';
  requireThat(
    comment.body.split(prefix).length === 2,
    'duplicate_state',
    '상태 표식을 확인하세요.',
  );
  const record = readSigned(comment.body, repo.repo, issue, key);
  requireThat(record, 'state_incompatible', '실행 기록을 확인하세요.');
  return record.version === 3 ? 'v3' : 'v2';
}

export async function selectEngine(
  repo: GitHub,
  issue: number,
  key: string,
  enabled: string | undefined,
  selection: string | undefined,
  newGrant: boolean,
) {
  const existing = await owner(repo, issue, key);
  if (existing) return existing;
  if (!newGrant) return;
  const ids = selection?.trim() ? selection.split(',').map((s) => s.trim()) : [];
  requireThat(
    ids.every((id) => /^[1-9]\d*$/.test(id) && positive(Number(id))),
    'selection',
    '신규 이슈 번호를 확인하세요.',
  );
  if (!ids.includes(String(issue))) return 'v2';
  requireThat(enabled === 'true', 'admission_closed', 'v3 신규 진입이 중단됐습니다.');
  return 'v3';
}
