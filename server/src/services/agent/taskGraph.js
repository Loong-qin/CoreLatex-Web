import { fingerprint } from './collaborationContext.js';
import { nonBlockingReview } from './reviewerPolicy.js';
import { COLLABORATION_WRITE_TOOLS } from './editTools.js';

const roles = ['analyst', 'researcher', 'reviewer', 'verifier'];
const pathValid = value => typeof value === 'string' && value.trim() && !/^(?:\/|[A-Za-z]:)/.test(value) &&
  !value.includes('\\') && !value.split('/').some(part => part === '..' || part === '.');
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
// Retain old resource codes for persisted reports; new workers use time_limit.
const RESOURCE_CODES = new Set(['time_limit', 'token_budget', 'turn_limit', 'tool_limit']);
const clean = (value, limit = 1200) => String(value ?? '').trim().slice(0, limit);

export function validateTaskPlan(tasks, { allowUnscoped = false } = {}) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 6) return 'tasks 需为 1 至 6 个有边界的任务';
  const ids = new Set(tasks.map(t => t?.taskId));
  if (ids.size !== tasks.length) return '任务 ID 不能重复';
  for (const task of tasks) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(task?.taskId || '') || task.taskId === 'coordinator' || !roles.includes(task.archetype) ||
      typeof task.objective !== 'string' || !task.objective.trim() || task.objective.length > 6000)
      return '任务需要合法 taskId、只读能力模板与明确 objective；编辑必须使用服务器授权的 run_parallel_edits';
    const unscopedAllowed = allowUnscoped && task.readScope === null;
    if (!unscopedAllowed && (!Array.isArray(task.readScope) || !task.readScope.length || task.readScope.length > 40 || task.readScope.some(p => !pathValid(p))))
      return 'readScope 需为 1 至 40 个有效项目相对路径';
    if (task.writeScope?.length) return '只读任务不能声明写权限';
    if (task.required === false) return '已选择的独立任务需完成；可选调查请不要加入必要执行计划';
    if (!Array.isArray(task.dependsOn || []) || (task.dependsOn || []).some(dep => !ids.has(dep?.taskId) || dep.taskId === task.taskId || !['usable_report', 'pass'].includes(dep.requires)))
      return '依赖必须引用本计划其他任务，并声明 usable_report 或 pass';
  }
  const visited = new Set(), visiting = new Set(), map = new Map(tasks.map(t => [t.taskId, t]));
  function visit(id) {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const dep of map.get(id).dependsOn || []) if (!visit(dep.taskId)) return false;
    visiting.delete(id); visited.add(id); return true;
  }
  return tasks.every(t => visit(t.taskId)) ? null : '任务依赖不能成环';
}

/** Instance scheduler. Retains immutable attempts and releases ready dependants
 * immediately, instead of waiting for every task in a phase. */
