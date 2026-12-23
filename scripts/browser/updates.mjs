import assert from 'node:assert/strict';
import path from 'node:path';

export async function exercise({ context, output }) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:4318/settings');
  await page.click('#settings-open');
  await page.click('#tab-updates');
  await page.locator('#update-controls').waitFor();
  const version = await page.textContent('#update-version');
  assert.match(version,/Synaptex .+/);
  assert.ok(await page.isVisible('#update-check'));
  await page.uncheck('#auto-check');
  assert.ok(await page.isDisabled('#auto-download'));
  await page.check('#auto-check');
  assert.ok(await page.isEnabled('#auto-download'));
  for (const width of [1280, 360]) {
    await page.setViewportSize({width,height:820});
    assert.ok(await page.locator('#updates').evaluate(node=>node.scrollWidth<=node.clientWidth+1));
    await page.screenshot({ path:path.join(output,'updates-'+width+'.png') });
  }
  assert.deepEqual(errors,[]);
  await page.close();
  return {version,errors};
}
