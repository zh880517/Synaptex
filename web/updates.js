import { api, describeError } from './api.js';
import { byId, el } from './ui.js';

export function bindUpdates() {
  const panel = byId('updates');
  const status = byId('update-status');
  const controls = byId('update-controls');
  const flags = ['check', 'download', 'install'];
  let pending = false;
  let poll;
  let retries = 0;

  function dependencies() {
    byId('auto-download').disabled = !byId('auto-check').checked;
    byId('auto-install').disabled = byId('auto-download').disabled || !byId('auto-download').checked;
  }

  function display(view) {
    controls.hidden = !view.enabled;
    if (!view.enabled) {
      status.textContent = '此安装使用外部升级工具。在线更新适用于 Windows 独立服务版。';
      return;
    }
    byId('update-version').textContent = 'Synaptex ' + view.version;
    const available = view.available;
    const result = { updated: '版本更新成功', recovered: '新版启动失败，已恢复上一版本', 'rolled-back': '已回退版本' };
    status.textContent = view.error || (view.waiting ? '已排队，等待后台切换…' : view.busy ? '正在处理更新…'
      : available ? available.version + (available.ready ? ' 已下载' : ' 可更新 · ' + (available.size / 1048576).toFixed(2) + ' MB')
      : !view.configured ? '本机测试版未连接发布源。安装正式签名版后可接收更新。' : view.lastCheck ? '当前没有更新' : result[view.result] || '已安装');
    byId('update-last').textContent = view.lastCheck ? '上次检查 ' + new Date(view.lastCheck).toLocaleString() : '尚未检查';
    byId('update-download').hidden = !available || available.ready;
    byId('update-install').hidden = !available;
    const prefs = view.preferences;
    byId('update-channel').value = prefs.channel;
    byId('update-hours').value = prefs.hours;
    for (const name of flags) byId('auto-' + name).checked = prefs[name];
    const history = byId('update-history');
    history.replaceChildren();
    if (!view.history.length) history.append(el('p', 'syn-hint', '暂无可回退版本'));
    for (const item of view.history) {
      const button = el('button', 'syn-btn syn-btn-ghost', '回退到 ' + item.version);
      button.addEventListener('click', () => {
        if (window.confirm('确认回退到 ' + item.version + '？后台将重新启动。')) void run('rollback', item.id);
      });
      history.append(button);
    }
    dependencies();
    byId('update-check').disabled = !view.configured;
  }

  async function run(action, value) {
    if (pending) return;
    pending = true;
    clearTimeout(poll);
    controls.inert = true;
    controls.setAttribute('aria-busy', 'true');
    if (action) status.textContent = '正在处理…';
    try {
      const view = action ? await api('POST', '/api/updates', { action, value }) : await api('GET', '/api/updates');
      display(view);
      if (action === 'settings') status.textContent = '设置已保存';
      if (view.waiting || view.busy) {
        retries = 100;
        poll = setTimeout(() => run(), 2500);
      } else retries = 0;
    } catch (e) {
      if (retries-- > 0) {
        status.textContent = '后台正在重启，等待重新连接…';
        poll = setTimeout(() => run(), 2500);
      } else status.textContent = describeError(e);
    } finally {
      pending = false;
      controls.inert = false;
      controls.removeAttribute('aria-busy');
    }
  }
  for (const name of flags) {
    byId('auto-' + name).addEventListener('change', dependencies);
    byId('update-' + name).addEventListener('click', () => run(name));
  }
  byId('update-form').addEventListener('submit', event => {
    event.preventDefault();
    const prefs = {channel: byId('update-channel').value, hours: Number(byId('update-hours').value)};
    for (const name of flags) prefs[name] = byId('auto-' + name).checked;
    void run('settings', prefs);
  });
  new MutationObserver(() => { if (!panel.hidden) void run(); }).observe(panel, {attributes:true, attributeFilter:['hidden']});
}
