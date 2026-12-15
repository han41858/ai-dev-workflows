import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('비공개 GHCR pull은 임시 인증을 사용하며 공개 레지스트리에 적용되지 않는다', () => {
  const root = mkdtempSync(join(tmpdir(), 'ghcr-test-'));
  try {
    writeFileSync(
      join(root, 'docker'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const result = { args };
if (args[0] === '--config') {
  result.auth = JSON.parse(fs.readFileSync(args[1] + '/config.json')).auths['ghcr.io'].auth;
}
fs.appendFileSync(process.env.GHCR_TEST_LOG, JSON.stringify(result) + '\\n');
if (args[0] === 'image') process.exit(1);
if (args[0] === '--config' && process.env.GHCR_TEST_FAIL) process.exit(1);
`,
      { mode: 0o700 },
    );
    const log = join(root, 'calls');
    const image = 'ghcr.io/example/checks@sha256:' + 'a'.repeat(64);
    const run = (reference, fail = '') => {
      writeFileSync(log, '');
      const output = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { docker } from './src/workspace.ts';
try { docker('.', process.argv[1], { name: 'check', command: 'true', timeoutSeconds: 10 }, []); }
catch (error) { console.log(error.code); }`,
          reference,
        ],
        {
          env: {
            ...process.env,
            PATH: root + ':' + process.env.PATH,
            AI_PRIVATE_GHCR_TOKEN: 'synthetic-test-token',
            GHCR_TEST_LOG: log,
            GHCR_TEST_FAIL: fail,
          },
          encoding: 'utf8',
        },
      );
      return { output, calls: readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
    };
    const { calls } = run(image);
    assert.deepEqual(calls[1].args.slice(2), ['pull', image]);
    assert.equal(
      Buffer.from(calls[1].auth, 'base64').toString(),
      'x-access-token:synthetic-test-token',
    );
    assert.equal(existsSync(calls[1].args[1]), false);
    assert.ok(calls[2].args.includes('--pull=never'));
    const failed = run(image, '1');
    assert.equal(failed.output.trim(), 'validation_unavailable');
    assert.equal(failed.calls.length, 2);
    assert.equal(existsSync(failed.calls[1].args[1]), false);
    const publicRun = run(image.replace('ghcr.io', 'docker.io')).calls;
    assert.equal(publicRun.length, 1);
    assert.equal(publicRun[0].args[0], 'run');
    assert.equal(publicRun[0].args.includes('--pull=never'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
