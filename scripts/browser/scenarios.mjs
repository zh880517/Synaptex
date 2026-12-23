import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startOpenVikingMock } from '../../dist/tests/helpers/openviking-mock.js';
import { makeTempDir, WORKSPACE_ROOT } from '../../dist/tests/helpers/tmp.js';

// 用闸门控制耗时，不猜浏览器加载期间是否仍在重建。
async function backends() {
  const hold = Promise.withResolvers();
  const source = await startOpenVikingMock({ docs: [{
    uri: 'viking://kb/' + 'long-path-'.repeat(16) + 'guide.md',
    content: '## Shared\nAlpha one\n## Shared\nBravo two',
  }] });
  const proxy = createServer(async (req, res) => {
    if (req.url === '/v1/embeddings') {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const { input } = JSON.parse(Buffer.concat(chunks));
      return res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [3, 4] })) }));
    }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'draft-model' }] }));
    if (req.url === '/bad/models') {
      res.statusCode = 401;
      return res.end();
    }
    if (req.url.startsWith('/api/v1/content/read?')) await hold.promise;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = await fetch(source.url + req.url, {
      method: req.method, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(await reply.text());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    base: 'http://127.0.0.1:' + proxy.address().port,
    release: hold.resolve,
    async close() {
      hold.resolve();
      await new Promise(resolve => proxy.close(resolve));
      await source.close();
    },
  };
}

async function ready(page) {
  await page.locator('#llm-save:enabled').waitFor({ state: 'attached' });
  assert.notEqual(await page.inputValue('#llm-model'), '');
}

async function save(page, form, status = 200) {
  const response = page.waitForResponse(r => r.request().method() === 'PUT'
    && new URL(r.url()).pathname === '/api/settings/' + form);
  await page.click('#' + form + '-save');
  assert.equal((await response).status(), status, form);
  await ready(page);
}

async function testDraft(page, base, ok) {
  const url = base + (ok ? '/v1' : '/bad');
  await page.fill('#llm-base-url', url);
  await page.fill('#llm-model', 'draft-model');
  await page.fill('#llm-answer-topk', '9');
  await page.fill('#llm-api-key', 'synthetic-only');
  await page.click('#llm-test');
  await ready(page);
  assert.match(await page.textContent('#llm-last-test'), ok ? /成功/ : /失败/);
  assert.equal(await page.inputValue('#llm-api-key'), '');
  assert.equal(await page.inputValue('#llm-base-url'), url);
  assert.equal(await page.inputValue('#llm-model'), 'draft-model');
  assert.equal(await page.inputValue('#llm-answer-topk'), '9');
}

async function openOverviewPanel(page, id) {
  if (await page.isVisible('#settings-dialog')) await page.click('#settings-close');
  if (!await page.isVisible('#overview')) await page.click('nav [data-app-view="overview"]');
  if (!await page.isVisible('#' + id)) await page.click('#open-' + id);
  await page.locator('#' + id).waitFor();
  assert.equal(await page.getAttribute('#open-' + id, 'aria-expanded'), 'true');
  assert.equal(await page.isVisible('#settings-dialog'), false);
}

async function verifyModels({ page, base, url, writes }) {
  await page.goto(url + '/settings#llm');
  await ready(page);
  const before = writes.length;
  const model = await page.inputValue('#llm-model');
  await page.fill('#llm-api-key', 'synthetic-only');
  await page.selectOption('#llm-provider', 'go');
  assert.equal(await page.inputValue('#llm-api-key'), '');
  assert.equal(await page.inputValue('#llm-base-url'), 'https://opencode.ai/inference/go/openai/v1');
  assert.equal(await page.inputValue('#llm-api-key-env'), 'OPENCODE_API_KEY');
  await page.fill('#llm-model', 'kimi-k3');
  await page.selectOption('#llm-provider', 'strata');
  assert.equal(await page.inputValue('#llm-base-url'), 'http://127.0.0.1:8080/v1');
  await page.selectOption('#llm-provider', 'custom');
  assert.equal(await page.inputValue('#llm-model'), model);
  assert.equal(writes.length, before);
  await page.click('#tab-embedding');
  await page.selectOption('#embedding-provider', 'openai');
  await page.fill('#embedding-model', 'local-vector');
  await page.fill('#embedding-url', base + '/v1');
  await page.click('#embedding-test');
  await ready(page);
  assert.match(await page.textContent('#embedding-result'), /连接正常 · 2 维/);
  await page.click('#tab-retrieval');
  await page.check('input[value="fulltext"]');
  await page.click('#retrieval-save');
  await ready(page);
  await page.click('#tab-embedding');
  assert.equal(await page.inputValue('#embedding-model'), 'local-vector');
  assert.match(await page.textContent('#embedding-current'), /bge-m3.*仅全文/);
  await save(page, 'embedding');
  await page.reload();
  await ready(page);
  assert.match(await page.textContent('#embedding-current'), /local-vector.*2 维.*仅全文/);
  await page.click('#tab-retrieval');
  await page.check('input[value="hybrid"]');
  await page.click('#retrieval-save');
  await ready(page);
  assert.match(await page.textContent('#retrieval-current'), /混合检索/);
}

