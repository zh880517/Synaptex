# 类脑神经元 Agent 记忆系统（Engram Memory）核心设计文档

> **版本**：v0.1（核心架构与算法设计稿）  
> **技术栈定位**：TypeScript / Node.js + SQLite（零原生 C++ 编译依赖）+ DSH LLM 服务 + 远端轻量 Text-Embedding  
> **设计目标**：解决传统 Agent 记忆系统“逐会话记账式堆砌、入库不核验、检索信噪比低、无法沉淀与遗忘”四大顽疾，构建一套基于**记忆印迹（Engram）+ 突触连接（Synapse）+ 扩散激活（Spreading Activation）+ 睡眠代谢（Consolidation）**的类脑记忆引擎。

---

## 1. 背景痛点与核心设计理念

### 1.1 现有记忆系统的四大缺陷
1. **逐会话流水账（Episodic Dumping）**：只要会话够长就做一次 Summary 存成 Markdown 文档，把单次任务的“分析 $\rightarrow$ 试错 $\rightarrow$ 改代码”耦合在一起，缺乏跨会话可复用的高内聚提炼。
2. **无门控与无核验（No Write-Gate & Verification）**：模型在对话中的临时猜测、已被推翻的排查路径、甚至过时的代码行号全盘照收，污染后续推理。
3. **扁平孤岛检索（Flat Top-K RAG）**：仅靠字面 BM25 或全文向量相似度捞 Top-K，无法像人脑一样从“修改某类”顺藤摸瓜联想到“该模块的对象池回收红线”与“历史踩坑记录”。
4. **只增不减无代谢（No Metabolism）**：同一主题碎成十几篇文档，新结论无法自动抑制旧结论，长期使用后垃圾数据扎堆。

### 1.2 核心设计哲学
* **最小存储单元不是“文档”，而是“带感受器的神经元（Engram）”**：单一职责（One Claim, One Unit），严格区分为**感受器（何时触发）**与**核心载荷（一句话脉冲摘要 + 按需展开详情）**。
* **局部受控 LLM + 全局确定性图算法**：LLM 只负责它最擅长的**局部语义提炼**与 **Top-8 邻居四选一裁决**；全局图谱连接、扩散激活打分、衰减遗忘全部由**确定性算法（毫秒级）**完成。
* **零重型依赖**：单文件原生 SQLite 存储，向量存为 `Float32Array` 二进制 `BLOB`（1536 维仅 6KB/条），内存点积检索 1~3ms，不依赖 `faiss`、`llama-cpp` 等需要本地编译的组件。

---

## 2. 系统总体程序架构（基于 DSH 体系）

系统分为**热路径（毫秒级同步读/轻写）**与**后台代谢路径（异步重写/整理）**两条独立链路：

```mermaid
flowchart TB
    subgraph Host["DSH Host / Agent 运行时"]
        HookStart["SessionStart / UserPromptSubmit\n(提问与任务启动)"]
        HookStop["SessionStop / TurnEnd\n(会话结束与反馈)"]
        LLMService["DSH LLM 调用服务\n(提取毛坯 & 局部邻居裁决)"]
        EmbedGateway["远端 Embedding 网关\n(text-embedding-3-small, 1536d)"]
    end

    subgraph EngramEngine["Engram Memory 核心引擎 (TypeScript)"]
        direction TB
        Activator["1. 激活检索引擎 (activator.ts)\n混合点火 + 2跳突触扩散 + 抑制淘汰"]
        Extractor["2. 脱水与提炼器 (extractor.ts)\n工具输出脱水 + 三不提门控"]
        Consolidator["3. 海马体整合器 (consolidator.ts)\nTop-8邻居召回 + 四选一状态机 + 突触继承"]
        Metabolism["4. 代谢与验证器 (metabolism.ts)\n赫布共现强化 + 代码锚点验尸 + 衰减GC"]
    end

    subgraph Storage["单文件持久化层 (SQLite + 内存热缓存)"]
        DB[("engram.db (WAL)\n- engrams (神经元表)\n- synapses (突触边表)\n- hubs (概念接线板)\n- fts_engrams (全文索引)")]
        VecCache["内存 Float32Array 向量池\n(常驻活跃节点向量，点积 < 3ms)"]
    end

    %% 读路径（热路径）
    HookStart -->|"1. 传入当前 Prompt / 上下文文件"| Activator
    Activator <-->|"2a. 硬锚点 + FTS5 匹配 (0ms)"| DB
    Activator -.->|"2b. 语义向量点火 (限时500ms, 超时降级)"| EmbedGateway
    Activator <-->|"2c. 内存余弦点积 + 2跳图传导"| VecCache
    Activator -->|"3. 注入脉冲摘要 + 触发关系链 (<500 Tokens)"| HookStart

    %% 写与代谢路径（异步后台）
    HookStop -->|"1. 触发赫布反馈 (纯SQL <2ms)"| Metabolism
    HookStop -->|"2. 投递异步沉淀队列"| Extractor
    Extractor -->|"3. 脱水会话提炼 0~3 颗毛坯"| LLMService
    Extractor -->|"4. 候选毛坯神经元"| Consolidator
    Consolidator <-->|"5. 捞取 Top-8 相似老邻居"| Activator
    Consolidator -->|"6. 1新 vs 8老 四选一裁决"| LLMService
    Consolidator -->|"7. 落库 (MERGE/SUPERSEDE/LINK)"| DB
    Metabolism <-->|"8. 校验本地文件锚点 & 归档死节点"| DB
```

