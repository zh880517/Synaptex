import type { IndexStore } from '../../src/index/store.js';
import { documentVersion, sourceOrigin } from '../../src/kb/pointer.js';
import { parseSections, tokenize } from '../../src/kb/section.js';
import type { KbSource, KbSourceConfig } from '../../src/types.js';

export const corpusVersion = 'parcel-v1';
export const qualitySources: KbSourceConfig[] = ['north', 'south', 'shared', 'retired'].map(id => ({
  id, project: id === 'retired' ? 'north' : id, enabled: id !== 'retired',
  scope: id === 'shared' ? 'global' : 'project',
  baseUrl: 'https://' + id + '.invalid', kbUri: 'viking://parcel',
}));

// 两个项目共用文档路径，仓库与通用手册有交叉标题。每行是独立的业务场景，
// 含单跳、跨文档问题、无答案反例、代码题。最后四行的证据不用于开发集题目。
type Scenario = [
  subject: string, fact: string, followUp: string, detail: string,
  single: string, multi: string, absent: string, symbol: string, value: string,
];
const scenarios: Scenario[] = [
  ['冷库温度', '冷库温度上限为 8 度。', '超温处置', '超温处置时转入冰仓。', '冷库温度上限是多少？', '冷库温度上限是多少，超温处置时转去哪里？', '冷库温度下限是多少？', 'maxTemp', '8'],
  ['海运标签', '海运标签由 Labeler.ts 打印。', '重打次数', '重打次数最多 3 次。', '海运标签由哪个文件打印？', '海运标签的打印文件和重打次数是什么？', '是否支持铁路电子铅封？', 'labelFile', '"Labeler.ts"'],
  ['隔夜投递', '隔夜投递不支持自取。', '异常退件', '异常退件需登记 R_21。', '隔夜投递允许自取吗？', '隔夜投递可否自取，异常退件登记什么？', '隔夜投递的保价费率？', 'pickupAllowed', 'false'],
  ['采集间隔', '采集间隔默认 12 秒。', '恢复策略', '恢复时调用 resume_poll()。', '采集间隔默认多久？', '采集间隔是多少，恢复时调用哪个方法？', '是否记录了图像解码算法？', 'pollSeconds', '12'],
  ['集货扫描', '集货扫描入口是 scan_all()。', '漏扫告警', '漏扫告警写入漏扫队列。', '集货扫描入口函数名称？', '集货扫描入口是什么，漏扫告警发往哪里？', '异地仓的打卡流程？', 'scanEntry', '"scan_all"'],
  ['票据归档', '票据归档不保留副本。', '归档检索', '归档检索使用票据主键。', '票据归档保留副本吗？', '票据归档是否保留副本，检索使用什么键？', '是否记录了手写签名模板？', 'keepCopy', 'false'],
  ['中转时限', '中转时限是 45 分钟。', '滞留通知', '滞留通知只发给调度。', '中转时限为几分钟？', '中转时限是多久，滞留通知发给谁？', '滞留通知的短信供应商是谁？', 'relayMinutes', '45'],
  ['小件装箱', '小件装箱使用 A02 箱。', '封口材料', '封口材料禁用热熔胶。', '小件装箱使用什么箱型？', '小件装箱使用哪种箱，封口材料有什么限制？', '是否支持大宗煤炭运输？', 'boxKind', '"A02"'],
  ['包装称重', '包装称重精度为 0.25 千克。', '复核规则', '复核由两名仓管员完成。', '包装称重精度如何？', '包装称重精度是多少，复核由谁完成？', '称重设备采购价格？', 'scaleStep', '0.25'],
  ['地址纠错', '地址纠错由 fix_addr 执行。', '拦截规则', '拦截时设置 HOLD_ADDR。', '地址纠错由哪个函数执行？', '地址纠错调用什么，拦截时设置哪个标记？', '是否记录了积分兑换算法？', 'holdFlag', '"HOLD_ADDR"'],
  ['装船窗口', '装船窗口开放 90 分钟。', '闭港规则', '闭港后禁止装船。', '装船窗口开放多久？', '装船窗口多长，闭港后能继续装船吗？', '装船窗口有多少名工人？', 'loadingWindow', '90'],
  ['门店预约', '门店预约要提前 24 小时。', '取消预约', '取消预约不会扣费。', '门店预约要提前多久？', '门店预约要提前多久，取消预约要扣费吗？', '是否记录了优惠券库存？', 'leadHours', '24'],
  ['运价计算', '运价计算从 rates.json 读取参数。', '精度规则', '金额保留 2 位小数。', '运价计算读取哪个文件？', '运价计算读取哪个文件，金额保留几位小数？', '运价计算能用比特币结算吗？', 'rateFile', '"rates.json"'],
  ['出库凭据', '出库凭据使用纸质联单。', '单据补录', '单据补录需要站长签字。', '出库凭据是什么？', '出库凭据用什么，单据补录由谁签字？', '无人机返航里程？', 'paperProof', 'true'],
  ['回单导出', '回单导出不支持 PDF。', '编码说明', '编码固定为 UTF-8。', '回单导出可生成 PDF 吗？', '回单导出能生成 PDF 吗，编码固定为什么？', '是否有月度财务快照？', 'exportPdf', 'false'],
  ['运输批次', '运输批次上限是 120 件。', '批量拆分', '拆分调用 split_batch。', '运输批次上限多少件？', '运输批次上限是多少，拆分调用哪个函数？', '运输批次历史从哪一年开始？', 'batchSize', '120'],
  ['易碎标记', '易碎标记为 GLASS_ONLY。', '卸货顺序', '卸货顺序为先轻后重。', '易碎标记的值？', '易碎标记的值是什么，卸货顺序怎样？', '易碎标记图案的作者？', 'fragileFlag', '"GLASS_ONLY"'],
  ['整车预约', '整车预约不接受电话登记。', '变更规则', '变更需填写车辆编号。', '整车预约能电话登记吗？', '整车预约可电话登记吗，变更需填写什么？', '是否支持冷链保险理赔？', 'allowCall', 'false'],
  ['轨迹缓存', '轨迹缓存有效期为 32 小时。', '刷新方法', '刷新调用 resetTrace()。', '轨迹缓存有效期多长？', '轨迹缓存有效期是多久，刷新调用什么？', '是否记录了高空航线审批？', 'traceHours', '32'],
  ['丢件核对', '丢件核对从 manifest.xml 开始。', '复查渠道', '复查仅受理柜台申请。', '丢件核对先看哪个文件？', '丢件核对先看哪个文件，复查如何申请？', '是否记录了车辆年检费用？', 'checkFile', '"manifest.xml"'],
];

