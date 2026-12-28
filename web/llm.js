import { state } from './state.js';
import { api } from './api.js';
import {
  byId, el, clear, setValue, formValue, request, notice, clearFieldErrors, showRequestError,
  confirmAction, keyStateText,
} from './ui.js';
import { renderStatus } from './status.js';
import { syncConfigSave } from './config.js';

/** `PUT /api/settings/llm` 的密钥字段名（协议契约，只在此处出现一次）。 */
var KEY_FIELD = 'apiKey';

// ---------------------------------------------------------------------------
// LLM 区块
// ---------------------------------------------------------------------------

function effortOptions(view) {
  var efforts = ['auto'];
  var available = Array.isArray(view.availableReasoningEfforts) ? view.availableReasoningEfforts : [];
  for (var i = 0; i < available.length; i += 1) {
    if (efforts.indexOf(available[i]) < 0) efforts.push(available[i]);
  }
  if (view.reasoningEffort && efforts.indexOf(view.reasoningEffort) < 0) efforts.push(view.reasoningEffort);
  return efforts;
}

const presets = {
  custom: { baseUrl: '', model: '', apiKeyEnv: 'LITLLM_API_KEY', note: '使用兼容 OpenAI Chat Completions 的接口。' },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash', apiKeyEnv: 'DEEPSEEK_API_KEY',
    note: '填写 DeepSeek API 密钥。' },
  go: { baseUrl: 'https://opencode.ai/inference/go/openai/v1', model: 'kimi-k3', apiKeyEnv: 'OPENCODE_API_KEY',
    note: '使用 OpenCode Go 的 API 密钥。填写模型 ID，省略 opencode-go/ 前缀。测试会发送一条简短问答。' },
  strata: { baseUrl: 'http://127.0.0.1:8080/v1', model: '', apiKeyEnv: 'STRATA_API_KEY',
    note: '填写 Strata 正在提供的模型 ID。无鉴权时，密钥填 local。选择预设不会启动或连接 Strata。' }
};
let provider;
let drafts = {};

function showPreset(name) {
  provider = name;
  const fields = drafts[name] || presets[name];
  setValue('llm-provider', name);
  setValue('llm-base-url', fields.baseUrl);
  setValue('llm-model', fields.model);
  setValue('llm-api-key-env', fields.apiKeyEnv);
  setValue('llm-effort', fields.reasoningEffort || 'auto');
  byId('llm-provider-note').textContent = presets[name].note;
  byId('llm-base-url').readOnly = name === 'go' || name === 'deepseek';
  byId('llm-api-key-env').readOnly = name === 'strata' || name === 'go';
  if (name === 'go') byId('llm-model').setAttribute('list', 'go-models');
  else byId('llm-model').removeAttribute('list');
  byId('llm-model').setCustomValidity('');
  byId('llm-model').placeholder = name === 'strata' ? '本机模型 ID' : '模型 ID';
  clearKeyInput();
  showKeyState();
}

function showKeyState() {
  const view = state.llm;
  const same = formValue('llm-base-url') === view?.baseUrl;
  byId('llm-key-state').textContent = same ? '密钥：' + keyStateText(view.keyConfigured === true, view.keySource)
    : '服务地址已更改。请使用目标服务的密钥，测试后需重新填写。';
  byId('llm-clear').hidden = !same || view?.keySource !== 'dpapi';
  byId('llm-api-key').placeholder = same ? '留空保留原密钥，测试后需重新输入' : '目标服务的 API 密钥';
  byId('llm-last-test').hidden = true;
}