### 2.1 核心模块职责划分
| 模块文件 | 核心职责 | 性能与调用特征 |
| :--- | :--- | :--- |
| `types.ts` | 定义神经元 `Engram`、突触 `Synapse`、四选一裁决协议 `ConsolidationDecision` | 纯类型契约 |
| `storage.ts` | 封装 SQLite（`node:sqlite` 或 DSH DB 接口），维护内存邻接表与 `Float32Array` 向量缓存 | 纯本地 I/O，启动加载 < 20ms |
| `activator.ts` | **读路径核心**：混合点火 $\rightarrow$ 2 跳带惩罚扩散激活 $\rightarrow$ 抑制边清零 $\rightarrow$ 锚点即时验尸 $\rightarrow$ 配额截断 | 本地计算 < 10ms；远端 Embedding 限时 500ms 可降级 |
| `extractor.ts` | **写路径前段**：会话消息脱水（剥离 90% 工具大块输出）+ 调 DSH LLM 提炼候选毛坯 | 后台异步执行，单次约 2~3s |
| `consolidator.ts` | **写路径后段**：捞 Top-8 老邻居 + 调 DSH LLM 执行 `NOOP / MERGE / SUPERSEDE / LINK` 状态机 | 后台异步执行，$O(1)$ 复杂度，单次约 2~3s |
| `metabolism.ts` | **代谢与守护**：赫布共现强化（Hebbian Learning）、代码文件/符号锚点核验、遗忘曲线归档与 GC | 赫布反馈 < 2ms；睡眠 GC 定时空闲跑 |

---

## 3. 最小存储单元设计：神经元（Engram）与突触（Synapse）

### 3.1 神经元的三类严格枚举
为了防止 LLM 塞入过程流水账，规定系统中只允许存在以下 **3 种神经元**，不符合的直接丢弃：
1. **`rule`（约束/偏好/红线）**：“应该怎么做 / 严禁怎么做”（如审查纪律、代码风格、工具必选参数）。权威度最高，半衰期极长（默认 180 天）。
2. **`skill`（可复用经验/排障因果链）**：“遇到现象 X $\rightarrow$ 根因是 Y $\rightarrow$ 排查/修复动作为 Z”。**严禁记录错误试探过程，只记录最终走通的因果闭环**。
3. **`fact`（客观架构事实/代码机制）**：“某模块/类的职责、生命周期契约、核心调用入口”。**必须绑定至少 1 个硬锚点（文件路径或代码符号）**。

### 3.2 神经元与突触的数据结构定义（TypeScript）

```typescript
export type EngramType = 'rule' | 'skill' | 'fact';

export type VerificationState =
  | 'user_explicit' // 用户亲口拍板定下的规矩/结论（最高权重 1.2x）
  | 'code_verified' // 绑定的代码文件与符号经本地实读校验存在（标准权重 1.0x）
  | 'unverified'    // 仅对话推断，未绑定可校验锚点（降权 0.6x）
  | 'stale';        // 绑定的代码文件已被删或符号已消失（拦截或待重核）

export type SynapseRelation =
  | 'triggers'      // 兴奋边（单向）：遇到/激活 A 时，必须主动调起规则/经验 B
  | 'relates_to'    // 兴奋边（双向）：概念或模块机制强相关
  | 'refines'       // 兴奋边（单向）：B 是 A 的具体子案例或细化补充
  | 'co_activated'  // 兴奋边（双向）：赫布学习自动生成，多次任务被共同使用
  | 'suppresses';   // 抑制边（单向）：新节点 A 推翻/替代旧节点 B，激活 A 时直接压死 B

/**
 * 最小存储单元：一颗记忆神经元
 */
export interface Engram {
  id: string;                      // 如 "eng_9a8f2c"
  type: EngramType;

  // === 1. 感受器 (Receptor：决定什么时候想起我) ===
  triggerWhen: string;             // 触发场景描述，如 "当在跨对局复用的 UI View 中缓存组件时"
  anchors: string[];               // 硬锚点：文件路径、类名、方法名、CLI命令，如 ["ViewMapSgin.cs", "InitView"]
  hubs: string[];                  // 概念接线板（2~4个），如 ["#UI生命周期", "#跨局复用"]

  // === 2. 核心载荷 (Soma：两层粒度，省 Token 防干扰) ===
  spikeSummary: string;            // 一句话脉冲摘要（<=120字），默认检索只注入此字段
  detail: string;                  // 展开详情（代码片段、完整推导、反例），仅高激活或按需读取时展开

  // === 3. 向量表示（仅针对 [type + triggerWhen + hubs + spikeSummary] 编码） ===
  embedding: Float32Array | null;  // 1536维 L2归一化向量（SQLite 存为 6KB BLOB）

  // === 4. 验证印章与生命体征 ===
  verification: VerificationState;
  anchorHash?: string;             // 绑定文件当时的 mtime 或 git/p4 摘要，用于快速检验是否过期
  strength: number;                // 基础记忆强度 (0.0 ~ 1.0，初始 0.6)
  accessCount: number;             // 被有效激活次数
  createdAt: number;
  lastActivatedAt: number;
  archived: boolean;               // 是否已进入休眠归档
}

/**
 * 神经元之间的突触边
 */
export interface Synapse {
  sourceId: string;
  targetId: string;
  relation: SynapseRelation;
  weight: number;                  // 突触权重 (0.0 ~ 1.0)
  updatedAt: number;
}
```

