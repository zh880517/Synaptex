import { state } from './state.js';
import { api } from './api.js';
import { byId, request, clearNotices, clearFieldErrors, bindRefresh } from './ui.js';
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
import { bindUpdates } from './updates.js';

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

async function refreshAll() {
  clearNotices();
  clearFieldErrors();
  await request(async function () {
    const [[overview, llm, sources, workspaces, embedding]] = await Promise.all([
      Promise.allSettled([
        api('GET', '/api/settings/overview'),
        api('GET', '/api/settings/llm'),
        api('GET', '/api/settings/sources'),
        api('GET', '/api/settings/workspaces'),
        api('GET', '/api/settings/embedding'),
      ]),
      state.memory && byId('memory').open ? onMemoryRefresh() : null, refreshRebuild(), reloadLogs(), reloadBackups(),
    ]);
    acceptConfigViews(overview, llm, sources, embedding);
    if (embedding.status === 'fulfilled') renderEmbedding();
    if (overview.status === 'fulfilled') renderStatus();
    if (llm.status === 'fulfilled') renderLlm();
    renderSources();
    acceptWorkspaces(workspaces);
  });
}

function bindStaticControls() {
  bindUpdates();
  bindRefresh(refreshAll);
  var refresh = byId('status-refresh');
  if (refresh) refresh.addEventListener('click', refreshStatus);
  var probe = byId('status-probe');
  if (probe) probe.addEventListener('click', function () { void onStatusProbe(); });
  bindSearch();
  bindKnowledge();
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
}

// 唯一对外的命名空间（调试/宿主可选使用；页面自身不依赖）。
window.Synaptex = {
  api: api,
  refresh: refreshAll,
  state: state
};

var page = document.body.getAttribute('data-page');
if (page === 'settings') void bootSettings();
