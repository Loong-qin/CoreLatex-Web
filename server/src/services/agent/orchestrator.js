import { createWorkflowGraph, validateWorkflowPlan } from './workflowGraph.js';
import { createExecutionGraph } from './executionGraph.js';
import { createTaskGraph, validateTaskPlan } from './taskGraph.js';
import { createStageEngine } from './stageEngine.js';

const MAX_FOLLOWUPS = 3;

const DEFAULT_ROLE_OBJECTIVES = {
  analyst: '分析本次任务的目标、修改范围、关键约束与风险，给出可执行建议。引用已读原文，复用已有证据。',
  researcher: '核对本次任务所需来源原文，区分事实、推断与未知，报告可核查的路径或来源链接。',
  reviewer: '仅核对本轮变更引入的确证事实错误与冲突，每项附变更定位与证据；无确证问题即 pass，不润色返工。',
  verifier: '独立核验当前版本的编译结果，区分失败、受阻与通过。改稿后除核对局部外，必须看完整份最终稿的布局拼图，检查其他页是否受影响。',
};

/**
 * 统一编排控制器（单一任务调度核心，无历史双图或兼容垫片）：
 * - createStageEngine  : 清晰的运行阶段机（preparing → planning → executing → verifying → finalizing）；
 * - createTaskGraph    : 统一调度分析、查证、审阅、编译验证与并行编辑；
 * - createWorkflowGraph: 统一只读/编辑/来源/编译安全门禁；
 * - createExecutionGraph: 观测态实际执行投影。
 */