### 3.3 为什么必须要引入 `#Hub`（概念接线板）？
如果只允许神经元连神经元，早期入库的碎片很容易变成互不相连的孤岛。
* `#Hub`（例如 `#BattleShow`、`#对象池`、`#P4审查`）相当于人脑海马体中的**公共索引枢纽**。
* 每颗神经元入库时挂接 2~4 个 `#Hub`，共享同一个 `#Hub` 的神经元天然具备 **2 跳可达路径**。
* 同时为了防止像 `#Unity`、`#C#` 这种超级大 Hub 在搜索时把全库点亮，在扩散激活算法中引入 **Hub 度惩罚（除以 $\sqrt{\text{degree}}$）**。

---

## 4. 搜索与激活算法设计（读路径：Spreading Activation）

传统记忆是“搜文档”，本系统是 **“多路点火 $\rightarrow$ 突触扩散 $\rightarrow$ 侧向抑制 $\rightarrow$ 配额组装”**。

### 4.1 检索与激活完整流程图

```mermaid
flowchart TD
    Input["用户输入 Prompt / 当前打开文件路径"] --> ExtractCue["提取查询特征\n1. 正则提取路径/驼峰类名/命令词\n2. FTS5 分词词项"]
    
    ExtractCue --> LocalSeed["第1路：本地确定性点火 (0ms)\n- 精确命中 anchors 赋予能量 1.0\n- 命中 hubs / FTS5 赋予能量 0.4~0.8"]
    Input --> VecSeed["第2路：远端 Embedding 语义点火\n(设 500ms 硬超时)"]
    
    VecSeed -->|正常返回 1536d 向量| DotProd["内存 Float32Array 点积 (<3ms)\n取 Top-5 赋予能量 = CosineSim"]
    VecSeed -->|超时或 403 报错| Fallback["无缝降级：跳过向量路\n仅使用第1路本地种子"]
    
    LocalSeed --> MergeSeeds["合并初始激活池 E^(0)\nE_0(u) = max(LocalScore, VecScore)"]
    DotProd --> MergeSeeds
    Fallback --> MergeSeeds

    MergeSeeds --> HopLoop["突触扩散激活 (迭代 2 跳)\n遍历当前激活节点 u 的所有边 (u -> v)"]
    
    subgraph Spreading["2跳突触传导与侧向抑制"]
        HopLoop --> CheckEdge{"边类型?"}
        CheckEdge -->|"兴奋边 (triggers/relates_to/co_activated)"| Excite["计算传导能量:\nΔE = E(u) * weight * γ(0.6)\n若经由 Hub 中转，除以 sqrt(degree(Hub))"]
        CheckEdge -->|"抑制边 (suppresses)"| Inhibit["侧向抑制:\n当 E(u) > 0.3 时，目标旧节点 v 能量直接清零\nInhibitedSet.add(v)"]
    end

    Excite --> FinalScore["综合打分 (Vitality Gating)\nScore(u) = E_final(u) * Strength(u) * VerificationFactor * TimeDecay"]
    Inhibit --> FinalScore

    FinalScore --> LazyCheck["锚点即时验尸 (Lazy Validation)\n对高分 Fact 节点检查本地文件是否存在"]
    LazyCheck -->|文件已删/符号消失| MarkStale["降权并标为 Stale"]
    LazyCheck -->|校验通过| Quota["按类型配额截断 (Quota Cap)\n- Rule <= 4条\n- Skill <= 3条\n- Fact <= 4条"]
    MarkStale --> Quota

    Quota --> Format["渐进式披露组装\n默认仅输出 spikeSummary + 触发边路径\n(激活分 > 0.85 的核心节点附带 detail)"]
```