async function verifyForms({ page, peer, url, base }) {
  await page.bringToFront();
  await page.goto(url + '/settings#llm');
  await ready(page);
  await page.click('#llm-form summary');
  await testDraft(page, base, false);
  await testDraft(page, base, true);
  await peer.goto(url + '/settings#llm');
  await ready(peer);
  await peer.fill('#llm-model', 'stale');
  await openOverviewPanel(page, 'sources');
  await page.fill('#source-project', 'draft-project');
  await page.click('#settings-open');
  await save(page, 'llm');
  await peer.bringToFront();
  await save(peer, 'llm', 409);
  assert.match(await peer.textContent('#flash-dialog'), /其它页面或进程修改/);
  await peer.click('#flash-dialog button');
  await ready(peer);
  assert.equal(await peer.inputValue('#llm-model'), 'draft-model');
  await page.bringToFront();
  await openOverviewPanel(page, 'sources');
  assert.equal(await page.inputValue('#source-project'), 'draft-project');
  await save(page, 'sources');
  await page.click('#settings-open');
  await page.fill('#llm-model', 'second-model');
  await openOverviewPanel(page, 'sources');
  await page.fill('#source-project', 'second-project');
  await save(page, 'sources');
  await page.click('#settings-open');
  assert.equal(await page.inputValue('#llm-model'), 'second-model');
  await save(page, 'llm');
  await page.click('#tab-backups');
  assert.equal(await page.locator('#logs-backup-rows a').count(), 4);
}

async function verifyRebuild({ page, release, service }) {
  await openOverviewPanel(page, 'index');
  await page.click('#sources-rebuild');
  await page.locator('#rebuild-kv').getByText(/running/).waitFor();
  await page.reload();
  await ready(page);
  await page.locator('#rebuild-kv').getByText(/running/).waitFor();
  assert.equal(await page.isDisabled('#sources-rebuild'), true);
  release();
  await page.locator('#rebuild-kv').getByText(/succeeded/).waitFor();
  await page.locator('#rebuild-history-rows tr').first().waitFor();
  assert.equal(await page.isEnabled('#sources-rebuild'), true);
  assert.equal(await page.locator('#rebuild-history-rows tr').count(), 1);
  const index = await fetch(service.url + '/api/index/status').then(r => r.json());
  assert.deepEqual(index, { built: true, documents: 1, sections: 2 });
}

async function theme(page, name) {
  await page.locator('html[data-theme="' + name + '"]').waitFor();
  const expected = name === 'light' ? 'rgb(250, 250, 250)' : 'rgb(18, 18, 18)';
  assert.equal(await page.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), expected);
}

async function switchTo(page, name) {
  await page.click('input[name="syn-theme"][value="' + name + '"] + span');
  await theme(page, name);
}

async function checkPanel(page, tab) {
  const overflow = await page.locator('#settings-dialog').evaluate(dialog => {
    const areas = [
      document.documentElement, dialog, dialog.querySelector('.syn-panels'),
      dialog.querySelector('[data-tabpanel]:not([hidden])'),
      ...dialog.querySelectorAll('.syn-log-list, .syn-log-tail'),
    ];
    return areas.filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.id || el.className, el.scrollWidth, el.clientWidth]);
  });
  assert.deepEqual(overflow, [], tab + ' 可视区域不应横向滚动');
}

