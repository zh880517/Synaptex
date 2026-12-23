// 开发评测：先 npm run build，再 node tests/workspace-doc-quality.mjs [--hybrid]。
// 同一份项目文档快照，先测已有资料，再加入 Skill 维护的主题文档。所有写入仅在隔离目录。
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultConfig } from '../dist/src/config.js';
import { WorkspaceKnowledge } from '../dist/src/workspace/knowledge.js';
import { parseSections } from '../dist/src/kb/section.js';
import { cleanupTempDir, makeTempDir, WORKSPACE_ROOT } from '../dist/tests/helpers/tmp.js';

// 试写前确定问题。按同一章节中是否具备必要的依据筛查，语义正确性另行核对。
const cases = [
  ['怎么让新项目自己建立知识库', [/\.synaptex\/config\.json/, /首次|第一次/, /建库|索引|创建/]],
  ['release 和主干目录会相互搜到吗', [/工作区|目录/, /隔离|独立|互不|不共享/, /分支|检出/]],
  ['不想把旧的设计稿搜出来怎么设置', [/exclude/, /include/]],
  ['不安装 Ollama 能搜吗', [/向量|Ollama/i, /全文/, /补|重试|恢复/]],
  ['服务停止时更新了文件，重开后数据会不会旧', [/工作区/, /重启|重新|下次|再次/, /校验|对账|扫描|比对/]],
  ['怎么在后台切换到另一个项目查文档', [/工作区/, /服务台|后台|检索页/, /选择|切换|下拉/, /路径|目录/]],
  ['怎样查看带格式的完整文档', [/预览|渲染/, /点击|单击|点开|打开|点选|选择/, /标题|章节|命中/]],
  ['预览里为什么不显示远程图片', [/图片|图像/, /外部|加载|文字|文本/]],
  ['文档改完后点旧结果提示 ECONFLICT 怎么办', [/预览/, /重新检索|重新搜索|再查/, /过期|变更|失效|409|ECONFLICT/]],
  ['怎样关闭自动监听', [/监听/, /删除|移除|移走/, /配置|config.json/, /停止|关闭|释放/]],
  ['工作区为什么不再走代码查证', [/工作区/, /跳过|不再|不要求|只查/, /代码|CodeGraph/, /映射|全局/, /配置|config.json/]],
  ['工作区列表为什么在重启服务后变空了', [/工作区/, /列表|最近|近期|下拉/, /重启|进程|本次/, /路径|访问/]],
];
const followups = [
  ['第一次让 Synaptex 查项目里的说明文档，要去哪儿设置？', [/\.synaptex\/config\.json/, /include/, /首次|第一次/, /注册|添加知识源/]],
  ['同一个项目开了两个分支，怎么保证搜出来的内容不会串？', [/分支/, /目录/, /隔离|独立|互不/]],
  ['重启服务后，之前搜过的项目怎么从下拉框里消失了？', [/列表|下拉/, /本次|重启|进程/, /绝对路径/]],
  ['我想让 AI 只根据这个项目的文档回答，应该怎么问？', [/synaptex_answer/, /workspace/, /文档/, /全局/, /跳过|不再|只查/]],
  ['刚写好的文档搜不到，是不是得点重建索引？', [/自动/, /重建/, /include/, /exclude/]],
  ['两兆的说明书明明能搜到，为什么点进去打不开？', [/8 MiB/, /1 MiB/, /预览/, /路径/]],
  ['本地向量模型没开，还能搜项目文档吗？', [/全文/, /Ollama/i, /补齐|重试/]],
  ['之前配好的知识库组现在不生效了，怎么切回去？', [/映射/, /删除|移除|移走/, /代码/, /config.json/]],
];
// 开发资料改为反向断言，另测当前指南覆盖的运行问题。
const controls = [
  ['我想关闭自动下载，只保留每隔几小时检查更新', [/关于与更新/, /6 小时/, /关闭自动下载/]],
  ['升级失败怎么回退到旧版本', [/版本历史/, /回退/, /健康检查/]],
  ['小改动也要重新下载整个运行时吗', [/运行时/, /组件/, /SHA-256/]],
  ['测试版勾选了自动检查为什么还不能更新', [/测试版/, /发布源/, /正式签名版/, /公钥/]],
  ['从预览版换回稳定版会自动降级吗', [/预览版/, /稳定版/, /发布序号/, /版本历史/]],
  ['如何给回答模型配置 OpenCode Go 订阅', [/OpenCode Go/, /OPENCODE_API_KEY/, /模型 ID/]],
  ['Strata 只打算本地问答，怎么连', [/Strata/, /8080/, /模型 ID/]],
  ['想换本机向量服务，在哪里检测维度', [/向量模型/, /检测维度/, /Ollama/, /embeddings/i]],
  ['怎么暂停生成向量只用关键词查文档', [/检索策略/, /仅全文/, /保留/]],
  ['如何看向量索引覆盖率并强制重建', [/覆盖率/, /片段/, /重建/]],
  ['以前设置里的知识源现在去哪里改', [/概览/, /全局知识源/, /配置来源/]],
  ['在哪里把已有的库绑定到当前项目', [/工作区映射/, /填入当前工作区/, /保存/]],
  ['旧版记忆查询开关移到哪里了', [/配置与备份/, /兼容设置/, /OpenViking/]],
  ['如何复制当前工作区的 MCP 地址', [/概览/, /手动接入/, /复制/]],

  ['为什么 DSH 会从同一篇文档选出超过两节', [/首轮/, /15/, /前 5 条/, /6 节/, /补查/]],
  ['装了 Node 26 还要安装另一个版本吗', [/Node 26/, /24\.9/]],
  ['全局的 Markdown 内容调整后如何刷新', [/全局/, /Markdown/, /重建索引/]],
  ['服务状态和配置面板在哪里打开', [/服务状态/, /设置/, /心电图/]],
  ['如何导出配置，里面会有密钥吗', [/导出/, /脱敏/, /密钥/]],
  ['搜索时全文和语义向量如何一起排序', [/BM25/, /向量/, /融合/]],
  ['外部程序怎么搜索工作区里的文档', [/workspace-docs\/search/, /workspace/, /query/]],
  ['回答的 fast、deep、auto 模式有什么区别', [/fast/, /deep/, /auto/]],
  ['项目内哪些文档可以被同步进知识库', [/docs\/knowledge/, /docs\/development/, /同步/]],
  ['OpenViking 记忆开关', [/autoRecall|autoInject|autoCapture|ovcli.conf/i]],
  ['如何配置 LLM 密钥', [/LLM|模型/i, /密钥|apiKeyEnv|DPAPI/i]],
  ['MCP 的地址是什么', [/127\.0\.0\.1.*mcp/i]],
];

