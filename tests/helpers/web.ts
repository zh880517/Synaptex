import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './tmp.js';

const webRoot = path.join(WORKSPACE_ROOT, 'web');
// 首屏主题脚本单独验证存储白名单，其他模块全部纳入控制台旧契约扫描。
export const consoleModules = readdirSync(webRoot).filter(file => file.endsWith('.js') && file !== 'theme.js');

export function readWeb(file: string): string {
  const read = (name: string) => readFileSync(path.join(webRoot, name), 'utf8');
  return file === 'console.js' ? consoleModules.map(read).join('\n') : read(file);
}