async function verifyThemes({ page, peer, url, shot, writes }) {
  await page.locator('#source-summary').filter({ hasText: '1 篇文档' }).waitFor();
  await page.click('nav [data-app-view="search"]');
  await page.fill('#service-search-query', 'Shared');
  await page.click('#service-search-submit');
  await page.getByText('Bravo two').waitFor();
  await peer.bringToFront();
  await peer.goto(url);
  await peer.fill('#query', 'Shared');
  await peer.click('#submit');
  await peer.getByText('Bravo two').waitFor();
  const link = await peer.locator('.result').filter({ hasText: 'Bravo two' }).locator('a').getAttribute('href');
  const section = await fetch(url + link).then(r => r.json());
  assert.equal(section.text, 'Bravo two');
  await page.bringToFront();
  const before = writes.length;
  await page.click('#settings-open');
  assert.equal(new URL(page.url()).hash, '#llm');
  await page.click('#tab-llm');
  await page.fill('#llm-model', 'theme-draft');
  await theme(page, 'dark');
  await switchTo(page, 'light');
  await theme(peer, 'light');
  await page.keyboard.press('ArrowRight');
  await theme(page, 'dark');
  await theme(peer, 'dark');
  assert.equal(await page.inputValue('#llm-model'), 'theme-draft');
  assert.equal(await page.isVisible('#llm'), true);
  for (const width of [1280, 768, 390, 320]) {
    const size = { width, height: width >= 768 ? 900 : 740 };
    await page.setViewportSize(size);
    await peer.setViewportSize(size);
    for (const name of ['light', 'dark']) {
      await switchTo(page, name);
      await theme(peer, name);
      await page.click('#settings-close');
      await page.click('#app-status');
      await page.locator('#status-dialog #status').waitFor();
      assert.equal(await page.isVisible('#settings-dialog'), false);
      assert.equal(new URL(page.url()).hash, '#status');
      assert.ok(await page.locator('#status-dialog .syn-panels').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      if (width === 1280 || width === 320) await shot(page, name + '-' + width + '-status');
      await page.keyboard.press('Escape');
      await page.locator('#status-dialog').waitFor({ state: 'hidden' });
      assert.equal(new URL(page.url()).hash, '#search');
      await page.click('#settings-open');
      assert.equal(await page.inputValue('#llm-model'), 'theme-draft');
      for (const tab of ['llm', 'embedding', 'retrieval', 'backups', 'updates', 'logs']) {
        await page.click('#tab-' + tab);
        assert.equal(await page.isVisible('#' + tab), true);
        const fits = await page.locator('#settings-dialog').evaluate(dialog => {
          const rect = dialog.getBoundingClientRect();
          return rect.x > 0 && rect.y > 0 && rect.right < innerWidth && rect.bottom < innerHeight
            && dialog.scrollWidth <= dialog.clientWidth && dialog.scrollHeight <= dialog.clientHeight;
        });
        assert.ok(fits, name + '/' + width + '/' + tab);
        await checkPanel(page, name + '/' + width + '/' + tab);
        if ((tab === 'embedding' || tab === 'retrieval') && (width === 1280 || width === 320)) {
          await shot(page, name + '-' + width + '-' + tab);
        }
        if (tab === 'llm' && (width === 1280 || width === 320)) await shot(page, name + '-' + width + '-model');
      }
      assert.equal(await peer.isVisible('text=Bravo two'), true);
      assert.ok(await peer.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width === 1280 || width === 320) {
        const log = page.locator('.syn-log-text').filter({ hasText: 'long-log-' });
        await log.evaluate(el => el.scrollIntoView({ block: 'center' }));
        assert.ok(await log.isVisible());
        await shot(page, name + '-' + width + '-logs');
        await peer.bringToFront();
        await shot(peer, name + '-' + width + '-search');
        await page.bringToFront();
      }
    }
  }
  await page.keyboard.press('Escape');
  await page.locator('#settings-dialog').waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).hash, '#search');
  assert.equal(await page.isVisible('text=Bravo two'), true);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await ready(page);
  await theme(page, 'dark');
  assert.equal(writes.length, before, '主题与导航不能触发写操作');
}

async function checkOverview(page, label) {
  const overflow = await page.evaluate(() => [document.documentElement, document.querySelector('#overview'),
    document.querySelector('#shared-library'), document.querySelector('.overview-editor:not([hidden])')]
    .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.tagName));
  assert.deepEqual(overflow, [], label);
}

async function verifySourceEditors({ page, shot, writes }) {
  const before = writes.length;
  for (const width of [1280, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width >= 768 ? 900 : 740 });
    for (const name of ['light', 'dark']) {
      await page.click('#settings-open');
      await switchTo(page, name);
      await openOverviewPanel(page, 'sources');
      const address = await page.inputValue('#source-base-url');
      const root = await page.inputValue('#source-kb-uri');
      await page.selectOption('#source-type', 'markdown');
      assert.equal(await page.isVisible('#source-base-url'), false);
      assert.equal(await page.inputValue('#source-kb-uri'), '');
      await page.fill('#source-kb-uri', 'directory-draft');
      await checkOverview(page, name + '/' + width + '/markdown');
      await page.selectOption('#source-type', 'remote');
      assert.equal(await page.inputValue('#source-base-url'), address);
      assert.equal(await page.inputValue('#source-kb-uri'), root);
      await page.selectOption('#source-type', 'markdown');
      assert.equal(await page.inputValue('#source-kb-uri'), 'directory-draft');
      await page.fill('#source-kb-uri', '');
      await page.selectOption('#source-type', 'remote');
      await page.check('#sources-mode-multi');
      await checkOverview(page, name + '/' + width + '/multi');
      await page.click('#sources-add-local');
      await page.fill('#source-1-id', 'extra');
      await page.fill('#source-1-kbUri', 'local-draft');
      await page.selectOption('#source-1-type', 'remote');
      assert.equal(await page.inputValue('#source-1-kbUri'), '');
      await page.selectOption('#source-1-type', 'markdown');
      assert.equal(await page.inputValue('#source-1-kbUri'), 'local-draft');
      await checkOverview(page, name + '/' + width + '/extra');
      await page.locator('.source-entry').last().getByText('删除').click();
      await page.check('#sources-mode-single');
      if (width === 1280 || width === 320) await shot(page, name + '-' + width + '-sources');
      await openOverviewPanel(page, 'index');
      await checkOverview(page, name + '/' + width + '/index');
    }
  }
  assert.equal(writes.length, before, '切换来源、分区与主题不触发保存或重建');
}

