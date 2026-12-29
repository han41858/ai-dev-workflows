import assert from 'node:assert/strict';
import policy from './policy.json' with { type: 'json' };
export const packageName = 'ghcr.io/han41858/ai-dev-workflows-validation';
export function configuration(image) {
  assert.equal(image.split('@')[0], packageName);
  assert.match(image.slice(packageName.length), /^@sha256:[a-f0-9]{64}$/);
  return { ...policy, image };
}
export function authenticated(source) {
  // Standard private GHCR variant supported by scripts/installation.ts.
  return source
    .replaceAll('      deployments: read\n', '      deployments: read\n      packages: read\n')
    .replace(
      /^(          stage: (?:v3-issue|v3-followup))$/gm,
      "$1\n          private-ghcr: 'true'",
    );
}
