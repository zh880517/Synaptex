import { state } from './state.js';
import { describeError } from './api.js';
import { notice } from './ui.js';
import { reloadBackups } from './logs.js';

async function syncConfigSave(result) {
  if (!result) return;
  if (typeof result.digest === 'string') state.configDigest = result.digest;
  // 只在 config.json 产生备份时刷新列表，保留其他表单的草稿。
  if (result.backupPath) await reloadBackups();
}

function acceptConfigViews(overview, llm, sources, embedding) {
  // 同一轮加载只接受一致的配置摘要，避免用 A 页的版本覆盖 B 页的修改。
  const views = [
    ['服务状态', overview, 'overview'],
    ['回答模型', llm, 'llm'],
    ['知识源', sources, 'sources'],
    ...(embedding ? [['向量模型', embedding, 'embedding']] : []),
  ];
  const failures = [];
  const digests = new Set();
  for (const [label, result, key] of views) {
    if (result.status === 'rejected') {
      state[key] = null;
      failures.push(label + '：' + describeError(result.reason));
      continue;
    }
    state[key] = result.value;
    const digest = key === 'overview' ? result.value?.config?.digest : result.value?.digest;
    if (digest) digests.add(digest);
  }
  state.configDigest = digests.values().next().value ?? '';
  if (digests.size > 1) {
    state.configDigest = 'conflict';
    failures.push('加载期间配置已变更，请刷新后再保存。');
  }
  if (failures.length) notice('error', failures);
}

export { syncConfigSave, acceptConfigViews };