// 定稿后仅从实现反推的问法。每题计一处核心操作依据，不能据此推断生成答案的完整性。
const validation = [
  ['项目里已经有一批 Markdown，怎么让 Synaptex 第一次搜索时自动建库？', [/\.synaptex\/config\.json/, /首次/, /自动/]],
  ['我每天都在改文档，改名、删文件后还要手动重建吗？', [/自动同步|监听/, /清单|扫描/, /文档/]],
  ['服务重启后，昨天搜过的项目从下拉框里消失了，索引也丢了吗？', [/重启/, /列表/, /保留/, /绝对路径/]],
  ['搜索只显示几行摘要，我想看完整上下文，再回到原来的结果，怎么操作？', [/章节标题/, /整篇/, /返回结果/]],
  ['我刚改了章节标题，再点旧结果就提示文档已变更，怎么办？', [/变更/, /重新检索/, /工作区/]],
  ['我通过 MCP 问这个项目的问题，会混进全局知识库里其他项目的资料吗？', [/MCP|synaptex_answer/, /全局/, /跳过|只查/]],
  ['为什么通过 MCP 提问，有时只拿到几条相关文档，没有直接答案？', [/模型/, /未配置|未产出|失败/, /检索结果/, /JSON/]],
  ['第一次提问提示正在建索引，过一阵又提示索引不可用，该检查哪里？', [/config.json/, /可读|权限/, /可写|权限/]],
];
const access = [
  ['Windows 独立版接入 MCP 还需要写端口和脚本路径吗', [/Synaptex\.exe/, /命名管道/, /stdio/, /端口/]],
  ['Agent 解释刚写的代码，每次追问都需要查询知识库吗', [/已有上下文/, /刚写/, /无需调用/]],
  ['换一种问法能否复用上次的答案，代码变了怎么办', [/5 分钟/, /复用/, /代码/, /重新/]],
  ['不同聊天会共用 DSH 会话吗，超过 400K 如何处理', [/threadId/, /400,000/, /输入/, /新建/]],
  ['连续追问多久以后会忘记上文', [/追问/, /10 分钟/, /空闲/, /文档/]],
  ['多个项目能不能只配置一次，打开子目录会查哪个项目', [/stdio/, /全局/, /启动目录/, /最近/]],
  ['原来用 HTTP 接入的客户端怎样切换到 stdio', [/HTTP/, /切换到 stdio/, /重新打开/]],
  ['后台没有启动时，Agent 提问会自动启动服务吗', [/stdio/, /后台/, /启动/, /启动权限/]],
  ['如何用添加来源右边的图标选其他盘的目录，选好会直接保存吗', [/选择此文件夹/, /回填/, /此电脑/, /保存/]],
  ['点添加来源提示系统文件夹选择器无法打开怎么办', [/Windows 服务/, /工作区/, /输入框/, /绝对路径/, /授权/]],
  ['怎样把仓库外的文件夹也加到当前项目里一起搜索', [/外部/, /添加来源/, /工作区/, /授权/]],
  ['复制到另一个分支之后为什么外部资料显示待授权', [/授权/, /工作区/, /选择目录授权/]],
  ['Agent 只想查指定知识来源，怎么让 DSH 回答', [/synaptex_answer/, /DSH/, /source/, /来源 ID/]],
  ['不监听成稿文件夹时，更新一批文档后靠什么同步', [/publish/, /synaptex-revision/, /标记/, /检索/]],
  ['生成文档时怎样避免索引读到半篇草稿', [/草稿/, /原子/, /成稿/, /索引/]],
  ['我的旧 MCP 地址怎么突然不能用了', [/410/, /重新接入/, /工作区ID/]],
  ['在 Claude 里接入项目会改到哪个配置', [/Claude/, /\.mcp\.json/, /一键接入/]],
  ['如何给仓库取个别名', [/名称/, /文件夹名/, /改名/]],
  ['怎么让项目用上代码索引', [/启用/, /CodeGraph/, /初始化/]],
  ['我自己能运行 CodeGraph，Windows 服务却说没找到怎么办', [/服务账户/, /SYNAPTEX_CODEGRAPH_PATH/, /重启/]],
  ['项目的 .codex 目录联接到仓库内部，写入配置会拆开吗', [/联接/, /保留/, /config\.toml/]],
  ['Claude 的两个配置文件共用硬链接，能直接接入吗', [/硬链接/, /\.agents\/claude\/mcp\.json/, /原位/]],
  ['点刷新状态会触发文件扫描并改变最近同步时间吗', [/最近同步/, /刷新状态/, /扫描/]],
  ['从列表里移除一个项目还会保留文档吗', [/移出/, /保留/, /地址/]],
];
const questions = [...cases, ...followups, ...validation, ...access, ...controls];
const hybrid = process.argv.includes('--hybrid');
const root = makeTempDir('workspace-quality-');
const manager = new WorkspaceKnowledge(hybrid ? {} : { embed: async () => { throw new Error('offline'); } });
const doc = 'docs/knowledge/workspace-documents.md';
const config = defaultConfig().gateway;
const expected = [];

