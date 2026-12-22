/** 写接口自定义头（与 src/server/csrf.ts 同名）。 */
var REQUEST_HEADER = 'X-Synaptex-Request';

// ---------------------------------------------------------------------------
// 网络出口（唯一）：自动加 JSON 头与 CSRF 头，解析 `{error:{code,message,fields?}}`
// ---------------------------------------------------------------------------

function requestFailure(message, status, code, fields) {
  var err = new Error(message);
  err.status = status;
  err.code = code;
  err.fields = fields;
  return err;
}

function describeError(err) {
  if (err && typeof err.message === 'string' && err.message !== '') return err.message;
  return String(err);
}

async function api(method, path, body, options) {
  var opts = options || {};
  var init = { method: method, headers: { accept: 'application/json' } };
  init.headers[REQUEST_HEADER] = '1';
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (opts.signal !== undefined) init.signal = opts.signal;

  var response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    // 中止（AbortController 超时）必须保留原名，供调用方走专用提示（F1）；其余包成可读错误。
    if (err && err.name === 'AbortError') throw err;
    throw requestFailure('请求失败：' + describeError(err), 0, '', []);
  }
  var text = '';
  try {
    text = await response.text();
  } catch (err) {
    text = '';
  }
  var payload = null;
  if (text !== '') {
    try {
      payload = JSON.parse(text);
    } catch (err) {
      payload = null;
    }
  }
  if (response.ok === false) {
    var bodyError = payload !== null && typeof payload === 'object' && payload.error !== null
      && typeof payload.error === 'object' ? payload.error : {};
    var fields = Array.isArray(bodyError.fields) ? bodyError.fields : [];
    var message = typeof bodyError.message === 'string' && bodyError.message !== ''
      ? bodyError.message
      : '请求失败：HTTP ' + response.status;
    throw requestFailure(message, response.status, typeof bodyError.code === 'string' ? bodyError.code : '', fields);
  }
  return payload;
}

export { describeError, api };
