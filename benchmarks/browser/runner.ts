import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { image53, type Files, type Fixture, type Run } from './contract.ts';

let tools: string;
function setup() {
  if (tools) return tools;
  const root = mkdtempSync(join(tmpdir(), 'dev53-ui-'));
  process.on('exit', () => rmSync(root, { force: true, recursive: true }));
  const inflate = (name: string) =>
    brotliDecompressSync(
      readFileSync(
        new URL(
          './node_modules/@sparticuz/chromium/bin/' + name + '.br',
          import.meta.url,
        ),
      ),
    );
  writeFileSync(join(root, 'chromium'), inflate('chromium'));
  execFileSync('tar', ['-xf', '-', '-C', root], { input: inflate('al2023.tar') });
  execFileSync('tar', ['-xf', '-', '-C', root], { input: inflate('fonts.tar') });
  writeFileSync(
    join(root, 'fonts.conf'),
    '<fontconfig><dir>/format/fonts</dir><cachedir>/tmp/cache</cachedir></fontconfig>',
  );
  for (const name of ['playwright-core', 'prettier'])
    cpSync(new URL('./node_modules/' + name + '/', import.meta.url), join(root, name), {
      recursive: true,
    });
  copyFileSync(new URL('./check.cjs', import.meta.url), join(root, 'check.cjs'));
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true }))
    chmodSync(join(e.parentPath, e.name), e.isDirectory() ? 0o755 : 0o644);
  chmodSync(join(root, 'chromium'), 0o755);
  chmodSync(root, 0o755);
  return (tools = root);
}
export function browser53(f: Fixture, changed: Files): Run | { syntax: number } {
  const name = 'dev53-' + randomUUID();
  const r = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '--pull=never',
      '--name',
      name,
      '-i',
      '--user=65534:65534',
      '--network=none',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--memory=768m',
      '--pids-limit=128',
      '--ulimit',
      'cpu=12',
      '--ulimit',
      'nofile=1024',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=128m',
      '--mount',
      'type=bind,src=' + setup() + ',dst=/format,readonly',
      '--entrypoint=node',
      image53,
      '/format/check.cjs',
    ],
    {
      input: JSON.stringify({ ...f, changed }),
      encoding: 'utf8',
      timeout: 55000,
      killSignal: 'SIGKILL',
      maxBuffer: 2 ** 20,
    },
  );
  if (r.error || r.signal)
    spawnSync('docker', ['rm', '-f', name], { timeout: 5000, stdio: 'ignore' });
  if (r.status !== 0) throw Error('sandbox_unavailable');
  return JSON.parse(r.stdout);
}
