# Citation 正确性抽检

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\auto2-full80-2026-12-04.jsonl`
- 抽检答案点：74

| 指标 | 值 |
| :--- | ---: |
| 被 section 支持 | 58/74 |
| 支持率 | 0.784 |
| citation 指向缺失 section | 0 |

## 明细

| id | supported | reason |
| :--- | :--- | :--- |
| kbq-0001 | yes | section 明确说明 VirtualButton.CastSkill 填 _castOper 并调用 NewSendSkillBattleOperData，发送封装在预测回滚开关下执行 GenOperSeqIndex+ProduceIn |
| kbq-0001 | yes | section 明确写道 SendBattleOperData 在主线程从 SimplePool 取 Cmd_Battle_Oper_CS、写 iOperTypeId、SdpWrapper.sdpToBytes 序列化后按 Pack_Rel |
| kbq-0001 | yes | KB section 明确描述：Cmd_Battle_Oper_SC → LogicFrameManager.ProcessOneFrameOper → 逐条 DisPatchBattleOper → 经 _battleOperEventL |
| kbq-0001 | yes | section 明确说明 LogicSkillComp.EnterCoolDown 传入 TimerBase 当前时间和 skill.m_ModelData.m_CoolDownTime，且 CoolDownComp.EnterCoolDo |
| kbq-0002 | yes | KB明确说明每帧由技能更新驱动，技能进入Cast态后调用BulletUpdate。 |
| kbq-0002 | yes | KB section 原文明确写出每帧推进顺序与结论完全一致。 |
| kbq-0003 | yes | section 明确包含共用入口 Effect_CommonAttack、召唤物伤害归算主人、CalcFunWork 表格公式与程序公式字典及 CalcRet 正负含义，流程图也显示表格公式到程序公式字典的顺序。 |
| kbq-0003 | yes | section 的流程图与主链步骤明确写明 CalcRet 后进入 UpdateCalcAddHurt 减伤管线（Para5>0 跳过），管线内依次为治疗修正、OnBeforBeHurt、LogicHurtCalc 统计（只记录不改值），与 |
| kbq-0003 | yes | KB 明确 BeAttackNotiy 受击通知在闪避 roll 之前，且闪避 roll 判定 miss 时将伤害置 0（图中“miss 置 0”）。 |
| kbq-0003 | yes | section 的流程图明确列出 CommonAttackShield 按 NUM→HIT 处理，完全吸收 return 不扣 HP，未完全吸收进入 BeAttackSetAttr 并执行 realDamage=LastHit→SetAtt |
| kbq-0003 | yes | KB 流程图与主链步骤均显示护盾扣血后执行 AfterExecuteDamage，再 SetShowSkillEff，最后 ISHOW_SkillModifyHP 飘字消费。 |
| kbq-0004 | yes | section 明确说明该值>0 触发减层续命、值=Para3/1000，且 InitConfig 对所有 OperEnum 无条件计算（含185）。 |
| kbq-0004 | yes | KB section 明确描述了执行时 Ovelap 减该值并 Math.Max 钳 0、AddTime/ChannelNum/ChannelTimePast 重置及再调用 Modify(1)，与结论一致。 |
| kbq-0004 | yes | section明确说明重置后仍有层返回false续命，层尽返回true并进入Finish结束效果。 |
| kbq-0004 | yes | section 末尾明确写道 OnTimeout 已不再发卡牌统计，直接支持结论。 |
| kbq-0005 | yes | KB 表 B2 明确记载：DOT 中当 Para8>0 且 pAttack.m_bDeath 为真时直接 return，攻击者死亡后停止跳伤害，与结论一致。 |
| kbq-0005 | yes | B2 明确记载表现侧击飞/受击时 Para8==1 表示忽略韧性且除数取 10000，与结论一致。 |
| kbq-0005 | yes | 表中明确列出多个字段（如B2、B8）逻辑侧与表现侧语义不同，并标注为“异义/同字段两层完全不同语义”，支持该结论。 |
| kbq-0006 | yes | KB「确定性」条目原文明确写明逻辑子弹全程使用 double、DVector2、QuaternionD，随机只用 GameRandom，时间只取逻辑帧时间，与结论完全一致。 |
| kbq-0006 | yes | 确定性条目明确写明表现层 float 与表现线程时间不参与逻辑结算。 |
| kbq-0006 | no | section 仅说明子弹这一实体的逻辑计算在逻辑线程按帧确定性执行，结论将其扩大为逻辑层所有计算，超出 section 范围。 |
| kbq-0006 | yes | KB第一条明确列出战斗逻辑确定性要求包含禁 float/Mathf 和容器遍历顺序。 |
| kbq-0007 | yes | KB明确三量可不同，并给出m_iVal为飘字、realDamage=LastHit用于扣血、m_iRealDamage=GetHP前后差值；排查建议可由三量差异直接推出。 |
| kbq-0007 | yes | section按顺序列出治疗上限(:1167-1186)→事件修正(:1188-1199)→LogDamage(:1200-1201)→realDamage=LastHit(:1234)→SetAttr HP(:1253)→m_iRealD |
| kbq-0007 | yes | section 明确 LastHit 补刀修正含时间窗/伤害门槛/小兵类型/血量百分比，且 realDamage=LastHit、飘字与扣血可不同，支持该结论。 |
| kbq-0007 | yes | KB 明确 m_iVal 为飘字且注释称不能修改，realDamage=LastHit，并直接写明飘字与扣血可不同，支持二者不应按同一量核对。 |
| kbq-0008 | yes | KB明确CheckCastCond为逻辑层条件校验、注释要求无副作用、按配置位返回SPELL_CAST_RESULT，且bMsg控制失败提示；Cast_Cond为bit0-30。 |
| kbq-0008 | no | KB支持只读预校验、普攻不判CD及配置缺失返回NO_SPELL，但未提及CheckCastCond，无法确认“并非CheckCastCond”。 |
| kbq-0008 | no | KB 只说明 Enqueue 时 CD/技能ID锁/蓄力锁不进队列，并未支持“Show 侧出队时”该规则；出队条件另有不同。 |
| kbq-0009 | yes | section 明确说明 Trigger 四级链中四个配置字段各管一级，④施放级由 m_CastType 负责且仅在 TriggerSpell 的施放分派中消费，与事件(m_LockID)、判定(m_TriggerJudge[0])、条件( |
| kbq-0009 | no | KB 仅说明用 m_CastType 查 m_TriggerCastList[ct] 委托表执行施放函数，未提及取 TriggerCast_N 或 N 等于 CastType 值的命名规则。 |
| kbq-0009 | no | section 明确 P1..P6 与 m_SpecialPara 随 CastType 变化，但未说明 CastPara1Extra..6Extra 的解释方式随 CastType 变化，结论部分超出。 |
| kbq-0009 | no | section 支持 m_CastType 降宽为 ushort 及 U16 越界（含负数）LogError 钳边界，但未提及值域 [0..888]，该具体值域超出 section 内容。 |
| kbq-0009 | yes | KB明确：ShowSkill.TryCreatePredictionRotationEffects 过滤要求 m_CastType==SrcSkillDirTarget（ShowSkill.cs:419-427），该值属于过滤条件之一，修改 |
| kbq-0010 | yes | KB section 明确说明在 BattleData partial（表现侧）新增 `[IShowEvent] public void ISHOW_Xxx(参数)`，方法名必须带 `ISHOW_` 前缀，否则生成器抛异常；参数 unman |
| kbq-0010 | yes | KB 第 3 点明确说明不手改 EGameEvent 枚举与任何 *.Gen.cs，并在 Editor 非运行态通过 TestGMInspector 点「生成IShow代码」触发生成器。 |
| kbq-0010 | no | section 只说生成器覆盖 Gen 文件并重写 EventDefine.cs 的 _ISHOW_BEGIN_.._ISHOW_END_ 区间，未明确提到具体覆盖 ISHOW.Gen.cs / ISHOW.Interface.Gen.cs |
| kbq-0010 | no | section 仅支持“插入 ISHOW_RippleFlame 致其后 ISHOW_* 隐式值 +1，属运行时内部变更”，但未提及“187 个”这一具体数量，结论中该量化细节超出 section 内容。 |
| kbq-0010 | yes | section 第4点明确逻辑侧调 BattleData.ISHOW.ISHOW_Xxx(args) 且双路径闸门由生成方法自带；第5点明确旧路径 EventCenter 监听由 CreateEventListener 注册、新路径槽位由  |
| kbq-0011 | yes | KB 明确描述 Trigger 为四级判定链（m_LockID→m_TriggerJudge[0]→m_Condition→m_CastType），并说明 TriggerSpell 中调用 m_TriggerCastList[ct] 执行施 |
| kbq-0011 | yes | KB 明确覆盖逻辑创建、BulletUpdate 逐帧处理、Cast 中 AOI/形状筛选结算目标，以及死亡后回池回收，结论主链均有对应描述。 |
| kbq-0011 | yes | 该 section 明确描述了 Effect 触发、Effect_CommonAttack 共用入口、eHurtType 分支，以及减伤→统计→受击通知→闪避→护盾（含扣血与死亡判定）→后置吸血→飘字的完整顺序，与结论一致。 |
| kbq-0011 | yes | KB 明确描述逻辑/表现两条并行链：技能事件创建 ShowBulletSkill 表现子弹，Tiny 层每帧自行积分飞行，Unity 层同步位置，销毁时表现对象回池、GameObject 挂回缓存复用。 |
| kbq-0012 | yes | KB 明确说明 BeAttackSetAttr 尾部死亡门调用 GetHPEmpty，且 GetHPEmpty 共享血量优先，否则检查 m_Hp<=0。 |
| kbq-0012 | no | section 只分别列出 GetHPEmpty 与 TryFighterDeath 的内部顺序，未说明 GetHPEmpty 判定死亡后会调用 TryFighterDeath；调用关系超出 section。 |
| kbq-0012 | yes | KB 明确列出正常死亡序列为 OnDeathTrigger→OnBeforeKillTrigger→OnDeath(pAtk.GetOwner())→OnKillTarget→OnDeadEndTrigger，与结论一致。 |
| kbq-0012 | yes | KB section 明确列出 LogicFighter.OnDeath 中 m_uDeadTime 赋值、SetDeath(true)、星域待决/清理状态下 DomainCastOnDeath 打断及 eTT_AfterDead 触发，与 |
| kbq-0012 | no | section 仅说明 eTT_Death 写入 ReliveType，且 ReliveType 用于 ISHOW_PlayerDead 死亡分支；未说明复活类型由 ReliveType 决定，复活流程（TryRelive→ISHOW_Pl |
| kbq-0013 | yes | KB 首条明确列出三量可不同，并分别定义 m_iVal 飘字（含溢出）、realDamage=LastHit 扣血、m_iRealDamage=GetHP 差值，与结论完全一致。 |
| kbq-0013 | yes | KB明确引用注释称m_iVal不能修改以保证飘字相同，并说明realDamage=LastHit、飘字与扣血可不同。 |
| kbq-0013 | yes | KB 明确列出先 SetAttr HP(realDamage)(:1253)，随后 m_iRealDamage=GetHP()-lastHP(:1260)，并写 InflictHpChangeOverflow/TakenHpChangeOv |
| kbq-0014 | no | section 只说明正值走旧字典、负值走新通用条件体系，并列出 UniversalConditionType 与 LogicConditionFactory，但未提及“取反后即 UniversalConditionType”这一映射细节。 |
| kbq-0014 | yes | section 明确说明负值统一映射 Para1=SecondType、Para2=ThirdType，Para3/Para4 进 primitive[0]/[1]，并与正值“四参各类型自定义”完全不同。 |
| kbq-0014 | yes | KB 明确列出负值条件有状态且正值 TCT 全 static 无状态，与结论一致。 |
| kbq-0014 | yes | KB 明确写明 hurtValue 以 ref 传入正值条件函数、条件 32 读 m_iVal，且负值路径完全不传 hurtValue。 |
| kbq-0014 | no | section 只说明正值未注册 return true、负值空集合恒 Success，未提到未识别负值类型时工厂返回 null，也未说明由此生成空集合 Check 恒为 true，结论超出 section。 |
| kbq-0015 | yes | section 明确说明该函数返回值同时被当作 GM 传送目标，因此不能在此返回零，与结论一致。 |
| kbq-0015 | no | section 只说禁拖判断应放入口、不能在该函数返回零，并未支持“改为返回零这个做法”，结论后半与原文矛盾。 |
| kbq-0016 | yes | section 明确写明「事件类型在 m_LockID（字段名误导）」，并给出运行时表达式 `TriggerEvent.m_eType => (eTriggerType)m_BaseData.m_LockID`，与结论完全一致。 |
| kbq-0016 | yes | 该 section 明确写出第①级为事件 m_LockID→m_eType（决定何时被通知），并由运行时 m_eType=(eTriggerType)m_BaseData.m_LockID 佐证，与结论完全一致。 |
| kbq-0019 | no | KB 仅分别说明 Trigger 配置表及各字段含义，未提及由这四个字段组成“四级判定链”，结论超出 section。 |
| kbq-0019 | yes | KB明确说明表现运行层不读m_TriggerJudge，表现层也不读触发器m_SpecialPara/m_SpecialParaUint，且BattleShow命中为不同字段。 |
| kbq-0019 | yes | 该 section 明确说明：表现层没有 OPER_TYPE 分派表，按特效资源名（m_StatusEffect/m_TargetEffect/m_SpecialEffect）加同步事件驱动，且 m_OperEnum 在表现层只有零星判断， |
| kbq-0020 | yes | section 明确写明 m_OperParams[0..10] ← m_Para0..10，且 m_DPara[0..10] ← m_FPara0..10、FPara 逻辑消费走 m_DPara。 |
| kbq-0020 | yes | KB section 明确说明镜像的 _OperParams[0..10] 装的是 m_FPara0..10，且与逻辑侧同名数组内容不同。 |
| kbq-0020 | yes | section 明确写明镜像数组的公开访问器 m_OperParamsReadOnly 被注释掉且该数组只写不读。 |
| kbq-0020 | yes | section 明确写明 LogicParam 守卫不对称：镜像判负下标加越界，逻辑侧只判上界，负下标直接进数组索引。 |
| kbq-0021 | yes | KB section 明确列出新建路径 ctor→Init() 的全部步骤，与结论一致。 |
| kbq-0021 | yes | KB 原文明确写明池复用 ReInit() 会重置 RVO/Trigger/属性/Skill/Equip/OwnSkill、将 SpecialAOI 置空、调用 ResetDirtyComp，并清 Aura/CD/视野，与结论逐项一致。 |
| kbq-0021 | yes | KB section 明确说明召唤物构造跳过 AttrComp、由 OnAttrCompInit 懒创建，且池复用时 LogicSummons 先 Release(m_AttrComp) 再由 base 重建，不走 ReInit。 |
| kbq-0022 | yes | section 首条明确写明逻辑时钟为累加器、每帧 m_uiFrameTime += 66ms 带跳变检测、m_uiFrame=m_uiFrameTime/66、LogicUpdate 传固定 66，与结论一致。 |
| kbq-0022 | no | KB仅说明EnterBattle中ResetUIFrameTime清零m_uiFrameTime，未提及清场时也如此，结论超出section。 |
| kbq-0022 | no | 主体虽匹配，但结论称战斗逻辑计时不依赖实时钟过于绝对；KB明确预测链刻意用实时钟。 |
| kbq-0022 | yes | KB section 明确写明实时钟只用于节流、追帧 pacing、统计，且预测链刻意使用实时钟，与结论一致。 |
