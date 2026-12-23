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

function renderLlm() {
  var view = state.llm;
  if (!view) return;
  setValue('llm-base-url', view.baseUrl);
  setValue('llm-model', view.model);
  var select = byId('llm-effort');
  if (select) {
    clear(select);
    var efforts = effortOptions(view);
    const labels = { auto: '自动', none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高' };
    for (const effort of efforts) {
      const option = el('option', null, labels[effort] || effort);
      option.value = effort;
      select.append(option);
    }
    select.value = view.reasoningEffort || 'auto';
  }
  var note = byId('llm-effort-note');
  if (note) note.hidden = view.availableReasoningEffortsSource !== 'fallback';
  setValue('llm-api-key-env', view.apiKeyEnv);
  setValue('llm-api-key', '');
  var keyState = byId('llm-key-state');
  if (keyState) keyState.textContent = '密钥：' + keyStateText(view.keyConfigured === true, view.keySource);
  byId('llm-clear').hidden = view.keySource !== 'dpapi';
  var answer = view.answer || {};
  setValue('llm-answer-mode', answer.mode);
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
  var form = byId('llm-form');
  form?.addEventListener('invalid', event => {
    const details = event.target.closest('details');
    if (details) details.open = true;
  }, true);
  if (form) form.addEventListener('submit', function (event) { void onLlmSave(event); });
  var test = byId('llm-test');
  if (test) test.addEventListener('click', function () { void onLlmTest(); });
  var clearKey = byId('llm-clear');
  if (clearKey) clearKey.addEventListener('click', function () { void onLlmClear(); });
}

export { renderLlm, bindLlm };