### 4.2 扩散激活核心算法实现（TypeScript 参考实现）

```typescript
export interface ActivationResult {
  engram: Engram;
  finalScore: number;
  activatedByPath: string[]; // 记录是怎么联想出来的，如 ["Anchor:EffectWorkMgr", "triggers->eng_12"]
  expandDetail: boolean;     // 是否自动展开详细内容
}

export class EngramActivator {
  private readonly DECAY_GAMMA = 0.6;        // 每跳信号衰减系数
  private readonly INHIBIT_THRESHOLD = 0.3;  // 触发抑制边的最低能量阈值
  private readonly MAX_HOPS = 2;             // 最大传导跳数

  /**
   * 执行完整检索：混合点火 -> 2跳扩散 -> 抑制淘汰 -> 锚点验尸 -> 配额输出
   */
  public async retrieve(
    prompt: string,
    activeFiles: string[],
    graph: MemoryGraphStore,
    embedClient?: RemoteEmbeddingClient
  ): Promise<ActivationResult[]> {
    const energy = new Map<string, number>();
    const trace = new Map<string, string[]>();
    const inhibited = new Set<string>();

    // =========================================================================
    // 阶段 1：双路混合点火 (Hybrid Seeding)
    // =========================================================================
    // 1.1 硬锚点与文件上下文精准点火 (0ms)
    const extractedSymbols = this.extractCodeSymbolsAndPaths(prompt, activeFiles);
    for (const sym of extractedSymbols) {
      for (const eng of graph.findByAnchorOrHub(sym)) {
        const boost = eng.anchors.includes(sym) ? 1.0 : 0.75;
        this.boostNode(energy, trace, eng.id, boost, `Anchor:${sym}`);
      }
    }

    // 1.2 FTS5 关键词匹配点火 (1~2ms)
    for (const hit of graph.searchFTS(prompt, 8)) {
      this.boostNode(energy, trace, hit.id, hit.bm25Normalized * 0.7, `FTS`);
    }

    // 1.3 远端 Embedding 语义点火 (500ms 硬超时保护 + 内存 Float32Array 点积)
    if (embedClient) {
      try {
        const queryVec = await embedClient.embedWithTimeout(prompt, 500);
        const vecHits = this.searchVectorInMemory(queryVec, graph.getActiveEngrams(), 5, 0.55);
        for (const hit of vecHits) {
          this.boostNode(energy, trace, hit.id, hit.sim * 0.9, `Semantic(${hit.sim.toFixed(2)})`);
        }
      } catch {
        // 超时或网关 403 时静默降级，完全依靠本地锚点 + FTS + 突触扩散
      }
    }

    // =========================================================================
    // 阶段 2：突触传导与 Hub 度惩罚 (Spreading Activation, 2 Hops)
    // =========================================================================
    for (let hop = 0; hop < this.MAX_HOPS; hop++) {
      const currentSnapshot = Array.from(energy.entries()).filter(([, e]) => e > 0.15);
      const nextDelta = new Map<string, { delta: number; via: string }>();

      for (const [uId, uEnergy] of currentSnapshot) {
        if (inhibited.has(uId)) continue;

        // 2.1 遍历直接突触边 (Synapses)
        for (const edge of graph.getOutgoingEdges(uId)) {
          if (edge.relation === 'suppresses') {
            // 抑制性突触：若新节点被激活，直接按死被它取代的旧节点
            if (uEnergy >= this.INHIBIT_THRESHOLD) {
              inhibited.add(edge.targetId);
              energy.set(edge.targetId, 0);
            }
            continue;
          }

          // 兴奋性突触：计算传导能量
          const relationMultiplier = edge.relation === 'triggers' ? 1.15 : 1.0;
          const transmitted = uEnergy * edge.weight * this.DECAY_GAMMA * relationMultiplier;
          const prev = nextDelta.get(edge.targetId)?.delta ?? 0;
          if (transmitted > prev) {
            nextDelta.set(edge.targetId, {
              delta: transmitted,
              via: `${uId}--(${edge.relation})-->${edge.targetId}`,
            });
          }
        }

        // 2.2 经由公共 #Hub 传导（带 Hub 度惩罚，防大标签泛滥）
        const uNode = graph.getEngram(uId);
        if (uNode && hop === 0) {
          for (const hub of uNode.hubs) {
            const hubPeers = graph.getEngramsByHub(hub);
            // 核心公式：Hub 挂接节点越多，传导衰减越剧烈 (1 / sqrt(degree))
            const hubPenalty = 1 / Math.sqrt(Math.max(2, hubPeers.length));
            const hubEnergy = uEnergy * 0.45 * hubPenalty;
            if (hubEnergy < 0.12) continue;

            for (const peer of hubPeers) {
              if (peer.id === uId) continue;
              const prev = nextDelta.get(peer.id)?.delta ?? 0;
              if (hubEnergy > prev) {
                nextDelta.set(peer.id, { delta: hubEnergy, via: `Hub:${hub}` });
              }
            }
          }
        }
      }

      // 合并本跳传导能量（带上限饱和 tanh/min 防止正反馈爆炸）
      for (const [vId, { delta, via }] of nextDelta.entries()) {
        if (inhibited.has(vId)) continue;
        const oldE = energy.get(vId) ?? 0;
        // 渐近叠加：1 - (1 - oldE) * (1 - delta)
        const combined = 1 - (1 - Math.min(1, oldE)) * (1 - Math.min(1, delta));
        if (combined > oldE) {
          energy.set(vId, combined);
          const parentTrace = trace.get(vId) ?? [];
          trace.set(vId, [...parentTrace, via]);
        }
      }
    }

    // =========================================================================
    // 阶段 3：生命体征加权、即时锚点验尸与配额截断 (Ranking & Quota)
    // =========================================================================
    const now = Date.now();
    const candidates: ActivationResult[] = [];

    for (const [id, rawEnergy] of energy.entries()) {
      if (inhibited.has(id) || rawEnergy < 0.2) continue;
      const eng = graph.getEngram(id);
      if (!eng || eng.archived) continue;

      // 3.1 即时检查 Fact 节点的本地文件锚点是否还存活
      if (eng.type === 'fact' && !this.verifyFileAnchorsAlive(eng)) {
        eng.verification = 'stale';
      }

      const verifFactor =
        eng.verification === 'user_explicit' ? 1.2 :
        eng.verification === 'code_verified' ? 1.0 :
        eng.verification === 'unverified'    ? 0.6 : 0.25; // stale 大幅降权

      const halfLifeDays = eng.type === 'rule' ? 180 : eng.type === 'fact' ? 60 : 45;
      const daysElapsed = (now - eng.lastActivatedAt) / (1000 * 3600 * 24);
      const timeDecay = Math.exp((-Math.LN2 * daysElapsed) / halfLifeDays);

      // 最终得分公式
      const finalScore = rawEnergy * (0.5 + 0.5 * eng.strength) * verifFactor * (0.7 + 0.3 * timeDecay);
      if (finalScore >= 0.22) {
        candidates.push({
          engram: eng,
          finalScore,
          activatedByPath: trace.get(id) ?? [],
          expandDetail: finalScore >= 0.78, // 高激活度节点自动展开 detail
        });
      }
    }

    candidates.sort((a, b) => b.finalScore - a.finalScore);
    return this.applyQuotaCap(candidates, { rule: 4, skill: 3, fact: 4 });
  }

  /**
   * 内存向量余弦点积（向量入库时已完成 L2 归一化，点积即余弦相似度）
   * 5000 条 1536 维 Float32Array 遍历耗时 < 2ms
   */
  private searchVectorInMemory(
    queryVec: Float32Array,
    engrams: Engram[],
    topK: number,
    minSim: number
  ): Array<{ id: string; sim: number }> {
    const hits: Array<{ id: string; sim: number }> = [];
    for (const eng of engrams) {
      if (!eng.embedding || eng.archived) continue;
      const vec = eng.embedding;
      let dot = 0;
      for (let i = 0; i < vec.length; i++) {
        dot += queryVec[i] * vec[i];
      }
      if (dot >= minSim) hits.push({ id: eng.id, sim: dot });
    }
    hits.sort((a, b) => b.sim - a.sim);
    return hits.slice(0, topK);
  }

  private boostNode(
    energy: Map<string, number>,
    trace: Map<string, string[]>,
    id: string,
    score: number,
    reason: string
  ) {
    const prev = energy.get(id) ?? 0;
    if (score > prev) energy.set(id, score);
    const list = trace.get(id) ?? [];
    if (!list.includes(reason)) list.push(reason);
    trace.set(id, list);
  }

  private extractCodeSymbolsAndPaths(prompt: string, activeFiles: string[]): string[] { /* ... */ return []; }
  private verifyFileAnchorsAlive(eng: Engram): boolean { /* fs.existsSync 校验路径锚点 */ return true; }
  private applyQuotaCap(list: ActivationResult[], quotas: Record<EngramType, number>): ActivationResult[] { /* ... */ return list; }
}
```