async function verifyWorkspaceAndLogs({ page, dataDir, shot }) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openOverviewPanel(page, 'workspaces');
  await page.click('#workspaces-add');
  const workspace = path.join(dataDir, 'project-long-name-'.repeat(8));
  await page.fill('.syn-workspace-path', 'relative');
  await save(page, 'workspaces', 400);
  assert.equal(await page.getAttribute('.syn-workspace-path', 'aria-invalid'), 'true');
  await page.fill('.syn-workspace-path', workspace);
  await save(page, 'workspaces');
  await page.click('#workspaces-refresh');
  await ready(page);
  assert.equal(await page.inputValue('.syn-workspace-path'), workspace);
  assert.equal(await page.locator('.syn-workspace-preview').textContent(), workspace);
  assert.equal(await page.inputValue('#workspaces-rows select'), 'default');
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 740 : 900 });
    for (const name of ['light', 'dark']) {
      await page.click('#settings-open');
      await switchTo(page, name);
      await page.click('#settings-close');
      await checkOverview(page, name + '/' + width + '/workspace');
      await shot(page, name + '-' + width + '-workspace');
    }
  }
  await page.click('#settings-open');
  await page.click('#tab-logs');
  await page.route('**/api/logs?*', route => route.fulfill({ status: 503,
    json: { error: { message: '模拟日志源暂时不可用' } } }), { times: 1 });
  await page.click('#logs-refresh');
  await ready(page);
  assert.match(await page.textContent('#logs-error'), /模拟日志源暂时不可用/);
  assert.equal(await page.isVisible('#logs-empty'), false);
  assert.equal(await page.locator('#logs-backup-rows a').count(), 4);
  for (const name of ['light', 'dark']) {
    await switchTo(page, name);
    await page.locator('#logs-error').scrollIntoViewIfNeeded();
    await shot(page, name + '-error');
  }
  await page.click('#logs-refresh');
  await ready(page);
  assert.equal(await page.isVisible('#logs-error'), false);
  assert.match(await page.textContent('#logs-lines'), /long-log/);
  await page.click('#logs summary');
  await page.locator('#logs-file-rows').waitFor();
  assert.equal(await page.locator('#logs-file-rows button:enabled').count(), 0);
}

async function verifyStorageAndDirectLink({ context, url }) {
  const page = await context.newPage();
  const requests = [];
  page.on('request', r => requests.push(new URL(r.url()).pathname));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
  });
  await page.goto(url + '/settings#workspaces');
  await ready(page);
  assert.equal(await page.isVisible('.syn-workspace-path'), true);
  await theme(page, 'dark');
  await page.click('#settings-open');
  await switchTo(page, 'light');
  await page.click('#settings-close');
  assert.equal(new URL(page.url()).hash, '#workspaces');
  assert.equal(requests.filter(p => p === '/api/settings/openviking-memory').length, 0);
  assert.equal(requests.filter(p => p === '/api/settings/workspaces').length, 1);
  assert.equal(requests.filter(p => p === '/api/settings/sources').length, 1);
  for (const [hash, visible] of [['sources', 'sources'], ['rebuild-status', 'index'], ['rebuild-history', 'index'], ['memory', 'memory-refresh']]) {
    await page.goto(url + '/settings#' + hash);
    await page.locator('#' + visible).waitFor();
    assert.equal(await page.isVisible('#settings-dialog'), hash === 'memory');
  }
  await page.locator('#memory-kv dt').first().waitFor();
  await page.route('**/api/settings/sources', async route => {
    const original = await route.fetch();
    const view = await original.json();
    view.mode = 'multi';
    view.index.bySource.push({ id: 'obsolete', configured: false, enabled: false, indexed: true });
    await route.fulfill({ response: original, json: view });
  });
  await page.goto(url + '/settings?fixture=multi#index');
  await ready(page);
  assert.equal(await page.locator('#sources-index-rows button').count(), 1);
  assert.equal(await page.locator('#sources-index-rows tr').last().locator('button').count(), 0);
  await openOverviewPanel(page, 'sources');
  await page.fill('#source-0-id', 'draft-only');
  await openOverviewPanel(page, 'index');
  assert.equal(await page.locator('#sources-index-rows tr').first().locator('td').first().textContent(), 'default');
  await page.close();
}