export type Scene = 'single' | 'multi' | 'absent' | 'workspace';
export interface Evidence { sourceId: string; uri: string; ordinal: number; text: string }
export interface QualityCase {
  id: string;
  scene: Scene;
  query: string;
  project: string;
  holdout: boolean;
  expected: Evidence[];
  allowed: string[];
  forbidden: string[];
  shouldAbstain: boolean;
  code?: { file: string; line: number; symbol: string; value: string };
}
export const qualityDocs: Array<{ sourceId: string; uri: string; content: string }> = [];
export const qualityCases: QualityCase[] = [];
export const qualityCode: string[] = [];

for (const [index, row] of scenarios.entries()) {
  const [subject, fact, followUp, detail, single, multi, absent, symbol, value] = row;
  const project = index % 2 ? 'south' : 'north';
  const uri = 'viking://parcel/' + Math.floor(index / 2) + '.md';
  const sourceId = index % 3 === 0 ? 'shared' : project;
  const extra = 'viking://parcel/rule-' + index + '.md';
  const first = { sourceId: project, uri, ordinal: 1, text: fact };
  const second = { sourceId, uri: extra, ordinal: 0, text: detail };
  qualityDocs.push(
    { sourceId: project, uri, content: '## ' + subject + '\n' + subject + '的旧版说明已归档。\n## ' + subject + '\n' + fact },
    { sourceId, uri: extra, content: '## ' + followUp + '\n' + detail },
  );
  if (project === 'north') qualityDocs.push({ sourceId: 'retired', uri, content: '## ' + subject + '\n' + absent + '答案已失效。' });
  qualityCode.push('export const ' + symbol + ' = ' + value + ';');
  const code = { file: 'rules.ts', line: index + 1, symbol, value };
  function add(scene: Scene, query: string, expected: Evidence[]) {
    const allowed = scene === 'workspace' && index % 4 >= 2 ? [] : [project, 'shared'];
    qualityCases.push({
      id: scene + '-' + (index + 1), scene, query, project, holdout: index >= 16, expected,
      allowed, forbidden: qualitySources.map(s => s.id).filter(id => !allowed.includes(id)),
      shouldAbstain: scene === 'absent', ...(scene === 'workspace' ? { code } : {}),
    });
  }
  add('single', single, [first]);
  add('multi', multi, [first, second]);
  add('absent', absent, []);
  add('workspace', subject + '相关常量 ' + symbol + ' 在哪里定义，初始值是什么？', []);
}

// 模拟远端只按文档标题索引，过滤弱相关文档。检索实现不读取题号、题型或金标。
export function seedQuality(store: IndexStore): KbSource[] {
  return qualitySources.map(source => {
    const origin = sourceOrigin(source);
    const docs = qualityDocs.filter(doc => doc.sourceId === source.id).map(({ uri, content }) => {
      const sections = parseSections(uri, content);
      store.upsertDocument(uri, documentVersion(content), null, Buffer.byteLength(content), content,
        sections, source.id, source.project, origin);
      return { uri, terms: [...tokenize(sections[0]!.heading)] };
    });
    return {
      ...source, origin,
      client: {
        async find(query, { limit }) {
          const tokens = tokenize(query);
          return docs.flatMap(({ uri, terms }) => {
            const overlap = terms.filter(term => tokens.has(term)).length;
            return overlap >= tokens.size * 0.1 && overlap > 0 ? [{ uri, score: overlap / terms.length }] : [];
          }).sort((a, b) => b.score - a.score).slice(0, limit);
        },
      },
    };
  });
}
