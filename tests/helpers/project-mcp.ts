import assert from 'node:assert/strict';

/** 走真实控制台注册，端点必须由服务分配，无需调用 CodeGraph 或写 Agent 配置。 */
export async function registerProjectMcp(baseUrl: string, path: string): Promise<URL> {
  const response = await fetch(new URL('/api/projects/add', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-synaptex-request': '1' },
    body: JSON.stringify({ path }),
  });
  const text = await response.text();
  assert.ok(response.ok, text);
  const project = JSON.parse(text) as { id: string };
  assert.match(project.id, /^[a-f0-9-]{36}$/i);
  return new URL('/mcp/' + project.id, baseUrl);
}
