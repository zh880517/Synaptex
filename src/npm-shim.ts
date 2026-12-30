import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./cli.js', import.meta.url));
const result = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  windowsHide: true,
});

if (result.error) {
  console.error(`synaptex: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