### 4.3 注入给 Agent 的最终上下文格式（渐进式披露）
检索结果绝不拼成杂乱的长文，而是组装成结构化的 **认知脉冲图（Cognitive Spike Map）**，控制在 300~500 Tokens：

```xml
<engram-context>
  <!-- 1. 激活的强约束与红线 (Rules) -->
  <rule id="eng_01" score="0.92" via="Anchor:ViewMapSgin.cs -> triggers">
    [触发: 跨对局复用 UI View 缓存组件时] 严禁用 if(comp==null) 懒加载缓存组件，必须在每次绑定的 InitView 中重绑，防止指向旧局已销毁 frame。
  </rule>

  <!-- 2. 关联的代码事实与经验 (Facts & Skills) -->
  <fact id="eng_08" score="0.85" anchors="ViewMapSgin.cs:127, UIMiniMap.cs:128">
    [结论] ViewMapSgin 实例跨开局复用，UIMiniMap.InitView 每次重新绑定 m_UIFrameInfo 并调用 InitView。
    [展开证据] UIMiniMap.InitView 中仅当 m_MapSginView == null 时新建实例，因此字段生命周期长于单局 UIFrame。
  </fact>
</engram-context>
```

---

## 5. 神经元存入、更新与建链设计（写路径：Consolidation）