export function createTaskGraph({ executeTask, getRevision = () => 0, onChange = () => {}, signal, maxConcurrency = 2, isReportCurrent, getChangedPaths = () => [] }) {
  if (typeof executeTask !== 'function' || !Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new TypeError('Invalid task executor or concurrency');
  const tasks = new Map(); let status = 'running', active = null, activePhase = '', planVersion = 0, executions = 0, validationExecutions = 0, scenario = 'answer', summary = '', corrections = 0;
  // Attempt IDs are also used for usage accounting and the execution timeline.
  // Retiring a plan must never let a later task reuse an earlier attempt ID.
  const histories = new Map();
  const requiredReviews = new Set();
  const retainDraftChecks = (automatic = false) => {
    if (!getChangedPaths().length) {
      requiredReviews.clear();
      return;
    }
    if (automatic) requiredReviews.add('reviewer');
    for (const task of tasks.values()) if (task.phase === 'review') requiredReviews.add(task.role);
  };
  const missingReviews = (specs = tasks.values()) => {
    if (!requiredReviews.size || !getChangedPaths().length) return [];
    const roles = new Set([...specs].map(spec => spec.archetype));
    return [...requiredReviews].filter(role => !roles.has(role));
  };
  let activeEditors = [];
  const controller = new AbortController();
  const abort = () => { status = 'cancelled'; controller.abort(signal?.reason); publish(); };
  signal?.addEventListener('abort', abort, { once: true });
  const phaseOf = role => ['analyst', 'researcher'].includes(role) ? 'analysis' : 'review';
  const dependencyKey = task => fingerprint(task.dependsOn.map(dep => [dep.taskId, tasks.get(dep.taskId)?.report]));
  const current = task => task.report && task.executionScope === task.scopeHash && task.executionDependencies === dependencyKey(task) &&
    task.dependsOn.every(dep => current(tasks.get(dep.taskId))) && (task.phase === 'analysis' ||
      (isReportCurrent ? isReportCurrent(task, getRevision()) : Object.is(task.revision, getRevision())));
  // A coordinator takeover is a separate evidence path: it satisfies coverage for the
  // current scope without rewriting the worker's blocked verdict into an independent pass.
  const takenOver = task => Boolean(task.takeover) && task.report?.verdict === 'blocked';
  const usable = task => current(task) && (['pass', 'needs_changes'].includes(task.report.verdict) || takenOver(task));
  const passed = task => current(task) && (task.phase === 'analysis' ? usable(task) : task.report.verdict === 'pass' || takenOver(task));
  const uncoveredChanges = () => {
    const reviews = [...tasks.values()].filter(t => t.role === 'reviewer');
    if (!reviews.length) return [];
    const covered = new Set();
    for (const review of reviews) {
      if (!current(review)) continue;
      if (!review.readScope) return [];
      for (const path of review.readScope) covered.add(path);
    }
    return getChangedPaths().filter(path => !covered.has(path));
  };
  const currentAttempt = task => task.history.find(entry => entry.executionId === task.executionId);
  // usable_report may consume a takeover as reference material; pass still requires a real
  // independent pass, so a takeover never substitutes for required independent verification.
  const depSatisfied = dep => {
    const up = tasks.get(dep.taskId);
    if (!up || !current(up)) return false;
    if (dep.requires === 'pass') return up.report.verdict === 'pass';
    if (dep.requires === 'merged_draft') return up.merged === true && up.report.verdict === 'pass';
    return usable(up);
  };
  const snapshot = () => ({ version: 4, kind: 'orchestration', scenario, summary, status, planRevision: planVersion,
    revision: getRevision(), executions, validationExecutions, maxConcurrency,
    agents: [...tasks.values()].map(t => t.role),
    currentNode: [...tasks.values(), ...activeEditors].find(t => t.status === 'running')?.id || 'coordinator',
    activeCount: [...tasks.values(), ...activeEditors].filter(t => t.status === 'running').length,
    nodes: structuredClone([{ id: 'coordinator', role: 'coordinator', label: '主智能体', phase: 'coordination', status: terminal.has(status) ? status : 'running' },
      ...[...tasks.values()].map(t => ({ ...t, status: t.report && !current(t) ? 'pending' : t.status })),
      ...activeEditors]),
    edges: [...tasks.values()].flatMap(t => t.dependsOn.map(d => ({ from: d.taskId, to: t.id, label: d.requires }))) });
  const publish = () => onChange(snapshot());
  const result = (phase = 'all') => {
    const selected = [...tasks.values()].filter(t => phase === 'all' || t.phase === phase);
    const covered = phase === 'analysis' || (!missingReviews().length && !uncoveredChanges().length);
    return { phase, ready: !terminal.has(status) && covered && selected.every(passed), failed: terminal.has(status) && status !== 'completed',
      reports: selected.filter(t => t.report).map(t => ({ id: t.id, role: t.role, revision: t.revision, current: !!current(t),
        ...(t.takeover && current(t) ? { takeover: structuredClone(t.takeover) } : {}), report: structuredClone(t.report) })) };
  };
  const api = {
    snapshot,
    // Only the host calls this after accepting new author input. A file
    // invalidation or a model replan must keep the existing obligations.
    updateGoal({ reason, automatic }) {
      if (terminal.has(status)) return;
      retainDraftChecks(automatic);
      planVersion++;
      tasks.clear();
      activeEditors = [];
      scenario = 'answer';
      summary = reason;
      corrections = 0;
      publish();
    },
    requiresReview(role) { return requiredReviews.has(role) && getChangedPaths().length > 0; },
    plan(input, { allowUnscoped = false, direct = false, automatic = false } = {}) {
      if (terminal.has(status) || active) return { error: '当前执行状态不允许重新规划' };
      if (input.agents !== undefined) return { error: 'tasks 与 agents 不能同时提供' };
      if (!direct || input.tasks?.length !== 0) {
        const error = validateTaskPlan(input.tasks, { allowUnscoped }); if (error) return { error };
      }
      retainDraftChecks();
      const missing = automatic ? [] : missingReviews(input.tasks);
      if (missing.length) return { error: '已有改稿仍需核验，请在新计划中保留 ' + missing.join('、') };
      const ids = new Set(input.tasks.map(t => t.taskId));
      // The scheduler infers a starting point for automatic investigations.
      // A manual plan with the same paths supplies an explicit read boundary.
      const hashSpec = spec => fingerprint([spec, automatic]);
      // Removing or rewriting a requirement is not a repair of its findings.
      // Expanding readScope on the same un-passed task (e.g., repair touched a
      // new file) keeps all existing obligations and dependencies intact.
      for (const old of tasks.values()) {
        const nextSpec = input.tasks.find(t => t.taskId === old.id);
        const scopeSuperset = nextSpec && (nextSpec.readScope === null || (old.readScope !== null && (old.readScope || []).every(p => (nextSpec.readScope || []).includes(p))));
        const canExpand = nextSpec && nextSpec.archetype === old.role && scopeSuperset &&
          (automatic || nextSpec.objective === old.task) &&
          (old.dependsOn || []).every(dep => (nextSpec.dependsOn || []).some(d => d.taskId === dep.taskId && d.requires === dep.requires));
        if ((!nextSpec || (hashSpec(nextSpec) !== old.specHash && !canExpand)) &&
          (!passed(old) || (old.report?.verdict !== 'pass' && !takenOver(old)))) {
          return { error: `任务 ${old.id} 尚未完成，不能通过重新规划删除或替换必要核验` };
        }
      }
      scenario = input.scenario || scenario; summary = input.summary || summary; planVersion++;
      for (const spec of input.tasks) {
        const specHash = hashSpec(spec), old = tasks.get(spec.taskId);
        const scopeHash = fingerprint([specHash, scenario]);
        if (old?.specHash === specHash) {
          if (old.scopeHash !== scopeHash) { old.scopeHash = scopeHash; delete old.lastInput; old.status = 'pending'; }
          continue;
        }
        const history = histories.get(spec.taskId) || [];
        histories.set(spec.taskId, history);
        tasks.set(spec.taskId, { ...structuredClone(spec), automatic, specHash, scopeHash,
          id: spec.taskId, role: spec.archetype, label: spec.taskId, task: spec.objective,
          phase: phaseOf(spec.archetype), dependsOn: structuredClone(spec.dependsOn || []), status: 'pending',
          attempts: history.length, history, toolCount: old?.toolCount || 0, usage: {} });
      }
      for (const id of tasks.keys()) if (!ids.has(id)) tasks.delete(id);
      publish(); return { planned: true, next: tasks.size ? 'all' : 'direct', taskIds: [...tasks.keys()] };
    },
    execute({ phase = 'all' } = {}) {
      if (!['analysis', 'review', 'all'].includes(phase)) return Promise.resolve({ error: 'phase 需为 analysis、review 或 all' });
      if (active) return activePhase === phase ? active : active.then(() => api.execute({ phase }));
      if (signal?.aborted || controller.signal.aborted || terminal.has(status) || status === 'waiting') return Promise.resolve(result(phase));
      const startedPlan = planVersion;
      const wanted = new Set([...tasks.values()].filter(t => phase === 'all' || t.phase === phase).map(t => t.id));
      const includeDeps = id => { for (const dep of tasks.get(id).dependsOn) if (!wanted.has(dep.taskId)) { wanted.add(dep.taskId); includeDeps(dep.taskId); } };
      [...wanted].forEach(includeDeps);
      const attempted = new Set(), running = new Map();
      const run = async task => {
        const revision = getRevision(), scope = task.scopeHash, plannedAt = planVersion, dependenciesAt = dependencyKey(task);
        const attempt = { id: task.id, executionId: `${task.id}-${++task.attempts}`, role: task.role, label: task.label, task: task.task,
          phase: task.phase, readScope: task.readScope, automatic: task.automatic, scenario, startedAt: Date.now(), status: 'running', revision };
        task.history.push(attempt); task.status = 'running'; task.executionId = attempt.executionId; task.startedAt = attempt.startedAt;
        task.lastInput = fingerprint([scope, revision]); executions++; validationExecutions++; publish();
        let abortRequest;
        try {
          const cancelled = new Promise((_resolve, reject) => {
            abortRequest = () => reject(controller.signal.reason || Error('任务已取消'));
            controller.signal.addEventListener('abort', abortRequest, { once: true });
            if (controller.signal.aborted) abortRequest();
          });
          const outcome = await Promise.race([Promise.resolve().then(() => plannedAt === planVersion && executeTask(structuredClone(attempt), { revision, signal: controller.signal,
            dependencies: task.dependsOn.map(dep => ({ id: dep.taskId, role: tasks.get(dep.taskId).role, report: structuredClone(tasks.get(dep.taskId).report) })) })), cancelled]);
          if (controller.signal.aborted || terminal.has(status)) { attempt.status = 'cancelled'; return; }
          if (plannedAt !== planVersion) { attempt.status = 'superseded'; task.status = 'pending'; return; }
          const report = task.role === 'reviewer' ? nonBlockingReview(outcome.report) : outcome.report;
          if (!report?.summary || !['pass', 'needs_changes', 'blocked'].includes(report.verdict) || !Array.isArray(report.findings)) throw Error('无有效结构化报告');
          const resourceFailed = Boolean(report.verdict === 'blocked' && outcome.resourceFailure);
          const terminalAttemptStatus = resourceFailed ? 'failed' : 'completed';
          attempt.report = structuredClone(report); attempt.status = terminalAttemptStatus; attempt.usage = outcome.usage; attempt.toolCount = outcome.toolCount;
          if (outcome.resourceFailure) attempt.resourceFailure = structuredClone(outcome.resourceFailure);
          if (scope !== task.scopeHash || task.phase === 'review' && !Object.is(revision, getRevision())) {
            attempt.status = 'superseded'; task.status = 'pending'; return;
          }
          if (task.report) task.lastReport = structuredClone(task.report);
          task.report = structuredClone(report); task.revision = revision; task.executionScope = scope; task.executionDependencies = dependenciesAt; task.status = terminalAttemptStatus;
          if (outcome.resourceFailure) task.resourceFailure = structuredClone(outcome.resourceFailure);
          else delete task.resourceFailure;
          task.toolCount += outcome.toolCount || 0; task.usage = outcome.usage || {};
        } catch (error) {
          if (plannedAt !== planVersion) { attempt.status = 'superseded'; task.status = 'pending'; return; }
          attempt.status = controller.signal.aborted ? 'cancelled' : 'failed';
          attempt.report = { verdict: 'blocked', summary: String(error.message || error), findings: [] };
          if (!controller.signal.aborted) { task.report = structuredClone(attempt.report); task.revision = revision; task.executionScope = scope; task.executionDependencies = dependenciesAt; task.status = 'failed'; }
        } finally {
          controller.signal.removeEventListener('abort', abortRequest);
          if (controller.signal.aborted) task.status = 'cancelled';
          attempt.finishedAt = Date.now(); attempt.durationMs = attempt.finishedAt - attempt.startedAt;
          task.finishedAt = attempt.finishedAt; task.durationMs = attempt.durationMs; publish();
        }
      };
      activePhase = phase;
      active = (async () => {
        while (startedPlan === planVersion && !controller.signal.aborted && !terminal.has(status)) {
          for (const id of wanted) {
            if (startedPlan !== planVersion || running.size >= maxConcurrency) break;
            const task = tasks.get(id);
            if (attempted.has(id) || current(task) && (usable(task) || task.lastInput === fingerprint([task.scopeHash, getRevision()]))) continue;
            if (!task.dependsOn.every(depSatisfied)) continue;
            attempted.add(id); const promise = run(task).finally(() => running.delete(id)); running.set(id, promise);
          }
          if (!running.size) break;
          await Promise.race(running.values());
        }
        await Promise.allSettled(running.values());
        return startedPlan === planVersion ? result(phase) : { phase, ready: false, superseded: true, reports: [] };
      })().finally(() => { active = null; activePhase = ''; publish(); });
      return active;
    },
    autoExecute: async () => ({ automatic: false, executed: false }),
    executeEditors({ tasks: editorSpecs = [] } = {}) {
      if (terminal.has(status) || active || status === 'waiting') {
        return Promise.resolve({ error: '当前执行状态不允许并行编辑' });
      }
      if (!Array.isArray(editorSpecs) || editorSpecs.length < 2 || editorSpecs.length > 4) {
        return Promise.resolve({ error: '并行编辑需要 2 至 4 个有明确边界的任务' });
      }
      const revision = getRevision(), startedPlan = planVersion;
      const batchNodes = editorSpecs.map((spec, index) => ({
        id: `editor:${spec.id}`,
        editorTaskId: spec.id,
        executionId: `editor-${spec.id}-${++executions}`,
        role: 'editor',
        label: spec.label || `并行编辑 ${index + 1}（${spec.id}）`,
        task: spec.task,
        scope: structuredClone(spec.scope || []),
        readScope: [...new Set((spec.scope || []).map((item) => item.path).filter(Boolean))],
        phase: 'editing',
        scenario,
        status: 'pending',
        revision,
        startedAt: null,
        finishedAt: null,
        toolCount: 0,
        usage: {},
      }));
      activeEditors = batchNodes;
      publish();

      const results = new Array(batchNodes.length);
      const running = new Map();
      let nextIndex = 0;

      const runEditor = async (node, index) => {
        node.startedAt = Date.now();
        node.status = 'running';
        publish();
        let abortRequest;
        try {
          const cancelled = new Promise((_resolve, reject) => {
            abortRequest = () => reject(controller.signal.reason || Error('并行编辑已取消'));
            controller.signal.addEventListener('abort', abortRequest, { once: true });
            if (controller.signal.aborted) abortRequest();
          });
          const outcome = await Promise.race([
            Promise.resolve().then(() => startedPlan === planVersion && executeTask(structuredClone(node), { revision, signal: controller.signal, dependencies: [] })),
            cancelled,
          ]);
          const rep = outcome?.report || { verdict: 'blocked', summary: '编辑子智能体未返回有效报告', findings: [] };
          node.report = structuredClone(rep);
          node.toolCount = outcome?.toolCount || 0;
          node.usage = outcome?.usage || {};
          node.status = controller.signal.aborted ? 'cancelled' : rep.verdict === 'pass' ? 'completed' : 'failed';
          results[index] = {
            id: node.editorTaskId,
            report: structuredClone(rep),
            proposedChanges: structuredClone(outcome?.proposedChanges || []),
            toolCount: node.toolCount,
            usage: node.usage,
          };
        } catch (error) {
          node.status = controller.signal.aborted ? 'cancelled' : 'failed';
          node.report = { verdict: 'blocked', summary: String(error?.message || error), findings: [] };
          results[index] = { id: node.editorTaskId, report: structuredClone(node.report), proposedChanges: [], toolCount: 0, usage: {} };
        } finally {
          controller.signal.removeEventListener('abort', abortRequest);
          node.finishedAt = Date.now();
          node.durationMs = node.finishedAt - node.startedAt;
          publish();
        }
      };

      activePhase = 'editing';
      active = (async () => {
        while (startedPlan === planVersion && !controller.signal.aborted && !terminal.has(status) && nextIndex < batchNodes.length) {
          while (startedPlan === planVersion && running.size < maxConcurrency && nextIndex < batchNodes.length) {
            const idx = nextIndex++;
            const node = batchNodes[idx];
            const p = runEditor(node, idx).finally(() => running.delete(node.id));
            running.set(node.id, p);
          }
          if (!running.size) break;
          await Promise.race(running.values());
        }
        await Promise.allSettled(running.values());
        if (startedPlan !== planVersion) return { ready: false, superseded: true, results: [] };
        const settled = results.filter(Boolean);
        return {
          ready: !controller.signal.aborted && settled.length === batchNodes.length && settled.every((r) => r.report?.verdict === 'pass'),
          cancelled: controller.signal.aborted,
          results: settled,
        };
      })().finally(() => {
        active = null;
        activePhase = '';
        publish();
      });
      return active;
    },
    beforeTool(name) {
      if (!COLLABORATION_WRITE_TOOLS.has(name)) return null;
      if (terminal.has(status) || active) return '独立任务尚在执行或本轮已结束，不能修改当前草稿';
      if ([...tasks.values()].some(t => t.phase === 'analysis' && !usable(t))) return '先完成计划中的分析或查证任务，再执行修改';
      return null;
    },
    prepareCompletion({ consumeCorrection = true } = {}) {
      const missing = missingReviews();
      const pending = [...tasks.values()].filter(t => !passed(t));
      const uncovered = uncoveredChanges();
      if (!missing.length && !pending.length && !uncovered.length && !active && !terminal.has(status)) return { ready: true };
      const reason = missing.length ? '已有改稿仍需核验，请在新计划中保留 ' + missing.join('、') :
        uncovered.length ? `本轮变更尚未纳入审阅范围：${uncovered.join('、')}。请补充审阅任务。` :
        pending.map(t => `${t.id}：${current(t) ? t.report.summary : '尚未完成当前版本核验'}`).join('；') || '等待当前任务结束';
      if (consumeCorrection && ++corrections > 2) status = 'failed';
      return { ready: false, failed: terminal.has(status), reason, message: `【任务编排】${reason}` };
    },
    invalidate({ includeAnalysis = false, reason = '' } = {}) {
      planVersion++;
      for (const task of tasks.values()) if (includeAnalysis || task.phase === 'review') { delete task.executionScope; delete task.lastInput; delete task.takeover; task.status = 'pending'; task.detail = reason; }
      publish(); return { invalidated: [...tasks.keys()] };
    },
    // Host-only recovery: a coordinator with real evidence may take over a resource-limited
    // task. The original blocked verdict and attempt history are preserved; takeover is recorded
    // as a separate coverage path, never rewritten into an independent pass (INV-08).
    takeOverResourceFailures({ phase, readPaths = [], sourceRead = false, workflowReady = false,
      compileSucceeded = false, revision = getRevision(), reason = '' } = {}) {
      if (!['analysis', 'review'].includes(phase) || terminal.has(status) || active || status === 'waiting')
        return { takenOver: false, ready: false, reason: '当前阶段不允许接管子任务' };
      const paths = [...(readPaths instanceof Set || Array.isArray(readPaths) ? readPaths : [])].filter(pathValid);
      if (!paths.length || !Object.is(revision, getRevision()) || phase === 'review' && workflowReady !== true)
        return { ...result(phase), takenOver: false, reason: '主智能体的真实读取或当前版本工作流验证证据尚不完整' };
      const takenOverAgents = [];
      for (const task of [...tasks.values()].filter(t => t.phase === phase)) {
        const resourceFailure = currentAttempt(task)?.resourceFailure;
        if (task.takeover || task.report?.verdict !== 'blocked' || !RESOURCE_CODES.has(resourceFailure?.code) ||
          task.report.findings.some(finding => finding.severity === 'error') ||
          task.executionScope !== task.scopeHash ||
          task.role === 'researcher' && sourceRead !== true ||
          phase === 'review' && (!Object.is(task.revision, revision) || task.executionScope !== task.scopeHash) ||
          task.role === 'verifier' && compileSucceeded !== true) continue;
        const takeover = { by: 'coordinator', phase, revision, at: Date.now(),
          reason: clean(reason || '子智能体达到资源边界；主智能体已取得真实证据并接管剩余职责，原报告仍为未完成'),
          evidence: { readPaths: paths.slice(0, 40), sourceRead: sourceRead === true, workflowReady: workflowReady === true, compileSucceeded: compileSucceeded === true },
          originalFailure: structuredClone(resourceFailure) };
        task.takeover = takeover;
        const execution = currentAttempt(task);
        if (execution) execution.takeover = structuredClone(takeover);
        task.detail = takeover.reason;
        takenOverAgents.push({ id: task.id, role: task.role, report: structuredClone(task.report), takeover: structuredClone(takeover) });
      }
      if (takenOverAgents.length) publish();
      return { ...result(phase), takenOver: takenOverAgents.length > 0, takenOverAgents,
        reason: takenOverAgents.length ? '主智能体已接管资源受限专项，须如实说明原专项未独立完成' : '' };
    },
    coordinatorToolStart() {}, coordinatorToolEnd() {},
    wait() { status = 'waiting'; publish(); }, resume() { if (status === 'waiting') { status = 'running'; publish(); } },
    finish(next, detail = '') {
      if (next === 'completed' && status !== 'completed' && !api.prepareCompletion({ consumeCorrection: false }).ready) next = 'failed';
      status = next; summary = detail || summary; controller.abort(); signal?.removeEventListener('abort', abort); publish();
    },
  };
  if (signal?.aborted) abort();
  return api;
}
