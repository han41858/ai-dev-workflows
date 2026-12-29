import * as fs from 'node:fs';
import { join } from 'node:path';
import { requireThat } from './policy.ts';

// Relative paths of the regular files below a directory. A recursive readdir enters a linked
// directory before its type can be checked, so this walks one real directory at a time and
// never follows a link. Strict mode refuses anything that is not a regular file or directory.
export function regularFiles(root: string, strict: boolean) {
  const out: string[] = [];
  const pending = [''];
  while (pending.length) {
    const at = pending.shift()!;
    for (const x of fs.readdirSync(join(root, at), { withFileTypes: true })) {
      const path = at ? at + '/' + x.name : x.name;
      if (x.isDirectory()) pending.push(path);
      else if (x.isFile()) out.push(path);
      else requireThat(!strict, 'unsafe_file', '일반 파일만 검사할 수 있습니다.');
    }
  }
  return out;
}