写路径在后台异步执行，核心目标是：**严卡入库质量、自动合并同类项、自动用新结论抑制旧结论、维持 $O(1)$ 的固定耗时**。

### 5.1 两阶段写入与四选一状态机流程图

```mermaid
flowchart TD
    RawSession["会话结束原始消息流\n(可能含数十万 Token 工具输出)"] --> Strip["阶段0：确定性脱水 (stripTranscript)\n- 保留全部 User 指令与纠正\n- 提取 Tool 参数中的文件路径/符号进候选锚点池\n- 截断超长 Tool Result 为 200 字摘要"]
    
    Strip --> LLMExtract["阶段1：受控提取毛坯 (第1次调 DSH LLM)\n施加『三不提』负向门控:\n1. 不提排错试探流水账\n2. 不提未证实猜测\n3. 不提一次性任务进度"]
    
    LLMExtract --> HasCand{"产出候选毛坯?\n(0 ~ 3 颗)"}
    HasCand -->|0 颗 (普通干活无新规)| End["直接结束 (0 入库)"]
    
    HasCand -->|遍历每颗候选毛坯 C| AnchorCheck["本地硬锚点核验 (Anchor Verification)\n检查 C.anchors 中的文件/符号在工作区是否存在"]
    AnchorCheck --> LocalRecall["局部邻居召回 (毫秒级)\n用 C 的 anchors + hubs + spikeSummary\n从 SQLite 捞出最相近的 Top-8 老神经元"]
    
    LocalRecall --> LLMJudge["阶段2：局部海马体裁决 (第2次调 DSH LLM)\n输入：【1 颗新毛坯 C】 vs 【Top-8 老邻居】\n强制输出 4 种原子动作之一"]
    
    LLMJudge --> ActionSwitch{"裁决动作 Action?"}
    
    ActionSwitch -->|1. NOOP| DoNoop["老邻居已完全覆盖:\n- 丢弃毛坯 C\n- 命中的老邻居 strength + 0.1"]
    
    ActionSwitch -->|2. MERGE| DoMerge["同类补充/细化:\n- 不新建节点！原位更新目标老邻居 #A\n- anchors 与 hubs 取并集\n- 融合 spikeSummary 与 detail\n- 老邻居 #A strength + 0.2"]
    
    ActionSwitch -->|3. SUPERSEDE| DoSupersede["冲突推翻/规则更替:\n1. 插入新神经元 #New\n2. 建立抑制边: #New --(suppresses, w=1.0)--> #Old\n3. 突触继承: 将指向 #Old 的正向上游触发边复制到 #New"]
    
    ActionSwitch -->|4. INSERT_AND_LINK| DoInsert["全新知识点:\n1. 插入新神经元 #New 并计算 1536d 向量\n2. 挂接 2~4 个 #Hub 接线板\n3. 与 Top-8 老邻居建立 triggers / relates_to 边"]
```

### 5.2 阶段 1：会话脱水与“三不提”提取器协议

在送入 DSH LLM 前，先用纯代码把原始会话压缩 90%，再用严格 Prompt 提取：

```typescript
/**
 * 阶段 1 Prompt 核心约束模板（供 DSH LLM 调用）
 */
export const EXTRACT_ENGRAM_PROMPT = `
你是一个类脑记忆系统的“记忆印迹提取器”。请从以下脱水后的会话记录中，提取 0 到 3 颗具有长期跨会话复用价值的原子神经元（Engram）。

【严厉禁止提取的内容（三不提原则）】
1. 严禁提取过程流水账：不要记录“先查了A发现不对，又看了B”的过程；如果排查出了Bug根因，必须直接提炼为“现象/触发场景 -> 根本原因 -> 核验/修复方法”的因果律（type: "skill"）。
2. 严禁提取一次性任务进度：如“已提交 CL 12345”、“已完成某文档重写”等仅对当天当次任务有意义的状态，一律丢弃。
3. 严禁提取未经证实的猜测：凡是被用户反驳、或代码未实读确认的中间假设，一律丢弃。若会话无长期沉淀价值，直接返回空数组 []。

