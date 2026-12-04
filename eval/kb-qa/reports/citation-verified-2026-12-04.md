# Citation 正确性抽检

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\verified-full80-2026-12-04.jsonl`
- 抽检答案点：76

| 指标 | 值 |
| :--- | ---: |
| 被 section 支持 | 71/76 |
| 支持率 | 0.934 |
| citation 指向缺失 section | 0 |

## 明细

| id | supported | reason |
| :--- | :--- | :--- |
| kbq-0001 | yes | section 明确说明 VirtualButton.CastSkill 填 _castOper 并调 NewSendSkillBattleOperData 发送，且枚举 2=CastSkill。 |
| kbq-0001 | yes | KB section 明确描述了发送封装在预测回滚开关下先 GenOperSeqIndex + ProduceInputCache，并在 m_bCombineSkillOpt 且 IsAll5V5Map // IsNewMode 时压缩为  |
| kbq-0001 | yes | KB明确写明SendBattleOperData在主线程从SimplePool取Cmd_Battle_Oper_CS、写iOperTypeId、sdpToBytes序列化后按Pack_Reliable/UnReliable发包，与结论一致。 |
| kbq-0001 | yes | KB 明确写明 Cmd_Battle_Oper_SC 回帧进入 LogicFrameManager.ProcessOneFrameOper，逐条 DisPatchBattleOper，含 pause/ignoreOper 门控且先过 AFK |
| kbq-0001 | yes | KB 明确描述分派器以 _battleOperEventList.TryGetValue 查回调并最终进入 on_OperType_Battle_CastSkill 反序列化执行，与结论一致。 |
| kbq-0002 | yes | section 明确写道每帧由 LogicSkillComp.Update 遍历技能列表，技能进入 Cast 态后调用子弹的 BulletUpdate。 |
| kbq-0002 | yes | KB section 明确写出每帧推进顺序与结论完全一致。 |
| kbq-0002 | yes | KB明确写道：位置推进由各子类覆写，例如直线弹按 speed*dt 积分（LogicDirBullet.cs:133）。 |
| kbq-0003 | yes | 该节明确说明伤害由 effect 触发、普攻/技能/治疗共用 Effect_CommonAttack 入口并按 eHurtType 分支，且主链第 2 步为召唤物伤害归算主人，三点均被覆盖。 |
| kbq-0003 | yes | 该段明确说明 CalcFunWork 先走表格公式（DPara[10] 门控），再走程序公式字典，产出 CalcRet，且 m_iVal 负=伤害、正=治疗。 |
| kbq-0003 | yes | section 明确给出 UpdateCalcAddHurt（Para5>0 跳过）→ BeAttackNotiy → 闪避 roll（miss 置 0）的顺序，与结论一致。 |
| kbq-0003 | yes | KB 的流程图明确写出 CommonAttackShield 先结算 NUM 盾再结算 HIT 盾，完全吸收则 return 不扣 HP，否则 BeAttackSetAttr 中 realDamage=LastHit → SetAttr H |
| kbq-0004 | yes | section 明确写出该值=Para3/1000、InitConfig 对所有 OperEnum 无条件计算（含 185），且 >0 触发减层续命。 |
| kbq-0004 | yes | section 明确写出 Ovelap 减该值并 Math.Max 钳 0、AddTime=0、ChannelNum=m_DefaultChannelNum、ChannelTimePast=0 整体重置计时后再 Modify(1)，与结论一 |
| kbq-0004 | yes | section 明确说明重置后仍有层返回 false 续命，层尽返回 true 进入 Finish。 |
| kbq-0004 | yes | KB section 明确写明 OnTimeout 已不再发卡牌统计，与结论一致。 |
| kbq-0005 | yes | B2 明确说明 DOT 中 Para8>0 且 pAttack.m_bDeath 时直接 return，停止跳伤害。 |
| kbq-0005 | yes | B2 明确写到：击飞/受击场景中 Para8==1 表示忽略韧性，除数 10000，与结论一致。 |
| kbq-0005 | yes | section 明确要求“改任何一行涉及的字段前，先确认两侧消费点”，并通过 B1、B2、B8、B12 等字段的“逻辑侧语义”与“表现侧语义”对比，标注了异义以及共享位域、同义双实现，支持该结论。 |
| kbq-0006 | yes | KB 首条明确写明逻辑子弹全程使用 double、DVector2、QuaternionD。 |
| kbq-0006 | yes | section 明确写明“随机只用 GameRandom”。 |
| kbq-0006 | yes | section 的确定性条目明确写明时间只取逻辑帧时间，表现层 float 与表现线程时间不参与逻辑结算，与结论一致。 |
| kbq-0007 | yes | section 明确区分 m_iVal 飘字与 realDamage=LastHit 扣血，并写明「飘字与扣血可不同」，直接支持结论。 |
| kbq-0007 | yes | KB section 明确给出相同排查顺序：m_iValidValue→AttackHurtEvent/TargetBeHurtEvent→SkillChainLogger.LogDamage。 |
| kbq-0007 | yes | KB section 明确包含 realDamage=LastHit、m_iVal 注释、SetAttr HP(realDamage) 及 m_iRealDamage=GetHP()-lastHP 的顺序与说明。 |
| kbq-0007 | no | section 仅提到 LastHit 补刀修正及其配置项，并交叉引用无敌拦截，未说明本次伤害是否实际受二者影响，缺少确认结论。 |
| kbq-0008 | yes | KB 明确 CheckCastCond 按配置位逐项检查并返回 SPELL_CAST_RESULT、注释要求无副作用；bMsg 控制校验失败是否弹提示。 |
| kbq-0008 | yes | section 明确说明可放由路径预设掩码与 m_CastCondition 合并、剔除排除位后逐位校验，另有不受位控制的无条件门禁。 |
| kbq-0008 | yes | KB 明确列出 ShowUnitAIComp.TryUseSkill 的失败序（死亡→DEATH、同技能在途→SEVER_BUSY、上一请求未回→Enqueue(2)或BUSY），并说明 ILOGIC 预校验失败→Enqueue(1) 且普 |
| kbq-0009 | yes | KB明确四级各由不同字段负责：m_CastType仅对应第④级施放分派，事件/判定/条件分别由m_LockID、m_TriggerJudge[0]、m_Condition负责。 |
| kbq-0009 | yes | section 明确说明 m_CastType/TriggerCast 是施放分派字段，查 m_TriggerCastList[ct] 委托表执行施放函数，与结论一致。 |
| kbq-0009 | yes | KB明确给出 static Dictionary<int,TriggerCast> m_TriggerCastList（TC:694），并声明唯一写入点 InitCastList()（TCc:129-247），全 MobaBattle 无其 |
| kbq-0009 | yes | 术语表明确说明 TriggerCastType 有 107 个值并与分派表一一对应，且 TriggerCast_N 中 N=CastType 值。 |
| kbq-0009 | yes | KB 中 m_CastType 条目明确写明：Z 压缩为 ushort，值域 [0..888]。 |
| kbq-0010 | yes | KB 明确说明在 BattleData partial 新增 [IShowEvent] ISHOW_Xxx、方法名必须 ISHOW_ 前缀否则生成器抛异常，且参数类型决定按值或引用槽。 |
| kbq-0010 | yes | KB 第3条明确说明不手改 EGameEvent 枚举与任何 *.Gen.cs，须在 Editor 非运行态由 TestGMInspector 点「生成IShow代码」，生成器覆盖 Gen 文件并自动重写 EventDefine.cs 的  |
| kbq-0010 | yes | section 第4、5点明确覆盖：逻辑侧调 BattleData.ISHOW.ISHOW_Xxx、双路径闸门生成方法自带、旧路径 EventCenter 监听由 CreateEventListener 注册、新路径槽位由 SetupHan |
| kbq-0010 | yes | section 明确生成代码 CreateEventListener 逐个将 ISHOW_* 事件注册到 BattleData.ISHOW_* 同名方法，且 RemoveEvent 按 [_ISHOW_BEGIN_, _ISHOW_END_ |
| kbq-0011 | no | 四级判定链（m_LockID→eType、m_TriggerJudge[0]→JudgeType、m_Condition 两套互斥、m_CastType→m_TriggerCastList 委托表）均被 section 明确支持，但结论末尾 |
| kbq-0011 | yes | section 完整覆盖结论各环节：初始化按 BULLET_TYPE 调 LogicSkill.CreateBullet() 从池取实现类；每帧由 LogicSkillComp.Update 在 Cast 态调用 BulletUpdate， |
| kbq-0011 | yes | KB明确说明命中结算集中在技能 Cast()，先AOI粗筛、再形状精筛得到目标集合，然后逐个目标执行效果。 |
| kbq-0011 | yes | section 的流程图与主链步骤顺序完全对应：Effect_CommonAttack→CalcFunWork 产出 CalcRet→UpdateCalcAddHurt 减伤→BeAttackNotiy（受击通知先于闪避 roll）→Com |
| kbq-0011 | yes | KB明确说明子弹死亡有两个入口：配置化销毁条件与目标丢失/被中断；死亡时先发子弹结束事件，再按是否正常结束决定表现标志，最后回池。 |
| kbq-0012 | yes | KB 明确 BeAttackSetAttr 尾部调用 GetHPEmpty，共享血量优先且 m_Hp<=0 判定，并列出随后 TryFighterDeath。 |
| kbq-0012 | yes | section 明确列出 TryFighterDeath 中 m_bDeath→true(:1378-1379)、IsDeathProgress(:1382-1383)，且正常死亡序列依次为 OnDeathTrigger→OnBeforeK |
| kbq-0012 | yes | section 明确列出三点：eTT_Death 写 ReliveType、OnBeforeKillTrigger 核心 eTT_BeforeKillHero(:834)、LINGZHU/SHENGUI 彩蛋击杀助攻收集(:836-896) |
| kbq-0012 | yes | KB section 明确描述了 LogicFighter.OnDeath 中先记录 m_uDeadTime、调用 SetDeath(true)，再按四个星域状态条件调用 DomainCastOnDeath，随后触发 eTT_AfterDe |
| kbq-0013 | yes | section 明确说明三量可不同：m_iVal 为含溢出的飘字值，realDamage=LastHit 扣血，m_iRealDamage=GetHP 差值。 |
| kbq-0013 | yes | section 明确三量可不同，并引用注释说明 m_iVal 不能修改因为飘字要相同，且指出飘字与扣血可不同。 |
| kbq-0013 | yes | section 明确列出 SetAttr HP(realDamage)(:1253)，随后 m_iRealDamage=GetHP()-lastHP(:1260)，与结论一致。 |
| kbq-0014 | no | section 只说明负值走通用条件体系并列出 UniversalConditionType/LogicConditionFactory，未明确“取反”及 LogicConditionCollection，结论细节超出 section。 |
| kbq-0014 | no | section 只写 Para3..4=primitive，未说明 Para3/Para4 分别对应 primitive[0]/[1]，结论细化了索引，超出 section。 |
| kbq-0014 | yes | KB section 明确包含与结论相同的状态区别描述。 |
| kbq-0014 | yes | KB 明确写明 hurtValue 以 ref 传入正值条件函数，且负值路径完全不传 hurtValue。 |
| kbq-0014 | no | KB 仅说明未注册默认两者都恒通过，未提及正值 return true、负值工厂 default 返回 null 或空集合 Check 恒 true 等具体机制，结论超出 section。 |
| kbq-0015 | yes | KB明确说明坐标换算在相机定位函数中完成，并描述了投影、按视野框半宽高夹边界、除比例、翻转阵营、加中心偏移等步骤；结论与之一致。 |
| kbq-0015 | yes | KB 原文明确写道该函数返回值同时被当作 GM 传送目标，因此禁拖判断只能放在入口、不能在此返回零。 |
| kbq-0016 | yes | section 明确说明 m_LockID 是事件类型字段（int，LDATA_TRIGGER.cs:17），运行时 m_eType 由 m_LockID 强转，并决定触发器何时被通知。 |
| kbq-0016 | yes | KB 明确说明 m_TriggerJudge 是判定参数数组、事件类型在 m_LockID，且字段名有误导；m_LockID 用于事件分派，m_Condition 才是条件字段。 |
| kbq-0016 | yes | section 明确写明 eTT_Unkown(0) 永不触发、eType 精确匹配（eType 由 m_LockID 转换而来），且学技能旁路直接判断 m_LockID != (int)eTT_LearnSkill，与结论一致。 |
| kbq-0019 | yes | KB明确说明三套配置表含LDATA_TRIGGER描述触发规则，且TriggerEvent是触发器实例运行时对象并持TriggerRef配置。 |
| kbq-0019 | yes | Section明确说明Trigger是四级判定链，四个字段各管一级：事件m_LockID、判定m_TriggerJudge[0]、条件m_Condition、施放m_CastType，与结论完全一致。 |
| kbq-0019 | yes | section 明确说明表现运行层不读 m_TriggerJudge，表现层也不读 m_SpecialPara/m_SpecialParaUint，且 BattleShow 中的命中均为技能表 m_SpecialParam，属于不同字段。 |
| kbq-0019 | yes | section 明确说明表现层没有 OPER_TYPE 分派表，而是按特效资源名 m_StatusEffect/m_TargetEffect/m_SpecialEffect 加同步事件驱动，与结论一致。 |
| kbq-0020 | yes | 表格明确：逻辑层 m_OperParams / m_DPara 分别装 Para0..10 / FPara0..10，与结论一致。 |
| kbq-0020 | yes | KB明确说明活动镜像是ConcurrentSkillComp，且镜像的_OperParams[0..10]装的是m_FPara0..10，与逻辑侧同名数组内容不同。 |
| kbq-0020 | yes | section 明确包含结论中的所有对应陈述：值拷贝、直读配置、访问器被注释且只写不读、负下标守卫不对称。 |
| kbq-0020 | yes | section 明确说明 m_DPara 承载 FPara 的逻辑消费，且 m_OperParams 来自 m_Para 而非 FPara。 |
| kbq-0021 | yes | KB section 明确列出新建 ctor→Init() 路径包含结论中的所有行为。 |
| kbq-0021 | yes | KB 明确列出池复用路径为 ReInit()，并逐项包含 RVO/Trigger/属性/Skill/Equip/OwnSkill、SpecialAOI=null、ResetDirtyComp、清 Aura/CD/视野。 |
| kbq-0021 | yes | section 明确说明召唤物构造跳过 AttrComp、由 OnAttrCompInit 懒创建，且 LogicSummons 懒创建时先 Release(m_AttrComp) 再 base 重建，OnAttrCompReInit 体整 |
| kbq-0021 | yes | KB明确两条路径：Init()懒建属性组件并清CD/视野；ReInit()重置属性组件并清CD/视野。 |
| kbq-0021 | yes | KB明确提到池复位 Reset 增 DomainCastClearPending/LiveCleanup，召唤物 Init 增 ClearDomainShapeSnapshot，与结论一致。 |
| kbq-0022 | yes | section 首条明确给出累加器逻辑时钟、每帧 +=66ms、m_uiFrame=m_uiFrameTime/66、LogicUpdate 传固定 66 及跳变检测，与结论一致。 |
| kbq-0022 | yes | section 明确说明 GetElapsedTimeSinceBattleStart 直接返回累积值、全局 Timer 由它驱动，且逻辑时钟是累加器而非实时钟。 |
| kbq-0022 | yes | section 明确写明实时钟只用于节流、追帧 pacing、统计，且预测链刻意用实时钟，与结论一致。 |
