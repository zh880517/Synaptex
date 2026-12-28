import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const output = path.join(root, 'tray-host', 'SynaptexTray.exe');
try { fs.rmSync(output, { force: true }); } catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
