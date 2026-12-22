export const COLLABORATION_TIERS = ['off', 'lite', 'full', 'deep'];

/**
 * 统一的四档多智能体协作策略（无历史双轨分支）：
 * - off : 单智能体，仅启用标准工作流门禁；
 * - lite: 轻量增量审阅（仅 reviewer）；
 * - full: 标准协作（局部修改直改后审阅，多文件/大改先分析，支持审阅/编译核验与并行编辑）；
 * - deep: 深度协作（所有修改前置独立分析 + 来源查证 + 审阅/编译核验 + 并行编辑）。
 */
export function collaborationPolicy(config = {}) {
  const tier = config.collaborationTier ?? (config.graphOrchestration === true ? 'full' : 'off');
  if (!COLLABORATION_TIERS.includes(tier)) throw new Error('collaborationTier 需为 off、lite、full 或 deep');
  if (config.maxModelConcurrency !== undefined && (!Number.isInteger(config.maxModelConcurrency) || config.maxModelConcurrency < 1 || config.maxModelConcurrency > 8)) {
    throw new Error('maxModelConcurrency 需为 1–8 的整数');
  }
  if (config.orchestrationBudgetUsd != null && (!Number.isFinite(config.orchestrationBudgetUsd) || config.orchestrationBudgetUsd <= 0)) {
    throw new Error('orchestrationBudgetUsd 需为正数或 null');
  }
  return Object.freeze({
    tier,
    enabled: tier !== 'off',
    analysis: tier === 'full' || tier === 'deep',
    selectiveAnalysis: tier === 'full',
    parallelEdits: tier === 'full' || tier === 'deep',
    maxConcurrency: config.maxModelConcurrency ?? 2,
    budgetUsd: config.orchestrationBudgetUsd ?? null,
  });
}
