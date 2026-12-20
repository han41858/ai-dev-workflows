import { strict as assert } from 'node:assert';
import { type Api, api, owner, targets } from './github.ts';

export function credentials(env: NodeJS.ProcessEnv, write: boolean) {
  const method = env.SYNC_AUTH || 'app';
  assert(method === 'app' || method === 'pat', 'invalid-auth');
  if (method === 'app') {
    assert(env.APP_SLUG && !env.AI_GITHUB_TOKEN, 'invalid-auth');
    return {
      product: api(env.APP_TOKEN ?? '', write),
      identify: async (get: Api) => ({
        actor: env.APP_SLUG + '[bot]',
        repos: await targets(get),
        pat: false,
      }),
    };
  }
  assert(!env.APP_TOKEN && !env.APP_SLUG, 'invalid-auth');
  return {
    product: api(env.AI_GITHUB_TOKEN ?? '', write),
    identify: async (get: Api) => {
      const user = await get('user');
      assert(user.login === owner && user.type === 'User', 'unexpected-actor');
      return { actor: user.login, repos: await targets(get, true), pat: true };
    },
  };
}
