import fs from 'node:fs';
import path from 'node:path';
const from = path.resolve('src/migrations');
const to = path.resolve('dist/migrations');
fs.mkdirSync(to, { recursive: true });
for (const file of fs.readdirSync(from)) {
  if (file.endsWith('.sql')) fs.copyFileSync(path.join(from, file), path.join(to, file));
}
console.log(`copied ${fs.readdirSync(to).length} migration file(s) to dist/migrations`);
