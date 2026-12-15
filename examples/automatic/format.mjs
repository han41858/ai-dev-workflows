import { readFileSync, writeFileSync } from 'node:fs';
for (const path of process.argv.slice(2)) {
  const text = readFileSync(path, 'utf8');
  writeFileSync(path, text.trimEnd() + '\n');
}
