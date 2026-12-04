# Citation 正确性抽检

- run：`D:\GitHub\Synaptex\eval\kb-qa\runs\product-answer\fastfirst-full80-2026-12-04.jsonl`
- 抽检答案点：81

| 指标 | 值 |
| :--- | ---: |
| 被 section 支持 | 54/81 |
| 支持率 | 0.667 |
| citation 指向缺失 section | 0 |

## 明细

| id | supported | reason |
| :--- | :--- | :--- |
| kbq-0001 | yes | KB section 明确描述了 VirtualButton.CastSkill 填写 _castOper、经 NewSendSkillBattleOperData 发送，并支持在条件下压缩为 CastSkill_Opt。 |
| kbq-0001 | yes | section 明确描述：SendBattleOperData 经 sdpToBytes 序列化发包，服务器回帧 Cmd_Battle_Oper_SC → ProcessOneFrameOper → DisPatchBattleOper，最 |
| kbq-0001 | no | section 支持 LogicSkillComp.EnterCoolDown 按 m_CoolDownTime 设定 CD 并经 ISHOW 下发，但未提及“反序列化执行施法”。 |
| kbq-0001 | no | KB 中 ISHOW 门面双路径按 m_bUnmanagedIShowQueue/非托管队列区分；宏/非宏是 IUnity 出口形态，结论把二者混为同一双路径，故不支持。 |
| kbq-0001 | no | section 只说 UI 消费 ShowCoolDownComp 查询与 SpriteCountDownNoActive，未明确“按钮消费 ShowCoolDownComp 查询”；按钮路径仅支持 OnShowCD→VirtualButt |
| kbq-0002 | yes | section 明确给出每帧推进的固定顺序，与结论逐项一致。 |
| kbq-0002 | yes | section 明确写道“位置推进由各子类覆写，例如直线弹按 speed*dt 积分（LogicDirBullet.cs:133）”，与结论一致。 |
| kbq-0002 | yes | section 明确说明 LogicSkillComp.Update 遍历技能列表，技能进入 Cast 态后调用子弹的 BulletUpdate。 |
| kbq-0003 | yes | KB 明确说明 Effect_CommonAttack 是统一入口并按 eHurtType 分支；调用序列中先调用 PreExecuteDamage(:319) 再调用 CommonAttackDamage(:331)，并且召唤物伤害归算主 |
| kbq-0003 | yes | section 明确写明 CalcFunWork 经表格公式（DPara[10] 门控）到程序公式字典，产出 CalcRet（m_iVal 负=伤害，正=治疗） |
| kbq-0003 | yes | section 的流程图与该顺序描述完全一致：UpdateCalcAddHurt 减伤管线（Para5>0 时跳过）→ 治疗修正 → OnBeforBeHurt → LogicHurtCalc 统计（只记录）。 |
| kbq-0003 | yes | section 明确 BeAttackNotiy 受击通知在 miss roll 之前，闪避 miss 时置 0，与结论一致。 |
| kbq-0003 | yes | section 的流程图明确写了 CommonAttackShield 先结算 NUM 数值盾、再结算 HIT 次数盾，完全吸收则 return 不扣 HP，否则进 BeAttackSetAttr（realDamage=LastHit→Se |
| kbq-0004 | yes | section 明确说明该值>0 触发减层续命、等于 Para3/1000，且 InitConfig 对所有 OperEnum 无条件计算（含 185）。 |
| kbq-0004 | yes | section 明确写明执行时 Ovelap 减该值并 Math.Max 钳 0，AddTime=0、ChannelNum=m_DefaultChannelNum、ChannelTimePast=0 重置计时，再 Modify(1) |
| kbq-0004 | no | section 只说明层尽返回 true→Finish，未提及反向 Cast、EffectFreeWork 回滚属性等结束流程。 |
| kbq-0005 | no | section 仅说明 m_Para8 在 DOT 中控制“攻击者死亡后是否停跳”，未提及 Para8>0、pAttack.m_bDeath 条件或直接 return 的实现细节，结论超出 section。 |
| kbq-0005 | no | section 仅提到 m_Para8 在击飞表现里表示“忽略韧性”，未提受击表现，也未说明 Para8==1 及除数取 10000 的规则。 |
| kbq-0005 | yes | section 开头明确要求改字段前确认两侧消费点，且性质列标出异义/共享位域/同义双实现，并用 B1、B2、B8、B12 等示例说明同一字段在逻辑层与表现层含义不同。 |
| kbq-0006 | yes | KB 的「确定性」条与结论逐字一致：逻辑子弹全程用 double、DVector2、QuaternionD，随机只用 GameRandom，时间只取逻辑帧时间。 |
| kbq-0006 | no | section 仅支持“表现层 float/线程时间不参与逻辑结算”这一点，未提及表现层按速度自行积分模拟飞行、仅在转向/变速/阶段切换/时停等关键点接收离散事件校正，结论后半部分超出 section。 |
| kbq-0006 | no | section 只说明热路径在已读范围内无分配，但未提及禁止 float/Mathf 或容器遍历顺序确定性；后两点超出其内容，因此不能整体支持该结论。 |
| kbq-0006 | yes | 该节明确说明真实时间入口（系统时钟与 Unity 时间秒数接口）在逻辑分支中只能使用战斗计时，误用会破坏同步，与结论一致。 |
| kbq-0007 | yes | section 明确给出三量定义（m_iVal 飘字含溢出、realDamage=LastHit 扣血、m_iRealDamage=GetHP 差值）及对应行号（1167-1284），与 CommonAttack.cs 该扣血入口一致 |
| kbq-0007 | no | section 只说明治疗上限与伤害修正的先后顺序及三量可不同，未说明这两段是否只改动其中某一个量，结论超出 section。 |
| kbq-0007 | yes | KB 明确包含 :1233 的 m_iVal 不可修改注释、:1253 的 SetAttr HP(realDamage)，以及 :998-1141 的 LastHit 补刀修正，并说明飘字与扣血可不同，足以支持该核对结论。 |
| kbq-0007 | no | section 仅确认 :1260 的 m_iRealDamage 公式和 :1262-1263 黑板，未说明护盾吸收后剩余值才是真实扣血，无敌拦截也只引用 §3.5 无内容。 |
| kbq-0007 | no | section 只说明 dInput+=delay 削减即时伤害并写入 DELAY_DAMAGE 累计池，未提及飘字与当帧扣血错位，结论超出 section。 |
| kbq-0008 | yes | KB 明确 CheckCastCond 是逻辑层施法条件校验，注释要求无副作用，并按配置位逐项检查返回 SPELL_CAST_RESULT；Cast_Cond 为校验位枚举，与之吻合。 |
| kbq-0008 | no | KB 仅给出 TryUseSkill 的失败序（死亡→DEATH、同技能在途→SEVER_BUSY、上一请求未回→Enqueue(2)/BUSY），未说明 TryShowUseSkill 的失败顺序，结论只被部分支持。 |
| kbq-0008 | no | section 提到了死亡、同技能在途、m_bReqSkillStart、NO_LOCKTARGET 等限制，但未说明它们是否“不受位掩码控制”，结论中的位掩码判断超出 section。 |
| kbq-0008 | no | section 仅说明 bMsg 控制校验失败是否弹提示，未明确其不影响判定结果，也未提及 UI 无反馈。 |
| kbq-0009 | no | section 仅说明 m_CastType 在④级施放分派被用于查 m_TriggerCastList（且细节指向未展开的 §6.6，并提到 StatisticsTriggerCast 等旁路），并未穷尽或断言其唯一影响点，结论中的“只会 |
| kbq-0009 | no | section 未说明任何对象“不影响”这三段；结论中的“它”指代不明，且 section 只描述这三段的字段与分派机制，未涉及影响关系的判断。 |
| kbq-0009 | no | section 仅说明 m_CastType 查 m_TriggerCastList[ct] 委托表执行施放函数，未提及改写施放类型等价于换用 TriggerCast_N 函数。 |
| kbq-0009 | no | section 仅说明 P1..P6 语义随 CastType 变、m_SpecialPara 槽位含义由 CastType 决定，未明确 NExtra 语义随 CastType 变化，也未提及“必须一起核对”这一操作要求，结论超出 sec |
| kbq-0009 | no | section 仅说明该过滤要求 m_CastType==SrcSkillDirTarget，未提及任何改动会导致这类效果失效。 |
| kbq-0010 | yes | KB明确支持：在BattleData partial新增[IShowEvent] ISHOW_方法、方法名必须ISHOW_前缀、逻辑侧调用BattleData.ISHOW.ISHOW_Xxx(args)，且注册零手工。 |
| kbq-0010 | yes | section 明确说明 unmanaged 按值进 struct，string/List/类走引用槽，且 LogicLate 不支持引用参数。 |
| kbq-0010 | yes | KB section 明确写明不手改 EGameEvent 枚举与任何 *.Gen.cs，应在非运行态 TestGMInspector 点「生成IShow代码」触发生成；生成器会覆盖 Gen 文件并自动重写 EventDefine.cs 的 |
| kbq-0010 | no | section 只覆盖 ISHOW.Gen.cs 的枚举、struct、生产方法、SetupHandlers、消费回调与监听，未提及 ISHOW.Interface.Gen.cs，也未提及 Tiny 表现侧 IShowUnity_* 监听， |
| kbq-0011 | yes | KB 明确四级判定链：m_LockID→m_TriggerJudge[0]→m_Condition（两套互斥）→m_CastType，并由 m_TriggerCastList 调用施放。 |
| kbq-0011 | yes | KB明确说明技能初始化按BULLET_TYPE调用CreateBullet()创建逻辑子弹，且每帧由BulletUpdate推进并依次做AOI失效检查、半径更新、位置推进。 |
| kbq-0011 | yes | section 明确记载 Cast() 中先 AOI 粗筛、再用形状精筛得到目标，然后逐个执行效果。 |
| kbq-0011 | yes | section 明确给出同一执行链路：Effect_CommonAttack→CalcFunWork→UpdateCalcAddHurt→BeAttackNotiy 受击与闪避→CommonAttackShield 扣血与 TryFight |
| kbq-0011 | yes | KB 明确说明：子弹死亡入口分为配置化销毁条件、目标丢失或被中断；死亡时会先发出“子弹结束”事件，再回到对象池；表现侧由技能事件创建，在 Tiny 层独立积分飞行，销毁时回收复用。 |
| kbq-0012 | no | KB section 仅说明死亡门位于函数尾部(:1347-1355)，未提及调用 GetHPEmpty、共享血量优先及 m_Hp<=0 判死。 |
| kbq-0012 | yes | KB 明确给出 GetHPEmpty(:689-696) 与 TryFighterDeath(:1376-1419)，并按序列出 m_bDeath→true(:1378-1379)、IsDeathProgress(:1382-1383)，随 |
| kbq-0012 | yes | KB section 明确列出正常死亡序列为 OnDeathTrigger(:1383/:1387)→OnBeforeKillTrigger(:1392)→OnDeath(pAtk.GetOwner())(:1393)→OnKillTarg |
| kbq-0012 | yes | section 明确记载 eTT_Death 写 ReliveType、eTT_Death2 仅 Null/BuffDeathNotNum，且 LogicFighter.OnDeath(:1918-1956) 依次 m_uDeadTime、 |
| kbq-0013 | yes | KB明确m_iVal为含溢出的飘字值，并引用注释说明不能修改，否则飘字需与原值相同。 |
| kbq-0013 | yes | section 明确 realDamage=LastHit(:1234)、SetAttr HP(realDamage)(:1253)，并列出 LastHit 英雄补刀修正(:998-1141)。 |
| kbq-0013 | yes | section 明确给出 m_iRealDamage=GetHP()-lastHP，并说明飘字与扣血可不同。 |
| kbq-0014 | yes | KB 明确说明 m_Condition 正值走老字典体系、负值走新通用条件体系，与结论一致。 |
| kbq-0014 | yes | KB首条直接说明正值逐类型自定义、负值统一为Para1=SecondType、Para2=ThirdType、Para3..4=primitive，与结论一致。 |
| kbq-0014 | yes | KB 明确写明 hurtValue 以 ref 传入正值条件函数，且负值路径完全不传 hurtValue。 |
| kbq-0014 | no | section 只证实负值条件有状态、正值 TCT 全 static 无状态，未提及 LogicConditionFactory 或对象池分配。 |
| kbq-0014 | yes | section 明确说明未注册时正值走 cond:38、负值得到空集合，两者默认恒通过，直接支持该保底行为差异。 |
| kbq-0015 | yes | section 明确说明坐标换算函数的返回值同时被当作 GM 传送目标，因此不能在函数内返回零，直接支持结论。 |
| kbq-0015 | yes | KB section 明确说明坐标换算函数返回值同时被当作 GM 传送目标，因此禁拖判断只能放在入口，不能在这里返回零，直接支持结论。 |
| kbq-0016 | yes | KB 明确说明事件类型由 m_LockID 承载（字段名误导），运行时 m_eType 直接由 m_LockID 转换，并决定何时被通知，与结论一致。 |
| kbq-0016 | yes | KB section 明确写出运行时 `TriggerEvent.m_eType => (eTriggerType)m_BaseData.m_LockID`（TriggerComp.cs:419-425），并说明事件类型由 m_LockID |
| kbq-0016 | yes | section 明确 m_LockID 配置于 LDATA_TRIGGER.cs:17，并说明学技能旁路直接判 m_LockID != (int)eTT_LearnSkill（:1718），与结论一致。 |
| kbq-0016 | yes | section 明确指出 m_TriggerJudge 是 int[] 判定参数数组而非事件类型字段，事件类型在 m_LockID（字段名误导），与结论一致。 |
| kbq-0019 | yes | section 明确 Trigger 对应 LDATA_TRIGGER 配置表，并与 Skill、Effect 并列三套配置表；也说明 TriggerEvent 是触发器运行时对象且持有 TriggerRef 配置。 |
| kbq-0019 | no | KB仅支持四个字段构成判定链及m_TriggerCastList施放，未提及TriggerCast_N、MakeSonSpell、MakeNormalSpell回技能组件，结论后半超出section。 |
| kbq-0019 | yes | KB 首条明确 TriggerMakeEvent 按 GetTriggerMakeType 的 Skill/Attack/Target/GetOwner 位掩码四路广播到技能 m_TriggerComp、攻击者/受击者 m_FTrigger |
| kbq-0019 | no | section只说明黑板写入与事件触发是并行通道，并按类型分发组件；未提“没有独立Trigger配置概念”，也未提驱动界面/特效/音效/相机，结论超出section。 |
| kbq-0020 | yes | section 明确写出 m_OperParams[0..10] ← m_Para0..10 且大量 m_OperParams[N] 属 m_Para 而非 FPara，并说明 FPara 逻辑消费走 m_DPara（拷贝自 m_FPara |
| kbq-0020 | yes | section 明确说明镜像的 _OperParams[0..10] 装的是 m_FPara0..10，且与逻辑侧同名数组内容不同。 |
| kbq-0020 | yes | 该 section 明确说明 _ConfigEffData 是 EffectRef 值拷贝、m_LogicParam 直读配置，且公开访问器 m_OperParamsReadOnly 被注释掉、_OperParams 只写不读，与结论一致。 |
| kbq-0020 | yes | section 明确说明 LogicParam 守卫不对称：镜像判负下标加越界，逻辑侧只判上界，负下标直接进数组索引。 |
| kbq-0021 | yes | KB 明确列出新建路径 ctor→Init() 且步骤与结论逐项一致。 |
| kbq-0021 | no | section 明确指出召唤物池复用走“释放-重建”而非 ReInit，结论却笼统称池复用路径为 ReInit()，未排除该例外。 |
| kbq-0021 | yes | KB 明确说明召唤物构造跳过 AttrComp、由 OnAttrCompInit 懒创建，且 LogicSummons 先 Release(m_AttrComp) 再 base 重建，OnAttrCompReInit 整段注释，池复用走释放 |
| kbq-0021 | yes | KB 明确写明 LogicMonster.ReInit 额外包两次 OnReuseConstructor 再 Init，与结论一致。 |
| kbq-0021 | yes | section 明确写到池复位 Reset 增 DomainCastClearPending/LiveCleanup，与结论一致。 |
| kbq-0022 | yes | KB section 首条明确说明逻辑时钟为累加器而非实时钟，逐帧 m_uiFrameTime += 66ms（带跳变检测），m_uiFrame=m_uiFrameTime/66，每次 LogicUpdate 传固定 66，与结论一致。 |
| kbq-0022 | no | section 仅说明 EnterBattle 中 ResetUIFrameTime 清零 m_uiFrameTime 且 GetElapsedTimeSinceBattleStart 返回它；未提清场时调用，也未说全局 Timer 由其驱 |
| kbq-0022 | no | section 只说实时钟用于节流/追帧/统计及预测链用实时钟，未明确支持“技能预测 seq 时间戳和判定”及“逻辑分支只能用战斗计时、不能用实时钟”的强约束。 |
| kbq-0022 | yes | section 明确写了高帧率下 m_iMultiNetFramePerLogic=66/netFrameMS，凑满一个逻辑帧才 LogicUpdate。 |
