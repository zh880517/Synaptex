// 只读检查。复用实际分章和配置判定，无需启动服务或打开工作区数据库。
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSections } from '../../../../dist/src/kb/section.js';
import { matchesDocument, readKnowledgeConfig } from '../../../../dist/src/workspace/knowledge-config.js';

const root = realpathSync(fileURLToPath(new URL('../../../../', import.meta.url)));
const config = readKnowledgeConfig(root);
const files = process.argv.slice(2);
if (!files.length) throw new Error('请传入本次维护的 Markdown 路径');
for (const file of files) {
  const absolute = realpathSync(file);
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  if (!matchesDocument(config ?? { version: 1, include: ['**/*.md'], exclude: [] }, relative)) {
    throw new Error('路径不在文档收录范围内：' + relative);
  }
  const bytes = readFileSync(absolute);
  if (bytes.length > 8 * 1024 * 1024) throw new Error('文档超出索引上限：' + relative);
  const sections = parseSections(relative, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const seen = new Set();
  console.log(relative, config ? '按工作区配置检查' : '仅检查分章，当前仓库未启用独立库');
  for (const { heading, text } of sections) {
    const body = text.trim();
    const issues = [];
    if (seen.has(heading)) issues.push('同名章节');
    if (!body || !heading) issues.push('空标题或正文');
    if (issues.length) process.exitCode = 1;
    if (body.length > 768) issues.push('跨多个向量片段，检查是否包含不同问题');
    seen.add(heading);
    console.log(heading, body.length, body.split('\n')[0]?.slice(0, 65), issues.join('、'));
  }
}