【神经元切分要求】
- 单一职责：每颗神经元只表达一个独立知识点（rule / skill / fact）。
- 感受器对齐：triggerWhen 必须写清楚“未来在什么具体场景/遇到什么问题时应该想起这条记忆”。
- 硬锚点必填：凡涉及具体代码、配置、工具的记忆，anchors 必须填入准确的文件名、类名、方法名或命令名。
`;
```

### 5.3 阶段 2：局部邻居四选一裁决与“突触继承”实现

当候选毛坯 `C` 与捞出的 `Top-8` 老邻居送给 LLM 裁决后，按返回的 JSON 执行确定性图事务。其中最关键的是 **`SUPERSEDE`（更替）时的突触继承算法**：

```typescript
export class EngramConsolidator {
  /**
   * 执行 LLM 裁决出的四选一状态机动作（在单个 SQLite 事务中完成）
   */
  public applyDecision(
    candidate: Omit<Engram, 'id' | 'strength' | 'accessCount' | 'createdAt' | 'lastActivatedAt' | 'archived'>,
    decision: ConsolidationDecision,
    store: MemoryGraphStore
  ): void {
    const now = Date.now();

    switch (decision.action) {
      case 'NOOP': {
        // 已被老节点完全覆盖：仅强化老节点，不产生冗余碎片
        store.boostEngramStrength(decision.targetId, 0.1, now);
        break;
      }

      case 'MERGE': {
        // 原位融合：把新案例/新锚点合入老节点，防止同主题碎成多篇
        const old = store.getEngram(decision.targetId);
        if (!old) break;
        const mergedAnchors = Array.from(new Set([...old.anchors, ...decision.addedAnchors]));
        const mergedHubs = Array.from(new Set([...old.hubs, ...decision.addedHubs]));
        store.updateEngramContent(decision.targetId, {
          triggerWhen: decision.mergedTriggerWhen,
          spikeSummary: decision.mergedSpikeSummary,
          detail: decision.mergedDetail,
          anchors: mergedAnchors,
          hubs: mergedHubs,
          strength: Math.min(1.0, old.strength + 0.2),
          lastActivatedAt: now,
        });
        break;
      }

      case 'SUPERSEDE': {
        // 冲突推翻：插入新节点 -> 建立抑制边 -> 继承老节点的上游兴奋突触
        const newId = store.insertEngram({
          ...decision.newEngram,
          strength: 0.75,
          accessCount: 1,
          createdAt: now,
          lastActivatedAt: now,
          archived: false,
        });

        for (const oldId of decision.supersededIds) {
          // 1. 建立强抑制突触：一旦新节点被点亮，老节点能量直接清零
          store.upsertSynapse({
            sourceId: newId,
            targetId: oldId,
            relation: 'suppresses',
            weight: 1.0,
            updatedAt: now,
          });

          // 2. 突触继承：原本指向老节点的 triggers/relates_to 边，自动改道/复制到新节点
          for (const incomingEdge of store.getIncomingEdges(oldId)) {
            if (incomingEdge.relation === 'suppresses') continue;
            store.upsertSynapse({
              sourceId: incomingEdge.sourceId,
              targetId: newId,
              relation: incomingEdge.relation,
              weight: incomingEdge.weight * 0.9,
              updatedAt: now,
            });
          }

          // 3. 大幅削弱被替代老节点的基础强度
          store.boostEngramStrength(oldId, -0.4, now);
        }
        break;
      }

      case 'INSERT_AND_LINK': {
        // 全新知识：插入节点并按裁决结果与局部邻居连上突触
        const newId = store.insertEngram({
          ...decision.newEngram,
          strength: 0.6,
          accessCount: 1,
          createdAt: now,
          lastActivatedAt: now,
          archived: false,
        });

        for (const link of decision.links) {
          if (link.direction === 'outgoing' || link.direction === 'bidirectional') {
            store.upsertSynapse({
              sourceId: newId,
              targetId: link.targetId,
              relation: link.relation,
              weight: link.weight,
              updatedAt: now,
            });
          }
          if (link.direction === 'incoming' || link.direction === 'bidirectional') {
            store.upsertSynapse({
              sourceId: link.targetId,
              targetId: newId,
              relation: link.relation,
              weight: link.weight,
              updatedAt: now,
            });
          }
        }
        break;
      }
    }
  }
}
```

---

## 6. 记忆代谢：动态强化、验证与删除（Metabolism & Pruning）

### 6.1 运行期赫布学习（Hebbian Co-activation —— 零 LLM 成本）
人脑中“同时被激活并解决问题的神经元，突触会自动变粗”。在每次会话（或单轮任务）结束时，用纯确定性逻辑更新突触：

1. **判定“有效命中（Effective Hit）”**：
   假设本轮检索点亮并注入了神经元集合 $S = \{e_1, e_2, e_3, e_4\}$。检查本轮 Agent 实际调用的工具参数（如 `Read`/`Edit`/`Grep` 的目标文件或符号）和最终回复文本：
   * 若 $e_i$ 的 `anchors` 或关键结论在执行中被实际采纳，且用户未发生负向纠正（如“不对/看错了”），则标记 $e_i \in S_{\text{used}}$。