async function evaluate(label) {
  const kb = await manager.resolve(root, config);
  assert.ok(kb);
  const db = new DatabaseSync(path.join(root, '.synaptex/index.db'), { readOnly: true });
  try {
    const indexed = db.prepare('SELECT uri FROM documents').all().map(row => decodeURIComponent(row.uri));
    assert.deepEqual(indexed.sort(), expected.map(file => 'markdown://workspace/' + file).sort());
    const pending = db.prepare('SELECT count(*) n FROM embedded_parts WHERE vector IS NULL');
    const end = Date.now() + 240_000;
    if (hybrid) while (pending.get().n) {
      assert.ok(Date.now() < end, '等待本机 Ollama bge-m3 超时');
      await sleep(100);
    }
    console.log(label, db.prepare('SELECT count(*) AS documents FROM documents').get().documents, 'documents',
      db.prepare('SELECT count(*) AS chunks FROM embedded_parts').get().chunks, 'chunks');
  } finally { db.close(); }
  const excluded = await kb.search('临时目录清理的安全规则 makeTempDir cleanupTempDir', 5);
  assert.ok(excluded.results.every(hit => hit.uri.startsWith('markdown://workspace/docs/knowledge/')));
  const ranks = [];
  for (const [query, facts] of questions) {
    const response = await kb.search(query, 5);
    assert.equal(response.embeddedRetrieval?.[0]?.mode, hybrid ? 'hybrid' : 'fulltext');
    const rows = response.results.map(hit => {
      const section = kb.sectionsFor().getSections(hit.uri)?.find(row => row.sectionId === hit.sectionId);
      assert.ok(section);
      const text = section.heading + '\n' + section.text;
      const relevant = hit.uri.endsWith('/docs/knowledge/project-access.md') || hit.uri.endsWith('/' + doc);
      return { section, ok: (controls.some(([q]) => query === q) || relevant) && facts.every(re => re.test(text)) };
    });
    const rank = rows.findIndex(item => item.ok) + 1;
    ranks.push(rank);
    console.log(rank || '-', query, '→', rows[0]?.section.heading ?? '无');
    if (process.argv.includes('--evidence') && rank) {
      const answer = rows[rank - 1].section;
      console.log(answer.heading, answer.text.trim().slice(0, 165));
    }
  }
  const summarize = items => ({ top1: items.filter(n => n === 1).length, top5: items.filter(Boolean).length, total: items.length });
  const n = cases.length + followups.length;
  console.log(label, summarize(ranks.slice(0, n)), 'validation',
    summarize(ranks.slice(n, n + validation.length)), 'projects',
    summarize(ranks.slice(n + validation.length, -controls.length)), 'controls', summarize(ranks.slice(-controls.length)));
  return ranks;
}

