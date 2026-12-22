/**
 * CoreAgent 运行阶段机：用清晰、单调推进的阶段语义取代多状态机隐式推断。
 *
 * 主流程：preparing → planning → executing → verifying → finalizing → completed|failed|cancelled
 * 可在任意活跃阶段进入 waiting（ask_user 等待用户回答），回答后恢复上一活跃阶段。
 */

export const STAGE_DEFS = Object.freeze({
  preparing: { id: 'preparing', label: '准备上下文', order: 1 },
  planning: { id: 'planning', label: '分析与规划', order: 2 },
  executing: { id: 'executing', label: '执行与修改', order: 3 },
  verifying: { id: 'verifying', label: '核验与审阅', order: 4 },
  finalizing: { id: 'finalizing', label: '整理交付', order: 5 },
  waiting: { id: 'waiting', label: '等待补充', order: 3 },
  completed: { id: 'completed', label: '已完成', order: 6 },
  failed: { id: 'failed', label: '执行受阻', order: 6 },
  cancelled: { id: 'cancelled', label: '已停止', order: 6 },
});

const TERMINAL_STAGES = new Set(['completed', 'failed', 'cancelled']);

export function createStageEngine({ onStage = () => {}, now = () => Date.now() } = {}) {
  let current = 'preparing';
  let beforeWait = 'executing';
  let currentDetail = '';
  const history = [];

  const record = (stage, detail = '') => {
    const def = STAGE_DEFS[stage] || STAGE_DEFS.executing;
    const ts = now();
    const prev = history.at(-1);
    if (prev && prev.stage === stage && prev.detail === detail) return null;
    if (prev && prev.endedAt == null) prev.endedAt = ts;
    const entry = {
      stage: def.id,
      label: def.label,
      order: def.order,
      detail: String(detail || '').slice(0, 300),
      startedAt: ts,
      endedAt: TERMINAL_STAGES.has(def.id) ? ts : null,
    };
    history.push(entry);
    current = def.id;
    currentDetail = entry.detail;
    const payload = {
      type: 'stage',
      stage: entry.stage,
      label: entry.label,
      detail: entry.detail,
      startedAt: entry.startedAt,
      stages: history.map((item) => ({
        stage: item.stage,
        label: item.label,
        detail: item.detail,
        startedAt: item.startedAt,
        endedAt: item.endedAt,
      })),
    };
    onStage(payload);
    return payload;
  };

  return {
    get current() {
      return current;
    },
    get detail() {
      return currentDetail;
    },
    enter(stage, detail = '') {
      if (TERMINAL_STAGES.has(current) && !TERMINAL_STAGES.has(stage)) return null;
      if (!STAGE_DEFS[stage]) return null;
      if (stage === 'waiting' && current !== 'waiting') {
        beforeWait = current;
      }
      return record(stage, detail);
    },
    resume(detail = '') {
      if (current !== 'waiting') return null;
      return record(beforeWait || 'executing', detail);
    },
    finish(status, detail = '') {
      const target = TERMINAL_STAGES.has(status) ? status : 'completed';
      return record(target, detail);
    },
    snapshot() {
      const def = STAGE_DEFS[current] || STAGE_DEFS.preparing;
      return {
        current: def.id,
        label: def.label,
        detail: currentDetail,
        history: history.map((item) => ({ ...item })),
      };
    },
  };
}
