/** 本地检索页（`web/index.html`）读取。 */
import { readFile } from 'node:fs/promises';

/**
 * 编译后位于 `dist/src/server/static.js`：向上三级 = 仓库根，`web/index.html`。
 * （拆分前 `src/http.ts` 编到 `dist/src/http.js`，只需向上两级。）
 */
const INDEX_HTML_PATH = new URL('../../../web/index.html', import.meta.url);

export function readIndexHtml(): Promise<string> {
  return readFile(INDEX_HTML_PATH, 'utf8');
}
