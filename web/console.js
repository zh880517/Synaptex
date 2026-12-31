import { state } from './state.js';
import { api } from './api.js';
import { byId, request, clearNotices, clearFieldErrors, bindRefresh, notice } from './ui.js';
import { bindSettingsTabs, bindSettingsDialog, bindAppShell, bindTopbar } from './shell.js';
import { bindSearch } from './search.js';
import { bindKnowledge } from './knowledge.js';
import { bindSessions } from './sessions.js';
import { renderAppDetails, bindIntegration } from './integration.js';
import { renderStatus, refreshStatus } from './status.js';
import { reloadLogs, reloadBackups, bindLogs } from './logs.js';
import { bindEmbedding, renderEmbedding } from './embedding.js';
import { renderLlm, bindLlm } from './llm.js';
import { renderSources, onStatusProbe, bindSources, reloadOverviewAndSources } from './sources.js';
import { bindRebuild, refreshRebuild } from './rebuild.js';
import { bindWorkspaces, acceptWorkspaces } from './workspaces.js';
import { onMemoryRefresh, bindMemory } from './memory.js';
import { acceptConfigViews } from './config.js';

/*
 * Synaptex Web 控制台共享脚本（T5，零依赖、无构建链）。
 *
 * 安全硬规则（t5-plan §5.4，代码评审逐条对照）：
 * 1. 只用 textContent / createElement / replaceChildren 组装 DOM；不拼 HTML 字符串，
 *    不使用任何「把字符串当 HTML 写进节点」的 API（静态扫描锁定）。
 * 2. API Key 仅存在于密码输入框的当前值与本次请求体里：不回填、不上屏、不写任何 Web Storage、
 *    不进 URL、不打印日志；请求结束立即清空输入框。
 * 3. 所有服务端字符串（模型名、告警、source id、错误文案）一律经 textContent。
 * 4. 请求在飞时全部按钮 disabled + aria-busy；失败必须给可读文案（message + fields）。
 * 5. 409 → 提示「配置已被其它页面或进程修改」并给刷新入口。
 */

let embeddingLoad = 0;

async function refreshEmbeddingInBackground() {
  const requestId = ++embeddingLoad;
  try {
    const view = await api('GET', '/api/settings/embedding');
    if (requestId !== embeddingLoad) return;
    if (state.configDigest && view?.digest && state.configDigest !== view.digest) {
      notice('warn', ['配置已变更，请刷新页面后再保存。']);
      return;
    }
    state.embedding = view;
    renderEmbedding();
  } catch {
    if (requestId !== embeddingLoad) return;
    state.embedding = null;
    const current = byId('embedding-current');
    if (current) current.textContent = '暂时无法获取向量状态。';
  }
}

async function refreshAll() {
  clearNotices();
  clearFieldErrors();
  await request(async function () {
    const [[overview, llm, sources, workspaces]] = await Promise.all([
      Promise.allSettled([
        api('GET', '/api/settings/overview'),
        api('GET', '/api/settings/llm'),
        api('GET', '/api/settings/sources'),
        api('GET', '/api/settings/workspaces'),
      ]),
    ]);
    acceptConfigViews(overview, llm, sources);
    if (overview.status === 'fulfilled') renderStatus();
    if (llm.status === 'fulfilled') renderLlm();
    renderSources();
    acceptWorkspaces(workspaces);
  });
  // 向量覆盖率、重建状态、日志和备份可能等待工作区扫描。它们各自有错误展示，
  // 不应继续占用服务台基础交互的全局 busy 状态。
  void refreshEmbeddingInBackground();
  if (state.memory && byId('memory').open) void onMemoryRefresh();
  void refreshRebuild();
  void reloadLogs();
  void reloadBackups();
}

function bindStaticControls() {
  bindRefresh(refreshAll);
  var refresh = byId('status-refresh');
  if (refresh) refresh.addEventListener('click', refreshStatus);
  var probe = byId('status-probe');
  if (probe) probe.addEventListener('click', function () { void onStatusProbe(); });
  bindSearch();
  bindSessions();
  bindLlm();
  bindEmbedding();
  bindSources();
  bindRebuild(reloadOverviewAndSources);
  bindMemory();
  bindWorkspaces();
  bindLogs();
}

async function bootSettings() {
  bindStaticControls();
  bindSettingsTabs();
  bindSettingsDialog();
  bindAppShell();
  bindTopbar();
  bindIntegration();
  renderAppDetails();
  await refreshAll();
  state.initialized = true;
  // 工作区知识库首次扫描可能很慢。先让服务台完成初始化并恢复交互，
  // 再独立加载知识库，避免 /api/workspace-docs 把整页按钮锁住。
  bindKnowledge();
}

// 唯一对外的命名空间（调试/宿主可选使用；页面自身不依赖）。
window.Synaptex = {
  api: api,
  refresh: refreshAll,
  state: state
};

var page = document.body.getAttribute('data-page');
if (page === 'settings') void bootSettings();
