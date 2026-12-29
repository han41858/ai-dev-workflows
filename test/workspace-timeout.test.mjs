import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './v3-fixture.mjs';

const docker = { skip: process.env.TEST_DOCKER !== '1' };
const runDocker = (args) =>
  execFileSync('docker', args, {
    timeout: 10000,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
  }).trim();
const cleanup = (name) => {
  try {
    runDocker(['rm', '-f', name]);
  } catch {}
};

test('일반 검사와 포맷 시간 초과는 해당 컨테이너와 임시 후보만 정리한다', docker, (t) => {
  const config = fixture(t).rt.config;
  const dir = fs.mkdtempSync(join(tmpdir(), 'validation-timeout-'));
  const base = 'export const value = 1;\n';
  const file = 'src/value.mjs';
  fs.mkdirSync(join(dir, 'src'));
  fs.writeFileSync(join(dir, file), base);
  const id = crypto.randomUUID();
  const names = {
    independent: 'ai-test-sentinel-' + id,
    check: 'ai-check-' + id + '-check',
    format: 'ai-check-' + id + '-format',
  };
  t.after(() => {
    for (const name of Object.values(names)) cleanup(name);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  execFileSync('docker', ['pull', config.image], {
    timeout: 120000,
    killSignal: 'SIGKILL',
    stdio: 'ignore',
  });
  runDocker([
    'run',
    '-d',
    '--rm',
    '--name',
    names.independent,
    '--network',
    'none',
    '--entrypoint',
    '/bin/sh',
    config.image,
    '-c',
    'sleep 90',
  ]);
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { docker, validate } from './src/workspace.ts';
    const [dir, id, kind, configText] = process.argv.slice(1);
    const config = JSON.parse(configText);
    crypto.randomUUID = () => id + '-' + kind;
    const loop = 'trap "" TERM; while :; do :; done';
    const timeout = { code: 'validation_timeout' };
    if (kind === 'check') {
      const stage = { name: 'check', timeoutSeconds: 3, command: loop };
      assert.throws(() => docker(dir, config.image, stage, []), timeout);
    } else {
      const write = 'printf partial > "$1"; ';
      config.format = { name: 'format', timeoutSeconds: 3, command: write + loop };
      let candidate;
      let stages = 0;
      let formatted = false;
      assert.throws(() => validate(
        dir,
        new Map([['src/value.mjs', 'export const value = 2;']]),
        config,
        (...args) => {
          stages++;
          candidate = args[0];
          return docker(...args);
        },
        dir,
        () => { formatted = true; },
      ), timeout);
      assert.equal(stages, 1);
      assert.equal(formatted, false);
      assert.equal(fs.existsSync(candidate), false);
    }
  `;
  for (const kind of ['check', 'format']) {
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', script, dir, id, kind, JSON.stringify(config)],
      { timeout: 20000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.equal(runDocker(['ps', '-aq', '--filter', 'name=^/' + names[kind] + '$']), '');
    assert.equal(fs.readFileSync(join(dir, file), 'utf8'), base);
    assert.equal(runDocker(['inspect', '-f', '{{.State.Running}}', names.independent]), 'true');
  }
});
