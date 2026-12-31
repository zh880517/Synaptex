/**
 * 进程内缓存键的版本命名空间。
 *
 * 改变键的字段、规范化规则或值语义时必须递增对应版本，避免新旧
 * 服务实例在同一进程内意外复用不兼容的缓存项。
 */
export const retrievalCacheKeyVersion = 'retrieval-v1' as const;
export const answerCacheKeyVersion = 'answer-v1' as const;

/**
 * 答案内容、解析器或 citation 规则发生不兼容变化时手动递增。
 * 该值由装配层显式传入答案缓存键，不能用当前时间或随机值替代。
 */
export const answerCacheVersion = answerCacheKeyVersion;

/** 检索策略字段的版本。T03 接线时可在策略改变后显式覆盖。 */
export const retrievalPolicyVersion = 'retrieval-policy-v1' as const;

/** 供内部日志和测试读取的键版本集合。 */
export const cacheKeyVersions = Object.freeze({
  retrieval: retrievalCacheKeyVersion,
  answer: answerCacheKeyVersion,
});