async function verifyWorkspaceDocuments({ page, url, sandbox, shot }) {
  const query = 'BattleRules';
  function checkout(name, marker) {
    const root = makeTempDir(name + '-', sandbox);
    mkdirSync(path.join(root, '.synaptex'));
    writeFileSync(path.join(root, '.synaptex', 'config.json'), JSON.stringify({
      version: 1, include: ['*.md'],
    }));
    writeFileSync(path.join(root, '规则.md'), [
      '# ' + query + ' ' + marker, '',
      '当前规则为 **' + marker + '**。', '',
      '| 属性 | 值 |', '| --- | --- |', '| 分支 | ' + marker + ' |', '',
      '```js', 'const branch = "' + marker + '";', '```', '',
      '<img src="must-not-load.png">', '',
    ].join('\n'));
    return root;
  }
  const main = checkout('main', 'AmberFox');
  const release = checkout('release', 'BlueCrane');
  for (const workspace of [release, main]) {
    const response = await fetch(url + '/api/workspace-docs/search', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
      body: JSON.stringify({ workspace, query }),
    });
    assert.equal(response.status, 200, await response.text());
  }
  await page.bringToFront();
  await page.goto(url + '/settings#search');
  await ready(page);
  const select = page.locator('#service-search-workspace');
  const option = select.locator('option').filter({ hasText: path.basename(release) });
  await option.waitFor({ state: 'attached' });
  assert.equal(await select.locator('option[value="manual"]').count(), 0);
  assert.equal(await page.locator('#service-workspace-path').count(), 0);
  await select.selectOption(main);
  const results = page.locator('#service-search-results');
  const preview = page.locator('#service-document-body');
  async function searchAndRead(marker, excluded) {
    await page.fill('#service-search-query', query);
    await page.click('#service-search-submit');
    const hit = results.locator('li').filter({ hasText: marker });
    await hit.waitFor();
    assert.ok(!(await results.textContent()).includes(excluded));
    await hit.locator('.syn-document-link').click();
    await preview.locator('h1').filter({ hasText: marker }).waitFor();
    assert.equal(await page.textContent('#service-document-path'), '规则.md');
    assert.equal(await preview.locator('strong').textContent(), marker);
    assert.deepEqual(await preview.locator('table th').allTextContents(), ['属性', '值']);
    assert.deepEqual(await preview.locator('table td').allTextContents(), ['分支', marker]);
    assert.equal((await preview.locator('pre code').textContent()).trim(), 'const branch = "' + marker + '";');
    assert.equal(await preview.locator('img').count(), 0);
    assert.ok(!(await preview.textContent()).includes(excluded));
  }
  await searchAndRead('AmberFox', 'BlueCrane');
  assert.equal(await select.inputValue(), main);
  await shot(page, 'workspace-document-main');
  await page.click('#service-document-back');
  await results.waitFor();
  await select.selectOption(release);
  assert.equal(await page.isVisible('#service-document'), false);
  assert.equal(await results.locator('li').count(), 0);
  await searchAndRead('BlueCrane', 'AmberFox');
  await shot(page, 'workspace-document-release');
  await select.selectOption(main);
  assert.equal(await preview.textContent(), '');
  assert.equal(await results.locator('li').count(), 0);
}