export function createOrchestrator({ policy, requestRuntime, signal, onChange = () => {}, onStage = () => {}, task = '', redact = (value) => value }) {
  let depth = 0;
  let dirty = false;
  let validation = null;
  let projection = null;
  let workers = null;
  let sequence = 0;
  let followups = 0;
  let manual = false;
  let taskGraph = null;
  let collaboration = null;
  let reusableRoles = null;
  const automaticTasks = new Map();

  const stage = createStageEngine({
    onStage: (payload) => {
      onStage(payload);
      publish();
    },
  });

  const snapshot = () => {
    const base = workers || validation || { nodes: [], edges: [] };
    const nodes = structuredClone(base.nodes || []);
    const activeNode = nodes.find((node) => node.status === 'running') || nodes.find((node) => node.id === base.currentNode);
    return {
      activeCount: 0,
      revision: 0,
      ...base,
      nodes,
      currentNode: activeNode?.id || base.currentNode || validation?.currentNode || 'coordinator',
      ...(workers ? { agents: Array.isArray(workers.agents) ? [...workers.agents] : [] } : {}),
      version: 4,
      kind: 'orchestration',
      schemaVersion: 4,
      sequence,
      tier: policy.tier,
      stage: stage.snapshot(),
      validation,
      execution: projection,
      instances: (workers?.nodes || []).filter((node) => node.role !== 'coordinator'),
      gates: { status: validation?.status, current: validation?.currentNode },
      budget: requestRuntime.snapshot().repair,
      accounting: requestRuntime.snapshot(),
    };
  };

  const publish = () => {
    dirty = true;
    if (!depth) {
      dirty = false;
      sequence++;
      onChange(structuredClone(snapshot()));
    }
  };

  const batch = (fn) => {
    depth++;
    try {
      return fn();
    } finally {
      depth--;
      if (!depth && dirty) publish();
    }
  };

  const workflow = createWorkflowGraph({
    layoutCoverage: requestRuntime.layoutCoverage, task,
    allowWebAccess: policy.allowWebAccess !== false,
    onChange: (graph) => {
      validation = graph;
      publish();
    },
  });

  const execution = createExecutionGraph({
    task,
    redact,
    maxConcurrency: policy.maxConcurrency,
    onChange: (graph) => {
      projection = graph;
      publish();
    },
  });

  const consumeFollowup = (gate) => {
    if (gate.ready || gate.failed || gate.layoutAdvanced) return gate;
    if (followups >= MAX_FOLLOWUPS) return { ...gate, failed: true, limitReached: true, code: 'FOLLOWUP_BUDGET_EXHAUSTED' };
    followups++;
    return gate;
  };

  /** 将简化 agents/assignments 语法归一为标准 taskGraph 任务列表。 */
  function compileAgentShorthand(input) {
    const roles = Array.isArray(input.agents) ? [...new Set(input.agents)] : [];
    if (!roles.length) return { tasks: [] };
    if (input.assignments !== undefined) {
      if (!input.assignments || typeof input.assignments !== 'object' || Array.isArray(input.assignments)) {
        return { error: 'assignments 必须是角色到任务简报的对象映射' };
      }
      for (const [role, brief] of Object.entries(input.assignments)) {
        if (!roles.includes(role)) return { error: `assignments 中的角色 ${role} 未在 agents 中选择` };
        if (typeof brief !== 'string' || !brief.trim() || brief.length > 6000) {
          return { error: `角色 ${role} 的任务简报需为非空字符串` };
        }
      }
    }
    const analysisRoles = roles.filter((r) => r === 'analyst' || r === 'researcher');
    const deps = analysisRoles.map((r) => ({ taskId: r === 'analyst' ? 'analysis' : 'researcher', requires: 'usable_report' }));
    return {
      tasks: roles.map((role) => ({
        taskId: role === 'analyst' ? 'analysis' : role,
        archetype: role,
        objective: String(input.assignments?.[role] || DEFAULT_ROLE_OBJECTIVES[role] || input.summary || '完成分配核验').slice(0, 6000),
        readScope: role === 'researcher' && input.sourcePaths?.length ? [...new Set(input.sourcePaths)] : null,
        dependsOn: role === 'reviewer' || role === 'verifier' ? deps : [],
      })),
    };
  }

  return {
    workflow,
    execution,
    stage,
    snapshot,

    // A goal change comes only from the run controller, never from plan_task_graph.
    // Keep the execution log, current draft checks and model accounting intact.
    updateGoal({ task, reason = '用户已更新要求，按最新范围继续', changedPaths }) {
      return batch(() => {
        followups = 0;
        taskGraph?.updateGoal({ reason, automatic: !manual });
        automaticTasks.clear();
        manual = false;
        workflow.updateGoal({ task, reason, changedPaths });
      });
    },

    plan(input) {
      const error = validateWorkflowPlan(input);
      if (error) return { error };
      return batch(() => {
        const agents = collaboration?.plan({ ...input, automatic: false });
        if (agents?.error) return agents;
        const val = workflow.plan({ ...input, automatic: false });
        return {
          ...val,
          collaboration: agents,
          nextAction: !agents || agents.next === 'direct' ? 'continue' : 'run_agent_graph',
          phase: agents?.next,
        };
      });
    },

    enableWorkers(options) {
      const update = (graph) => {
        workers = graph;
        publish();
      };
      taskGraph = createTaskGraph({ ...options, signal: options.signal ?? signal, onChange: update });
      workers = taskGraph.snapshot();

      collaboration = {
        snapshot: () => taskGraph.snapshot(),
        beforeTool: (name) => taskGraph.beforeTool(name),
        prepareCompletion: (opts) => taskGraph.prepareCompletion(opts),
        invalidate: (opts) => taskGraph.invalidate(opts),
        takeOverResourceFailures: (opts) => taskGraph.takeOverResourceFailures(opts),
        coordinatorToolStart: (name) => taskGraph.coordinatorToolStart(name),
        coordinatorToolEnd: (name, facts) => taskGraph.coordinatorToolEnd(name, facts),
        wait: () => taskGraph.wait(),
        resume: () => taskGraph.resume(),
        finish: (next, detail) => taskGraph.finish(next, detail),

        plan(input) {
          if (input.tasks !== undefined) {
            if (input.agents !== undefined || input.assignments !== undefined) {
              return { error: 'tasks 与 agents/assignments 不能同时提供' };
            }
            const err = validateTaskPlan(input.tasks);
            if (err) return { error: err };
            if (policy.tier === 'lite' && (input.tasks.length > 1 || input.tasks.some((t) => t.archetype !== 'reviewer'))) {
              return { error: '轻量协作只允许一个增量审阅任务；更大分工请在设置中选择 full 或 deep' };
            }
            const res = taskGraph.plan(input);
            if (!res.error) { manual = true; reusableRoles = null; }
            return res;
          }

          const roles = Array.isArray(input.agents) ? input.agents : [];
          if (policy.tier === 'lite' && roles.some((role) => role !== 'reviewer')) {
            return { error: '轻量协作仅允许增量审阅任务' };
          }
          if (!roles.length) {
            if (input.automatic) return { planned: true, next: 'direct', taskIds: [] };
            const res = taskGraph.plan({ scenario: input.scenario, summary: input.summary, tasks: [] }, { direct: true });
            if (!res.error) { manual = true; reusableRoles = null; }
            return res;
          }
          const compiled = compileAgentShorthand(input);
          if (compiled.error) return { error: compiled.error };
          const res = taskGraph.plan({ scenario: input.scenario, summary: input.summary, tasks: compiled.tasks }, { allowUnscoped: true });
          if (!res.error && !input.automatic) {
            manual = true;
            // After a question, an explicit request to run the same generic
            // roles is safe. Custom briefs and scopes need a fresh plan.
            reusableRoles = !input.assignments && !input.sourcePaths?.length ? [...roles] : null;
          }
          return res;
        },

        async execute(input = { phase: 'all' }) {
          if (!manual && reusableRoles) {
            const planned = collaboration.plan({ scenario: workflow.snapshot().scenario, agents: reusableRoles });
            if (planned.error) return planned;
          }
          return taskGraph.execute(input);
        },

        async autoExecute(input) {
          if (manual) return { automatic: false, executed: false };
          const verifyCompilation = input.requireCompile && input.compileSucceeded !== true;
          const { phase, scenario, summary, needsSources, sourcePaths = [], changedPaths = [], localEdit } = input;
          const scope = [...new Set([...(input.readScope || []), ...sourcePaths].filter(Boolean))];
          const next = new Map(automaticTasks);
          const add = (id, archetype, readScope, objective, dependsOn = []) => {
            if (readScope.length) next.set(id, { taskId: id, archetype, readScope, objective, dependsOn });
          };
          if (phase === 'analysis' && policy.analysis) {
            const sourceCheck = needsSources || scenario === 'research';
            if (policy.tier === 'deep' || (!localEdit && !sourceCheck)) {
              add('analysis', 'analyst', scope, DEFAULT_ROLE_OBJECTIVES.analyst);
            }
            if (sourceCheck) {
              const sourceHint = sourcePaths.length ? `（优先核对：${sourcePaths.join('、')}）` : '';
              add('researcher', 'researcher', sourcePaths.length ? sourcePaths : scope, DEFAULT_ROLE_OBJECTIVES.researcher + sourceHint);
            }
          }
          if (phase === 'review') {
            const deps = [...next.values()]
              .filter((t) => ['analyst', 'researcher'].includes(t.archetype))
              .map((t) => ({ taskId: t.taskId, requires: 'usable_report' }));
            if (changedPaths.length) {
              add('reviewer', 'reviewer', changedPaths, DEFAULT_ROLE_OBJECTIVES.reviewer, deps);
            }
            if ((verifyCompilation || taskGraph.requiresReview('verifier')) && policy.tier !== 'lite') {
              add('verifier', 'verifier', changedPaths.length ? changedPaths : scope, DEFAULT_ROLE_OBJECTIVES.verifier, deps);
            }
          }
          if (!next.size) return { automatic: true, executed: false, ready: true, reports: [] };
          const planned = taskGraph.plan({ scenario, summary, tasks: [...next.values()] }, { automatic: true });
          if (planned.error) return { ...planned, automatic: true, executed: false, ready: false };
          reusableRoles = null;
          automaticTasks.clear();
          for (const [id, item] of next) automaticTasks.set(id, item);
          const before = taskGraph.snapshot().executions;
          const result = await taskGraph.execute({ phase });
          return { ...result, automatic: true, executed: taskGraph.snapshot().executions > before };
        },

        async executeEditors(input) {
          if (!policy.parallelEdits) return { error: '当前协作档位不允许并行编辑' };
          const block = taskGraph.beforeTool('run_parallel_edits');
          if (block) return { error: block };
          return taskGraph.executeEditors(input);
        },
      };
      return collaboration;
    },

    toolStart(event, { trackValidation = true } = {}) {
      return batch(() => {
        if (event.name !== 'run_agent_graph') {
          if (trackValidation) workflow.toolStart(event.name);
          collaboration?.coordinatorToolStart(event.name);
        }
        execution.toolStart(event);
      });
    },

    toolEnd(event, facts) {
      return batch(() => {
        execution.toolEnd(event);
        if (event.name !== 'run_agent_graph') {
          workflow.toolEnd(event.name, facts);
          collaboration?.coordinatorToolEnd(event.name, facts);
        }
      });
    },

    checkWorkflow: (facts) => consumeFollowup(workflow.prepareCompletion(facts, { consumeCorrection: false })),
    checkCollaboration: () => (collaboration ? consumeFollowup(collaboration.prepareCompletion({ consumeCorrection: false })) : { ready: true }),
    finish(status, detail) {
      return batch(() => {
        workflow.finish(status, detail);
        taskGraph?.finish(status, detail);
        execution.finish(status, detail);
        stage.finish(status, detail);
      });
    },
  };
}
