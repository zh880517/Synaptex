// 以 parseSections 的原始标题定位证据。多跳题要求同时找到所有标注章节。
// 仅用于检索后的评测，题型与证据不参与分词、建边、召回或排序。
const architecture = 'docs/architecture.md';
const acceptance = 'docs/deployment-acceptance.md';
const quality = 'docs/quality-evaluation.md';
const retrieval = 'docs/retrieval-experiments.md';
const safety = 'docs/testing-safety.md';
const plan = 'docs/optimization-plan.md';
const workspace = 'docs/workspace-code-answer-plan.md';
const repairs = 'docs/repair-plan.md';

export const engineCases: Array<{
  kind: 'symbol' | 'semantic' | 'multi' | 'absent';
  query: string;
  expected: [string, string][];
}> = [
  {
    kind: 'symbol', query: 'LOG_ENTRY_OVERHEAD_BYTES 在日志入队时给每条消息额外算多少字节？',
    expected: [[architecture, '23.2 环形缓冲（`log-buffer.ts`）']],
  },
  {
    kind: 'symbol', query: 'retrieval.byScopes 碰到非法 scopes_json 时如何分组，同样数量按什么排序？',
    expected: [[architecture, '14.1 `/api/stats`']],
  },
  {
    kind: 'symbol', query: 'matchWorkspaceMapping 对路径相近的多个组如何决定归属？',
    expected: [[architecture, '24.2 `workspaces.json` 存储与匹配']],
  },
  {
    kind: 'symbol', query: 'guardWriteRequest 拒绝 PUT /api/settings/workspaces 后还会读取 body 吗？',
    expected: [[architecture, '24.3 设置 API 与页面']],
  },
  {
    kind: 'symbol', query: '保存不受模型支持的推理档位时，details.availableReasoningEfforts 伴随什么 HTTP 状态？',
    expected: [[architecture, '15.4 思考强度的三段映射']],
  },
  {
    kind: 'symbol', query: 'maxAgeMs 对 fetched_at 在未来的文档怎么处理？增量重建跳过会续期吗？',
    expected: [[retrieval, 'B　故障回退']],
  },
  {
    kind: 'symbol', query: 'parcelApproval 这个符号在真机验收时读回的文件和行号是什么？',
    expected: [[acceptance, 'Windows 真实安装和服务']],
  },
  {
    kind: 'symbol', query: 'scan_all() 被改成 scanall() 的缺陷修复后，摘要还会移除什么前缀？',
    expected: [[quality, 'O1 对照结果']],
  },
  {
    kind: 'symbol', query: 'assertInsideProbeParent 在 CLI 探针的哪些环节校验目录？',
    expected: [[safety, '3. 安全 CLI 探针：`scripts/cli-probe.mjs`']],
  },
  {
    kind: 'symbol', query: 'readWorkspacesDocument 读不到映射文件时 digestOf 空串得到什么值？',
    expected: [[architecture, '24.2 `workspaces.json` 存储与匹配']],
  },
  {
    kind: 'semantic', query: '桌面小图标管理的后台程序接连闪退，自动拉起会间隔多久，何时放弃？',
    expected: [[architecture, '20.3 attach、退出、重启与崩溃']],
  },
  {
    kind: 'semantic', query: '多个人一起等首次启动模型，其中一个先超时会拖累其他人吗？迟到的实例如何收尾？',
    expected: [[architecture, '25.3 DSH 生命周期和证据']],
  },
  {
    kind: 'semantic', query: '只配了模型口令、还没有建库时，常规网页问答和工作区代码问答各能用到什么程度？',
    expected: [[architecture, '25.2 能力、预算与热更新']],
  },
  {
    kind: 'semantic', query: '那次误清理为什么会把真实用户文件夹当成临时目录，变量名换成小写为什么也没用？',
    expected: [[safety, '根因']],
  },
  {
    kind: 'semantic', query: '已经集成过的代码分析器后来失效了，下一次还会重新探测吗？同一目录同时来的首次请求怎么合并？',
    expected: [[workspace, '6.2 内存缓存']],
  },
  {
    kind: 'semantic', query: '为什么存中文名的开始菜单入口会报找不到文件，如何绕过机器字符集的限制？',
    expected: [[acceptance, '快捷方式修正复验']],
  },
  {
    kind: 'semantic', query: '哪种切词方法可以同时找到两个汉字的短词、数字和带符号的文件名？实测六题命中了几道？',
    expected: [[retrieval, 'A　分词可行性']],
  },
  {
    kind: 'semantic', query: '把“不会扣费”换一种说法写成“免费”，为什么会被更严格的证据检查挡掉？',
    expected: [[quality, '引用与工作区证据']],
  },
  {
    kind: 'semantic', query: '远端给出的文件列表翻页一直没有进展时，修复计划要求怎么避免误删本地已有的索引行？',
    expected: [[repairs, 'F1　停止错误删除和误停服']],
  },
  {
    kind: 'semantic', query: '合成问答中没答全的十八个要点，多少是没搜到材料，多少是拿到材料后仍被遗漏？',
    expected: [[quality, 'O5 诊断与独立候选']],
  },
  {
    kind: 'multi', query: '混合检索默认开启前要求召回至少多几个百分点？哪一道采购问题在两种本地策略下都新增了误答？',
    expected: [[plan, '5. O4　验证本地全文检索的收益'], [retrieval, 'C　混合对照']],
  },
  {
    kind: 'multi', query: '优化计划要求多跳覆盖达到多少？独立留验题里按子问题组织上下文的覆盖率是多少？',
    expected: [[plan, '建议验收指标'], [quality, 'O5 诊断与独立候选']],
  },
  {
    kind: 'multi', query: '合成题每类留出几道单独验收？部署时复跑的 O4 三种检索策略的 p95 各是多少？',
    expected: [[quality, '语料和执行边界'], [acceptance, '质量复跑和限制']],
  },
  {
    kind: 'multi', query: '控制台主题手动选择存在哪个键下？部署验收中浏览器五组回归的证据包含多少张截图？',
    expected: [[plan, '7. O6　Web Light / Dark 中性灰阶主题'], [acceptance, '浏览器与模拟范围']],
  },
  {
    kind: 'multi', query: '如何按 README 指定升级前要备份的数据目录？其中的工作区文件若出现重复路径，读取时会怎样处理？',
    expected: [['README.md', '数据目录'], [architecture, '24.2 `workspaces.json` 存储与匹配']],
  },
  {
    kind: 'multi', query: 'README 规定只读审查角色不能运行什么探针？安全文档中守卫自检成功时会打印什么？',
    expected: [['README.md', '测试与探针安全'], [safety, '3. 安全 CLI 探针：`scripts/cli-probe.mjs`']],
  },
  {
    kind: 'multi', query: '真机 CodeGraph 同步后找到的新增符号叫什么？工作区设计里判断索引过期和执行同步各限时几秒？',
    expected: [[acceptance, 'Windows 真实安装和服务'], [workspace, '6.3 索引新鲜度与 sync']],
  },
  {
    kind: 'multi', query: 'F3.4 要求测试连接后保留哪些草稿？部署验收中把控制台脚本换回哪次提交能复现 URL 复原？',
    expected: [[repairs, 'F3　配置、运行时和表单一致性'], [acceptance, '浏览器与模拟范围']],
  },
  {
    kind: 'multi', query: '开发对照里只有哪些 HTTP 错误允许本地全文回退？正式服务装配会创建全文表或升级数据库吗？',
    expected: [[retrieval, 'B　故障回退'], [architecture, '25.4 实验边界']],
  },
  {
    kind: 'multi', query: '发布清单精确检查几个 Web 文件？最终远端验收时哪条任务运行了安装后的浏览器回归，耗时多久？',
    expected: [[architecture, '25.1 控制台与发布'], [acceptance, '远端验收结论']],
  },
  {
    kind: 'absent', query: '工作区路径映射导入 Excel 模板的第一行要求填哪些列名？', expected: [],
  },
  {
    kind: 'absent', query: '按用户查看检索耗时的 Grafana 仪表盘编号是多少？', expected: [],
  },
  {
    kind: 'absent', query: '托盘服务崩溃后发送告警邮件使用的 SMTP 主机名和端口是什么？', expected: [],
  },
  {
    kind: 'absent', query: '下载配置备份的二维码有效期默认几分钟？', expected: [],
  },
  {
    kind: 'absent', query: '浏览器自动化在 Safari 真机上的首屏平均加载时间是多少？', expected: [],
  },
  {
    kind: 'absent', query: '混合检索实验对百万篇真实文档量出的峰值内存是多少？', expected: [],
  },
  {
    kind: 'absent', query: '控制台深色主题在 OLED 显示器上的实测节电百分比是多少？', expected: [],
  },
  {
    kind: 'absent', query: 'CodeGraph 索引同步期间网络上传的限速参数名叫什么？', expected: [],
  },
  {
    kind: 'absent', query: '重建索引完成时发送到飞书群的卡片模板 ID 是什么？', expected: [],
  },
  {
    kind: 'absent', query: '真实双知识库评测中每次多跳补搜的平均人民币费用是多少？', expected: [],
  },
];