async function verifyProjectOverview({ page, url, sandbox, shot }) {
  await page.setViewportSize({ width: 1240, height: 850 });
  await page.goto(url + '/settings');
  await ready(page);
  assert.equal(await page.locator('.syn-topbar [aria-controls="settings-dialog"]').count(), 1);
  await page.click('#app-search-jump');
  await page.fill('#app-command-input', '服务状态');
  await page.press('#app-command-input', 'Enter');
  await page.locator('#status-dialog #status').waitFor();
  await page.click('#status-close');
  await page.click('#settings-open');
  assert.equal(await page.isVisible('#llm'), true);
  await page.fill('#llm-model', 'preserve-draft');
  await page.click('#settings-close');
  await page.click('#app-status');
  await page.click('#status-refresh');
  await page.click('#status-close');
  await page.click('#settings-open');
  assert.equal(await page.inputValue('#llm-model'), 'preserve-draft');
  await page.click('#settings-close');
  await page.goto(url + '/settings#status');
  await ready(page);
  await page.click('#status-dialog a[href="#logs"]');
  await page.locator('#settings-dialog #logs').waitFor();
  assert.equal(await page.isVisible('#status-dialog'), false);
  assert.equal(new URL(page.url()).hash, '#logs');
  await page.click('#settings-close');
  const main = makeTempDir('main-', sandbox);
  const other = makeTempDir('release-', sandbox);
  mkdirSync(path.join(main, 'docs'));
  writeFileSync(path.join(main, 'docs', 'hello.md'), '# Sample\n\nIndexed on selection');
  for (const dir of ['.codex', '.claude', '.agents']) mkdirSync(path.join(main, dir));
  writeFileSync(path.join(main, 'sample.ts'), 'export const double = (n: number) => n * 2;');
  const folderEntry = name => page.locator('#folder-entries').getByRole('button', { name, exact: true });
  const accept = async expected => {
    await page.locator('#folder-accept:enabled').waitFor();
    assert.equal(await page.inputValue('#folder-location'), expected);
    await page.click('#folder-accept');
    await page.locator('#folder-browser').waitFor({ state: 'hidden' });
  };
  // 任何退回宿主弹窗的请求都不应真的启动系统对话框。
  await page.route('**/api/projects/pick-folder', route => route.abort());
  const add = async (root, name) => {
    await page.click('#project-add');
    await page.click('#project-browse');
    await page.fill('#folder-location', sandbox);
    await page.press('#folder-location', 'Enter');
    await folderEntry(path.basename(root)).click();
    await accept(root);
    assert.equal(await page.inputValue('#project-path'), root);
    assert.equal(await page.getAttribute('#project-name', 'placeholder'), path.basename(root));
    await page.click('#project-browse');
    await page.click('#folder-cancel');
    assert.equal(await page.inputValue('#project-path'), root);
    await shot(page, 'project-browse');
    await page.fill('#project-name', name);
    await page.click('#project-save');
    await page.locator('#project-root').filter({ hasText: root }).waitFor();
    await page.locator('#project-details').waitFor();
  };
  await add(main, '主干文档');
  assert.equal(await page.textContent('#project-current'), '主干文档');
  if (process.env.SYNAPTEX_TEST_GRAPH === '1') {
    const done = page.waitForResponse(r => r.url().endsWith('/api/projects/graph'), { timeout: 120000 });
    await page.click('#graph-enable');
    await page.locator('#graph-state').filter({ hasText: '初始化中' }).waitFor();
    const graph = await (await done).json();
    assert.equal(graph.enabled, true, JSON.stringify(graph));
    await page.locator('#graph-state').filter({ hasText: '已启用' }).waitFor();
  }
  const configFile = path.join(main, '.synaptex/config.json');
  await page.click('#folder-edit');
  await page.click('#folder-browse');
  await folderEntry('docs').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.inputValue('#project-folder'), '');
  assert.equal(existsSync(configFile), false);
  await page.click('#folder-browse');
  await folderEntry('docs').click();
  await accept(path.join(main, 'docs'));
  assert.equal(await page.inputValue('#project-folder'), path.join(main, 'docs'));
  assert.equal(existsSync(configFile), false);
  await page.click('#project-save');
  await page.locator('#project-docs').filter({ hasText: 'docs · 1 篇文档' }).waitFor();
  assert.ok(existsSync(path.join(main, '.synaptex/index.db')));
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')).include, ['docs/**/*.md']);
  assert.equal(await page.textContent('#docs-state'), '自动同步');
  assert.match(await page.textContent('#project-docs'), /自动监听.*最近同步/);
  assert.equal(await page.isVisible('#docs-sync'), false);
  await page.click('#docs-more summary');
  assert.equal(await page.textContent('#docs-sync'), '重新同步');
  const synced = page.waitForResponse(r => r.url().endsWith('/api/projects/sync'));
  await page.click('#docs-sync');
  assert.equal((await synced).status(), 200);
  const outside = makeTempDir('published-', sandbox);
  writeFileSync(path.join(outside, 'hello.md'), '# External\n\nPublished');
  writeFileSync(path.join(outside, '.synaptex-revision'), '12345678-1234-4123-8123-123456789abc');
  const initial = readFileSync(configFile, 'utf8');
  await page.click('#source-add');
  await page.locator('#project-folder').waitFor();
  assert.equal(await page.textContent('#project-title'), '添加来源');
  await page.fill('#project-folder', 'missing-path');
  await page.click('#project-save');
  await page.locator('#project-error').filter({ hasText: '不存在' }).waitFor();
  assert.equal(await page.inputValue('#project-folder'), 'missing-path');
  await page.click('#project-close');
  assert.equal(readFileSync(configFile, 'utf8'), initial);
  await page.click('#source-add');
  await shot(page, 'project-manual-source');
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 680 });
  await page.click('#folder-browse');
  await folderEntry('docs').waitFor();
  assert.ok(await page.locator('#folder-browser').evaluate(el => el.scrollWidth <= el.clientWidth));
  await shot(page, 'project-folder-mobile');
  await page.click('#folder-cancel');
  await page.setViewportSize(originalViewport);
  await page.click('#folder-browse');
  await folderEntry('docs').waitFor();
  await page.click('#folder-parent');
  await folderEntry(path.basename(outside)).waitFor();
  await page.fill('#folder-filter', 'published-');
  await folderEntry(path.basename(outside)).waitFor();
  assert.equal(await page.locator('#folder-entries button').count(), 1);
  await shot(page, 'project-folder-browser');
  await folderEntry(path.basename(outside)).click();
  await accept(outside);
  assert.equal(await page.inputValue('#project-folder'), outside);
  assert.equal(readFileSync(configFile, 'utf8'), initial);
  await page.click('#folder-browse');
  await page.click('#folder-workspace');
  await folderEntry('docs').waitFor();
  await page.click('#folder-cancel');
  assert.equal(await page.inputValue('#project-folder'), outside);
  await page.fill('#project-folder', '"' + outside + '"');
  await page.click('#project-save');
  const sources = page.locator('#document-sources');
  await sources.getByText(path.basename(outside), { exact: true }).waitFor();
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.deepEqual(config.sources[0].include, ['docs/**/*.md']);
  assert.equal(config.sources[1].root, outside);
  assert.equal(config.sources[1].sync, 'publish');
  await page.click('#docs-more summary');
  await page.click('#docs-sync');
  await page.locator('#project-docs').filter({ hasText: '2 篇文档' }).waitFor();
  assert.match(await sources.textContent(), /按批发布 · 发布后首次查询自动同步/);
  await shot(page, 'project-sources');
  assert.match(await page.textContent('#source-scope'), /只查工作区文档/);
  await openOverviewPanel(page, 'sources');
  await page.selectOption('#source-type', 'markdown');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.ok(await page.locator('.syn-topbar').evaluate(header => header.getBoundingClientRect().top === 0));
  assert.ok(await page.locator('#sources-save').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  await shot(page, 'project-shared-source');
  await page.click('#open-sources');
  await sources.getByText('撤销授权').click();
  await page.locator('#docs-state').filter({ hasText: '待授权' }).waitFor();
  assert.ok(await page.isDisabled('#docs-sync'));
  await sources.getByText('选择目录授权').click();
  await page.locator('#project-folder').waitFor();
  assert.equal(await page.inputValue('#project-folder'), outside);
  await page.click('#project-save');
  await sources.getByText('撤销授权').waitFor();
  const externalRow = sources.locator('.project-row').filter({ hasText: path.basename(outside) });
  await externalRow.getByText('更换文件夹').click();
  await page.locator('#project-folder').waitFor();
  assert.equal(await page.inputValue('#project-folder'), outside);
  await page.click('#project-close');
  await externalRow.getByText('移除').click();
  await page.locator('#project-docs').filter({ hasText: '1 篇文档' }).waitFor();
  assert.ok(existsSync(path.join(outside, 'hello.md')));
  for (const agent of ['codex', 'claude', 'agents']) {
    const button = page.locator('[data-agent="' + agent + '"]');
    await button.click();
    await button.waitFor({ state: 'detached' });
  }
  await page.locator('#agent-count').filter({ hasText: '3 / 3' }).waitFor();
  await add(other, '');
  assert.equal(await page.textContent('#project-current'), path.basename(other));
  await page.locator('#open-mcp').waitFor();
  assert.equal(await page.locator('#project-agents .project-row').count(), 0);
  mkdirSync(path.join(other, '.codex'));
  await page.click('#project-refresh');
  await page.locator('#agent-count').filter({ hasText: '0 / 1' }).waitFor();
  assert.deepEqual(await page.locator('#project-agents strong').allTextContents(), ['Codex']);
  assert.equal(await page.isVisible('#project-agents-hint'), false);
  await page.getByRole('button', { name: '查看 Codex 配置' }).click();
  assert.match(await page.textContent('#agent-dialog-snippet'), /mcp_servers.synaptex/);
  assert.match(await page.textContent('#agent-dialog-snippet'), /mcp-stdio\.js/);
  await page.click('#agent-dialog-close');
  await openOverviewPanel(page, 'workspaces');
  await page.click('#workspaces-current');
  await page.click('#workspaces-current');
  assert.deepEqual(await page.locator('.syn-workspace-path').evaluateAll(inputs => inputs.map(input => input.value)).then(v => v.slice(1)), [other]);
  await page.click('#open-workspaces');
  await shot(page, 'project-single-agent');
  await page.click('#project-toggle');
  await shot(page, 'project-list');
  await page.fill('#project-filter', '主干');
  assert.equal(await page.locator('#project-list button').count(), 1);
  await page.click('#project-list button');
  await page.reload();
  await page.locator('#agent-count').filter({ hasText: '3 / 3' }).waitFor();
  assert.equal(await page.inputValue('#service-search-workspace'), main);
  await shot(page, 'project-overview');
  await page.click('[data-app-view="search"]');
  await page.selectOption('#service-search-workspace', other);
  assert.equal(await page.textContent('#project-current'), path.basename(other));
  await page.selectOption('#service-search-workspace', main);
  await page.click('[data-app-view="overview"]');
  await page.locator('#project-details').waitFor();
  assert.equal(await page.textContent('#project-current'), '主干文档');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(page, 'project-mobile');
  await page.click('#project-edit');
  await page.fill('#project-name', '新名称');
  await page.click('#project-save');
  await page.locator('#project-current').filter({ hasText: '新名称' }).waitFor();
  await page.locator('#agent-count').filter({ hasText: '3 / 3' }).waitFor();
  await openOverviewPanel(page, 'mcp');
  assert.match(await page.textContent('#mcp-endpoint'), /\/mcp\/[a-f0-9-]{36}$/);
  assert.match(await page.textContent('#mcp-snippet'), /command = .*node/);
  assert.equal(JSON.parse(await page.textContent('#mcp-json')).mcpServers.synaptex.type, 'stdio');
  const endpoint = await page.textContent('#mcp-endpoint');
  await page.reload();
  await page.locator('#mcp').waitFor();
  assert.equal(await page.textContent('#mcp-endpoint'), endpoint);
  assert.equal(await page.isVisible('#settings-dialog'), false);
  await page.click('#open-mcp');
  await page.click('#project-edit');
  await page.click('#project-remove');
  await page.locator('#project-root').filter({ hasText: other }).waitFor();
  await page.locator('#agent-count').filter({ hasText: '0 / 1' }).waitFor();
  await openOverviewPanel(page, 'mcp');
  assert.notEqual(await page.textContent('#mcp-endpoint'), endpoint);
}

