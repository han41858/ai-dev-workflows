import { strict as assert } from 'node:assert';

export const owner = 'han41858';
export const engine = 'ai-dev-workflows';
export const native = 'ai-native';

export function prefix(repo: string) {
  assert(/^[a-z0-9][a-z0-9_.-]*$/i.test(repo));
  return 'repos/' + owner + '/' + repo + '/';
}
