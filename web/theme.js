// 在加载样式前确定主题。只保存配色枚举，不读取表单或服务配置。
(function () {
  'use strict';
  const key = 'synaptex.theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let preference = null;

  function apply(value) {
    preference = value === 'dark' || value === 'light' ? value : null;
    root.dataset.theme = preference || (system.matches ? 'dark' : 'light');
    for (const input of document.querySelectorAll('input[name="syn-theme"]')) {
      input.checked = input.value === root.dataset.theme;
    }
  }

  function restore() {
    try {
      apply(window.localStorage.getItem(key));
    } catch {
      // 禁用浏览器存储时仍支持本页切换。
      apply(preference);
    }
  }

  restore();
  window.addEventListener('pageshow', restore);
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) restore();
  });
  system.addEventListener('change', () => {
    if (preference === null) apply(null);
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply(preference);
    for (const input of document.querySelectorAll('input[name="syn-theme"]')) {
      input.addEventListener('click', () => {
        apply(input.value);
        try {
          window.localStorage.setItem(key, root.dataset.theme);
        } catch {
          // 选择仍在本页生效。
        }
      });
    }
  });
})();