2. **赫布突触增强**：
   * 对所有 $e_i \in S_{\text{used}}$：`accessCount += 1`，`strength = min(1.0, strength + 0.05)`。
   * 对任意两颗在本轮**共同立功**的神经元 $(e_i, e_j) \in S_{\text{used}} \times S_{\text{used}}$：
     * 若已有突触边 $\rightarrow$ `weight = min(1.0, weight + 0.08)`；
     * 若原本无直接边（比如之前是靠 Hub 绕过来的） $\rightarrow$ 自动新建一条双向 `co_activated` 突触（初始 `weight = 0.25`），**为高频配合的记忆修筑直达高速公路**。
3. **陪跑噪音衰减**：
   * 若 $e_k \in S$ 被检索注入了，但全程未被使用（陪跑噪音），将其上游传导边的 `weight = max(0.05, weight - 0.02)`。

### 6.2 遗忘曲线与两级删除（Archive $\rightarrow$ Hard GC）
后台代谢任务按以下公式定期巡检所有活跃神经元：

$$\text{Vitality}(u) = \text{Strength}(u) \cdot 2^{-\frac{\Delta t_{\text{days}}}{\text{HalfLife}(u)}} + 0.2 \times \max_{e \in \text{InEdges}(u)} \text{Weight}(e)$$

* **第一级：休眠归档（Soft Archive）**
  当满足以下任一条件时，将 `archived` 置为 `1`（从日常检索与内存向量池中移出，不占计算资源）：
  1. 被另一颗活跃神经元通过 `suppresses` 抑制边压制超过 14 天；
  2. `verification == 'stale'`（绑定的代码文件或符号已消失）且超过 7 天未被修复；
  3. 非 `rule` 节点，且综合存活分 $\text{Vitality}(u) < 0.15$。
* **第二级：物理清除（Hard Delete）**
  归档状态持续超过 60 天且没有任何入边指向它的废弃节点，直接从 SQLite 中物理 `DELETE` 节点及其关联突触，彻底释放空间。

---

## 7. 存储层概要设计（SQLite 轻量表结构）

虽然暂不进入编码，但为保证架构自洽，底层仅需 **4 张核心表**（单 `.db` 文件，开启 `PRAGMA journal_mode = WAL`）：

```sql
-- 1. 神经元主表 (向量直接存为 6KB Float32 BLOB，零外部扩展依赖)
CREATE TABLE engrams (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('rule', 'skill', 'fact')),
  trigger_when TEXT NOT NULL,
  anchors_json TEXT NOT NULL DEFAULT '[]',
  hubs_json TEXT NOT NULL DEFAULT '[]',
  spike_summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  embedding_blob BLOB,
  verification TEXT NOT NULL DEFAULT 'unverified',
  anchor_hash TEXT,
  strength REAL NOT NULL DEFAULT 0.6,
  access_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_activated_at INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0
);

-- 2. 突触关系表 (有向带权图)
CREATE TABLE synapses (
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('triggers', 'relates_to', 'refines', 'co_activated', 'suppresses')),
  weight REAL NOT NULL DEFAULT 0.5,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, target_id, relation)
);
CREATE INDEX idx_synapses_target ON synapses(target_id);

-- 3. 锚点与 Hub 倒排映射表 (加速毫秒级确定性点火)
CREATE TABLE engram_cues (
  cue_type TEXT NOT NULL CHECK(cue_type IN ('anchor', 'hub')),
  cue_value TEXT NOT NULL,
  engram_id TEXT NOT NULL,
  PRIMARY KEY (cue_type, cue_value, engram_id)
);
CREATE INDEX idx_cues_lookup ON engram_cues(cue_value);

-- 4. FTS5 全文检索引擎 (仅索引感受器与脉冲摘要)
CREATE VIRTUAL TABLE fts_engrams USING fts5(
  engram_id UNINDEXED,
  trigger_when,
  spike_summary,
  anchors_text
);
```

---

## 8. 后续细化与演进路线（待开发阶段拍板项）

当后续准备进入开发阶段时，可按以下 3 个里程碑逐步推进：
1. **M1：核心图谱与扩散激活引擎（纯逻辑层）**
   * 实现 SQLite 存储层、`EngramActivator`（双路点火 + 2 跳扩散 + 抑制边 + 内存向量点积）与单元测试。
2. **M2：DSH 会话脱水提取与四选一整合器**
   * 对接 DSH Host 的 LLM 调用服务与远端 Embedding 网关，跑通会话结束后的后台提取与 `NOOP / MERGE / SUPERSEDE / LINK` 闭环。
3. **M3：Hook 挂载与 DSH 可视化管理页签（可选）**
   * 挂载到会话生命周期，并在 DSH 客户端提供神经元图谱可视化检视与手动修剪界面。