export async function exercise({ context, output, packageDir, sandbox }) {
  const dist = file => import(pathToFileURL(path.join(packageDir, 'dist/src', file)));
  const { defaultConfig } = await dist('config.js');
  const { startService } = await dist('service/index.js');
  const { createMemorySecretStore } = await dist('settings/llm-secret-store.js');
  const dataDir = makeTempDir('data-', sandbox);
  context.setDefaultTimeout(12_000);
  const errors = [];
  const writes = [];
  context.on('page', p => {
    p.on('dialog', d => d.accept());
    p.on('pageerror', err => errors.push(err.message));
    p.on('request', r => { if (r.method() !== 'GET') writes.push(r.method() + ' ' + new URL(r.url()).pathname); });
  });
  const page = await context.newPage();
  const peer = await context.newPage();
  const shot = (p, name) => p.screenshot({ path: path.join(output, name + '.png') });
  const { base, close, release } = await backends();
  let service;
  try {
    const config = defaultConfig();
    config.openviking = { baseUrl: base, kbUri: 'viking://kb', project: 'initial-project' };
    Object.assign(config.llm, { baseUrl: base + '/initial', apiKeyEnv: 'SYNAPTEX_BROWSER_TEST_KEY' });
    writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config));
    service = await startService({ dataDir, port: 0, host: '127.0.0.1',
      secretStore: createMemorySecretStore(), openvikingMemory: { home: dataDir, env: {} }, log: null });
    const { url } = service;
    service.logs.error('long-log-' + 'x'.repeat(290));
    if (process.env.SYNAPTEX_TEST_PRE_F3 === '1') {
      const body = execFileSync('git', ['show', '8d8dde2:web/console.js'], { cwd: WORKSPACE_ROOT });
      await page.route('**/console.js', route => route.fulfill({ contentType: 'text/javascript', body }), { times: 1 });
    }
    const args = { page, peer, base, url, service, release, dataDir, shot, writes, context, sandbox };
    const passed = [];
    for (const scenario of [verifyForms, verifyRebuild, verifyThemes, verifySourceEditors, verifyWorkspaceAndLogs,
      verifyStorageAndDirectLink, verifyWorkspaceDocuments, verifyProjectOverview, verifyModels]) {
      await scenario(args);
      assert.deepEqual(errors, []);
      passed.push(scenario.name);
      console.log('PASS', scenario.name);
    }
    assert.equal(writes.includes('POST /api/projects/pick-folder'), false);
    assert.ok(writes.includes('POST /api/projects/folders'));
    assert.equal(writes.filter(r => r === 'POST /api/index/rebuild').length, 1);
    assert.equal(writes.filter(r => r === 'PUT /api/settings/workspaces').length, 2);
    return { passed, writes };
  } catch (err) {
    await shot(page, 'failure');
    console.error({ errors, writes });
    throw err;
  } finally {
    release();
    await service?.close();
    await close();
  }
}