async function addGuide(text, label) {
  const sections = parseSections(doc, text);
  const lengths = sections.map(s => s.text.trim().length).sort((a, b) => a - b);
  console.log({ chars: text.trim().length, sections: sections.length, median: lengths[Math.floor(lengths.length / 2)], max: lengths.at(-1) });
  assert.ok(lengths[0] > 0 && new Set(sections.map(s => s.heading)).size === sections.length);
  writeFileSync(path.join(root, doc), text);
  const deadline = Date.now() + 8000;
  while ((await manager.document(root, 'markdown://workspace/' + doc))?.content !== text) {
    assert.ok(Date.now() < deadline, '新文档未被监听收录');
    await sleep(50);
  }
  return evaluate(label);
}

try {
  mkdirSync(path.join(root, '.synaptex'));
  copyFileSync(path.join(WORKSPACE_ROOT, '.synaptex/config.json'), path.join(root, '.synaptex/config.json'));
  const files = readdirSync(path.join(WORKSPACE_ROOT, 'docs'), { recursive: true })
    .filter(f => f.endsWith('.md')).map(f => 'docs/' + f.split(path.sep).join('/'));
  for (const file of ['README.md', ...files]) {
    if (file === doc) continue;
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(WORKSPACE_ROOT, file), path.join(root, file));
    if (file.startsWith('docs/knowledge/')) expected.push(file);
  }
  const before = await evaluate('baseline');
  expected.push(doc);
  // 可将改写前的 Markdown 经标准输入传入，保证对照时语料和模型一致。
  if (process.argv.includes('--draft')) await addGuide(readFileSync(0, 'utf8').replace(/\r\n/g, '\n'), 'draft');
  const text = readFileSync(path.join(WORKSPACE_ROOT, doc), 'utf8');
  const after = await addGuide(text, 'with-skill');
  console.log('lost top5', questions.filter((_, i) => before[i] && !after[i]).map(row => row[0]));
} finally {
  manager.close();
  cleanupTempDir(root);
}
