import { api, describeError } from './api.js';
import { byId, el } from './ui.js';

// 两个表单共用网页选择器。导航只读取一层目录，选择只回填输入框。
export function bindFolderBrowser(getProject) {
  const dialog = byId('folder-browser');
  const location = byId('folder-location');
  const filter = byId('folder-filter');
  const entries = byId('folder-entries');
  const hint = byId('folder-hint');
  const accept = byId('folder-accept');
  const parent = byId('folder-parent');
  const workspace = byId('folder-workspace');
  let target;
  let project;
  let listing;
  let pending;
  let debounce;

  function stop() {
    clearTimeout(debounce);
    pending?.abort();
    pending = undefined;
  }

  function invalidate() {
    stop();
    accept.disabled = true;
    entries.replaceChildren();
    hint.classList.remove('project-error');
    hint.textContent = '';
  }

  async function navigate(path, filtering = false) {
    invalidate();
    if (!filtering) {
      filter.value = '';
      location.value = path ?? '';
    }
    const controller = new AbortController();
    pending = controller;
    const signal = controller.signal;
    hint.textContent = '正在读取目录…';
    try {
      const result = await api('POST', '/api/projects/folders', {
        id: project?.id, path, filter: filter.value,
      }, { signal });
      if (signal.aborted || !dialog.open) return;
      listing = result;
      const drives = result.path === null;
      location.value = result.path ?? '';
      location.scrollLeft = location.scrollWidth;
      parent.disabled = drives;
      byId('folder-filter-field').hidden = drives;
      accept.disabled = !result.selectable;
      for (const name of result.folders) {
        const button = el('button', null, name);
        button.type = 'button';
        const next = drives ? name : result.path + (result.path.endsWith(result.separator) ? '' : result.separator) + name;
        button.addEventListener('click', () => navigate(next));
        entries.append(button);
      }
      entries.scrollTop = 0;
      if (!result.folders.length) {
        entries.append(el('p', 'syn-hint', filter.value ? '未找到匹配的文件夹' : '没有可浏览的子文件夹'));
      }
      hint.textContent = drives ? '选择磁盘或输入完整路径。'
        : result.truncated ? '只显示前 500 项，请输入名称筛选。'
        : result.selectable ? '点击子文件夹进入，或选择当前目录。' : '请进入下一级文件夹。';
    } catch (error) {
      if (signal.aborted || !dialog.open) return;
      hint.classList.add('project-error');
      hint.textContent = describeError(error);
      if (!filtering) byId('folder-filter-field').hidden = true;
    } finally {
      if (pending === controller) pending = undefined;
    }
  }

  function open(input, selectedProject) {
    target = input;
    project = selectedProject;
    listing = undefined;
    workspace.hidden = !project;
    parent.disabled = true;
    byId('folder-filter-field').hidden = true;
    dialog.showModal();
    void navigate(input.value.trim() || project?.path || null);
  }

  byId('project-browse').addEventListener('click', () => open(byId('project-path')));
  byId('folder-browse').addEventListener('click', () => open(byId('project-folder'), getProject()));
  byId('folder-roots').addEventListener('click', () => navigate(null));
  workspace.addEventListener('click', () => navigate(project.path));
  parent.addEventListener('click', () => navigate(listing.parent));
  byId('folder-navigation').addEventListener('submit', event => {
    event.preventDefault();
    void navigate(location.value.trim() || null);
  });
  location.addEventListener('input', () => {
    invalidate();
    byId('folder-filter-field').hidden = true;
    hint.textContent = '按回车或点击「前往」打开目录。';
  });
  filter.addEventListener('input', () => {
    invalidate();
    debounce = setTimeout(() => navigate(listing.path, true), 180);
  });
  byId('folder-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    stop();
    entries.replaceChildren();
  });
  accept.addEventListener('click', () => {
    if (accept.disabled || pending || !listing?.selectable || location.value !== listing.path) return;
    target.value = listing.path;
    if (!project) byId('project-name').placeholder = listing.path.split(/[\\/]/).pop();
    byId('project-error').textContent = '';
    dialog.close();
    target.focus();
    target.scrollLeft = target.scrollWidth;
  });
}