function renderLlm() {
  var view = state.llm;
  if (!view) return;
  const name = view.apiKeyEnv === 'STRATA_API_KEY' ? 'strata'
    : Object.keys(presets).find(key => presets[key].baseUrl === view.baseUrl.replace(/\/+$/, '')) || 'custom';
  drafts = { [name]: view };
  var select = byId('llm-effort');
  if (select) {
    clear(select);
    var efforts = effortOptions(view);
    const labels = { auto: '自动', off: '关闭', none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高' };
    for (const effort of efforts) {
      const option = el('option', null, labels[effort] || effort);
      option.value = effort;
      select.append(option);
    }
    select.value = view.reasoningEffort || 'auto';
  }
  var note = byId('llm-effort-note');
  if (note) note.hidden = view.availableReasoningEffortsSource !== 'fallback';
  showPreset(name);
  var answer = view.answer || {};
  setValue('llm-answer-mode', answer.mode);
  byId('llm-answer-use-dsh').checked = answer.useDsh !== false;
  setValue('llm-answer-topk', answer.candidateTopK);
  setValue('llm-answer-timeout', answer.timeoutMs);
  setValue('llm-answer-citation', answer.citationCheck);
  renderLlmTest(view);
}

function renderLlmTest(view) {
  var lastTest = byId('llm-last-test');
  if (lastTest) {
    if (view.lastTest) {
      var suffix = view.lastTest.detail ? '（' + String(view.lastTest.detail) + '）' : '';
      lastTest.textContent = '最近测试：' + (view.lastTest.ok ? '成功' : '失败')
        + ' · ' + String(view.lastTest.at || '') + suffix;
      lastTest.hidden = false;
    } else {
      lastTest.textContent = '';
      lastTest.hidden = true;
    }
  }
}

function llmTestBody() {
  var body = {
    baseUrl: formValue('llm-base-url'),
    model: formValue('llm-model'),
    apiKeyEnv: formValue('llm-api-key-env'),
    reasoningEffort: formValue('llm-effort')
  };
  var secret = byId('llm-api-key') ? byId('llm-api-key').value : '';
  if (secret !== '') body[KEY_FIELD] = secret;
  return body;
}

function llmSaveBody() {
  var secret = byId('llm-api-key') ? byId('llm-api-key').value : '';
  var body = {
    baseUrl: formValue('llm-base-url'),
    api: 'chat-completions',
    model: formValue('llm-model'),
    reasoningEffort: formValue('llm-effort'),
    apiKeyEnv: formValue('llm-api-key-env'),
    answer: {
      useDsh: byId('llm-answer-use-dsh').checked,
      mode: formValue('llm-answer-mode'),
      citationCheck: formValue('llm-answer-citation')
    },
    expectedDigest: state.configDigest
  };
  // 数字项留空 = 不修改（不要用 Number('') 的 0 去触发服务端校验错误）。
  var topK = formValue('llm-answer-topk');
  if (topK !== '') body.answer.candidateTopK = Number(topK);
  var timeout = formValue('llm-answer-timeout');
  if (timeout !== '') body.answer.timeoutMs = Number(timeout);
  if (secret !== '') body[KEY_FIELD] = secret;
  return body;
}

function clearKeyInput() {
  var input = byId('llm-api-key');
  if (input) input.value = '';
}

async function onLlmTest() {
  clearFieldErrors();
  await request(async function () {
    try {
      var result = await api('POST', '/api/settings/llm/test', llmTestBody());
      var detail = result && result.detail ? '（' + String(result.detail) + '）' : '';
      notice(result && result.ok ? 'ok' : 'warn', [
        '测试连接' + (result && result.ok ? '成功' : '失败')
          + ' · ' + String(result && result.latencyMs !== undefined ? result.latencyMs : '-') + ' ms' + detail
      ]);
      renderLlmTest({ lastTest: Object.assign({ at: new Date().toLocaleString() }, result) });
    } catch (err) {
      // F8：请求结束（含失败）先清空密钥输入，避免明文留在 DOM 里。
      renderLlmTest({ lastTest: { ok: false, at: new Date().toLocaleString() } });
      showRequestError(err);
    } finally {
      clearKeyInput();
      var last = byId('llm-last-test');
      if (last) last.textContent += ' · 已清空密钥输入，保存新密钥前请重新填写。';
    }
  });
}

async function onLlmSave(event) {
  if (event) event.preventDefault();
  clearFieldErrors();
  if (!confirmAction('保存并应用所有工作区的回答模型设置？')) return;
  await request(async function () {
    try {
      var result = await api('PUT', '/api/settings/llm', llmSaveBody());
      clearKeyInput();
      await syncConfigSave(result);
      notice('ok', [result?.noop ? '模型设置未变更。' : '已应用模型设置。']);
      await reloadLlmAndOverview();
    } catch (err) {
      clearKeyInput();
      showRequestError(err);
    }
  });
}

async function onLlmClear() {
  clearFieldErrors();
  var view = state.llm;
  if (!view) return;
  if (!confirmAction('清除本地保存的 API Key？之后只有环境变量方式可用。')) return;
  await request(async function () {
    try {
      var body = {
        baseUrl: view.baseUrl,
        api: 'chat-completions',
        model: view.model,
        reasoningEffort: view.reasoningEffort,
        apiKeyEnv: view.apiKeyEnv,
        clearKey: true,
        expectedDigest: state.configDigest
      };
      var result = await api('PUT', '/api/settings/llm', body);
      clearKeyInput();
      await syncConfigSave(result);
      notice('ok', ['API Key 已清除（密钥来源：' + String(result && result.keySource ? result.keySource : '-') + '）。']);
      await reloadLlmAndOverview();
    } catch (err) {
      showRequestError(err);
    }
  });
}

async function reloadLlmAndOverview() {
  try {
    state.llm = await api('GET', '/api/settings/llm');
    renderLlm();
  } catch (err) {
    showRequestError(err);
  }
  try {
    state.overview = await api('GET', '/api/settings/overview');
    renderStatus();
  } catch (err) {
    showRequestError(err);
  }
}

function bindLlm() {
  byId('llm-provider').addEventListener('change', event => {
    if (provider) drafts[provider] = {
      baseUrl: formValue('llm-base-url'), model: formValue('llm-model'),
      apiKeyEnv: formValue('llm-api-key-env'), reasoningEffort: formValue('llm-effort')
    };
    showPreset(event.target.value);
    byId('llm-effort-note').hidden = true;
  });
  byId('llm-base-url').addEventListener('input', () => { clearKeyInput(); showKeyState(); });
  byId('llm-model').addEventListener('input', () => {
    byId('llm-last-test').hidden = true;
    byId('llm-model').setCustomValidity(provider === 'go' && formValue('llm-model').startsWith('opencode-go/')
      ? '请去掉 opencode-go/ 前缀。' : '');
  });
  var form = byId('llm-form');
  form?.addEventListener('invalid', event => {
    const details = event.target.closest('details');
    if (details) details.open = true;
  }, true);
  if (form) form.addEventListener('submit', function (event) { void onLlmSave(event); });
  var test = byId('llm-test');
  if (test) test.addEventListener('click', function () { if (form.reportValidity()) void onLlmTest(); });
  var clearKey = byId('llm-clear');
  if (clearKey) clearKey.addEventListener('click', function () { void onLlmClear(); });
}

export { renderLlm, bindLlm };
