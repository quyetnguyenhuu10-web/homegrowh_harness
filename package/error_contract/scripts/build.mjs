import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const result = spawnSync(process.execPath,
  [join(dirname(require.resolve('typescript/package.json')), 'bin/tsc'), '-p', root], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
// Keep the old relative entry's types generated from the same authored API.
copyFileSync(new URL('../dist/error.public.d.ts', import.meta.url),
  new URL('../error.d.mts', import.meta.url));
