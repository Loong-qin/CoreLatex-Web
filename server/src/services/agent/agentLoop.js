import path from 'node:path';
import { createHash } from 'node:crypto';
import { getDb } from '../../db.js';
import { requireProjectAccess } from '../../access.js';
import { projectDir } from '../../config.js';
import { HttpError } from '../../util.js';
import { recordAiUsage } from '../../quotas.js';
import { runAgentLoopContinue } from '@mariozechner/pi-agent-core';
import { getPiTools, getToolDefinitions, makePiTool, createCompilationCache, projectEvidenceHash } from './tools.js';
import { filterMeaningfulChanges } from './changesets.js';
import { openAgentDraft } from './draftPersistence.js';
import { getMcpTools, callMcpTool } from './mcp.js';
import { contextCompactionBudget, prepareModelContext, summarizeRunContext, toPiModel } from './context.js';
import { createContextUsageTracker, estimateReplayContextTokens } from './contextUsage.js';
import { estimateRequestContext } from './tokenEstimation.js';
import { modelReasoningOptions } from './reasoning.js';
import { parseModelSettings } from './models.js';
import { pruneContextImages } from './contextImages.js';
export { pruneContextImages } from './contextImages.js';
import { createRetryingStream, describeRetryReason } from './requestRetry.js';
import { assessExecutionClaims } from './executionEvidence.js';
import { workspaceSourceMatches } from './workspaceCompile.js';
import { getActiveStylePresets } from '../stylePresets.js';
import { activeStylePrompt } from './manuscriptStyle.js';
import { skillPromptSection } from './skills.js';
import { toolInvalidatesCompilation } from './workflowGraph.js';
import { isManuscriptTask, manuscriptScopeError } from './manuscriptScope.js';
import { createOrchestrator } from './orchestrator.js';
import { collaborationPolicy } from './orchestrationPolicy.js';
import { createOrchestrationRuntime, repairInputKey } from './orchestrationRuntime.js';
import { renderWorkerReports } from './collaborationReports.js';
import { compactDuplicateReads, retainVisibleReadPermissions } from './readContext.js';
import { createRunContextCompactor, RUN_CONTEXT_ANCHOR, shortenOversizedToolResults } from './runCompaction.js';
import { buildProjectMemoryPrompt } from './projectMemory.js';
import { stripContextWrappers, touchChat } from './chatSessions.js';
import { createSystemPrompt, buildTurnMessages, extractTextContent } from './promptBuilder.js';
export { buildSystemPrompt } from './promptBuilder.js';
import {
  createProviderThinkingCollector,
  shrinkForContextRetry,
  buildResumeNote,
  finalizeRunDelivery,
  isReviewStatusQuestion,
  requestsReviewAction,
} from './deliveryPipeline.js';
export { createProviderThinkingCollector, shrinkForContextRetry, buildResumeNote } from './deliveryPipeline.js';
import { createRedactor, createRunState, freshnessNote, visibleModelError } from './runState.js';
import { createSpecialistRunner } from './specialistRunner.js';
import { canAnswerWith } from './readOnlyTools.js';
import { coordinatorToolAvailable, createTurnHandlers } from './turnGate.js';

/**
 * CoreAgent 主循环入口（清晰的 4 阶段模块化流水线）：
 * 1. preparing  — 鉴权、加载配置/记忆/草稿/历史压缩、构建提示词与初始消息；
 * 2. runtime    — 装配 RunState、Orchestrator、SpecialistRunner、ToolGate 与上下文压缩器；
 * 3. executing  — 运行 pi-agent-core 循环，按阶段推进工具调用、协作核验、受阻交接与超限重试；
 * 4. finalizing — 交付前复核、草稿落盘、状态收敛与最终答复发布（deliveryPipeline）。
 */

function estimateCoordinatorFixedTokens(systemPrompt, agentConfig, policy) {
  const tools = getToolDefinitions()
    .map((definition) => definition.function)
    .filter((tool) => coordinatorToolAvailable(tool.name, agentConfig, policy) && (!agentConfig.replyOnly || canAnswerWith(tool.name)));
  return estimateRequestContext({ systemPrompt, tools }).fixedTokens;
}

function buildCoordinatorTools({ ctx, state, orchestrator, collaboration, mcpTools, user, agentConfig, orchestrationPolicy, requestRuntime, redactor, runControl, signal, receiveAnswer }) {
  const workflow = orchestrator.workflow;
  const executionGraph = orchestrator.execution;
  const stage = orchestrator.stage;

  const piTools = [
    ...(collaboration ? [
      makePiTool({
        name: 'plan_task_graph',
        description: '定制自动协作分工。未调用时按实际工作自动分派；显式 agents=[] 表示直接处理。通过 assignments 或 tasks.objective 为各角色写清任务简报：目标、边界、要回答的问题与已知约束。',
        parameters: {
          type: 'object',
          properties: {
            scenario: { type: 'string', enum: ['answer', 'research', 'edit', 'compile', 'diagnose'] },
            summary: { type: 'string', minLength: 1, maxLength: 300 },
            agents: { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', enum: ['analyst', 'researcher', 'reviewer', 'verifier'] }, description: '按收益明确选择角色；省略或空数组表示主智能体直接完成，不自动派发' },
            assignments: { type: 'object', properties: Object.fromEntries(['analyst', 'researcher', 'reviewer', 'verifier'].map((role) => [role, { type: 'string', maxLength: 600 }])), additionalProperties: false, description: '各角色的任务简报：目标、检查范围、要回答的问题与已知约束' },
            tasks: {
              type: 'array', minItems: 1, maxItems: 6,
              description: '独立任务实例 DAG；允许多个同类任务。与 agents/assignments 互斥；所有任务均为必需，只读任务不能授予写权限。',
              items: {
                type: 'object', additionalProperties: false, required: ['taskId', 'archetype', 'objective', 'readScope'],
                properties: {
                  taskId: { type: 'string', maxLength: 80 },
                  archetype: { type: 'string', enum: ['analyst', 'researcher', 'reviewer', 'verifier'] },
                  objective: { type: 'string', minLength: 1, maxLength: 6000, description: '任务简报：目标、边界、要回答的具体问题与已知约束；越具体报告越可用' },
                  readScope: { type: 'array', minItems: 1, maxItems: 40, items: { type: 'string' } },
                  dependsOn: {
                    type: 'array',
                    items: {
                      type: 'object', additionalProperties: false, required: ['taskId', 'requires'],
                      properties: { taskId: { type: 'string' }, requires: { type: 'string', enum: ['usable_report', 'pass'] } },
                    },
                  },
                },
              },
            },
            needsSources: { type: 'boolean', description: '修改任务是否还需要核查引用/资料来源' },
            sourcePaths: { type: 'array', maxItems: 20, items: { type: 'string' }, description: '本地来源的项目相对路径，如 references/source.txt、_workspace/uploads/data.csv；声明后须实际读取非空正文，普通文稿上下文不自动算来源' },
          },
          required: ['scenario', 'summary'],
        },
        run: async (input) => {
          signal?.throwIfAborted();
          if (assessExecutionClaims(input.summary, state.evidence()).issues.length) {
            return { error: '请描述计划执行的动作，不得在规划摘要中声称尚未执行的工作已完成。' };
          }
          return orchestrator.plan({ ...input, summary: visibleModelError(input.summary, redactor.keys) });
        },
      }, ctx),
      makePiTool({
        name: 'run_agent_graph',
        description: '执行明确选中的独立任务；analysis 对应 analyst/researcher，review 对应 reviewer/verifier。未选角色不会执行，同版本报告复用；仅修改后的所选审阅需要更新。',
        parameters: { type: 'object', properties: { phase: { type: 'string', enum: ['analysis', 'review', 'all'] } }, required: ['phase'] },
        run: async (input) => {
          const result = await collaboration.execute(input);
          if (ctx.steeringSignal?.aborted) return { error: '用户已更新要求，原分工已过期。' };
          if (input.phase !== 'analysis') {
            if (result.ready) requestRuntime.clearIssues();
            else requestRuntime.requireRepair(result.reports, repairInputKey(result.reports, filterMeaningfulChanges(ctx.changesetBuffer), (file) => projectEvidenceHash(ctx, file)));
          }
          return JSON.parse(renderWorkerReports(result));
        },
      }, ctx),
    ] : []),
    ...getPiTools(ctx).filter((tool) => coordinatorToolAvailable(tool.name, ctx.agentConfig, orchestrationPolicy)),
    makePiTool({
      name: 'report_progress',
      description: '向用户显示简短的执行计划、当前证据或决策摘要。限1–3句，不含逐步内在推理或隐藏思维链。',
      parameters: { type: 'object', properties: { summary: { type: 'string', minLength: 1, maxLength: 1000 } }, required: ['summary'] },
      run: async ({ summary }) => {
        signal?.throwIfAborted();
        const text = String(summary || '').trim();
        if (!text) return { error: '摘要不能为空' };
        if (assessExecutionClaims(text, state.evidence()).issues.length) {
          return { error: '进度描述与本轮执行证据不符。请先实际执行需要的工具，或使用计划/尚未完成的真实表述。' };
        }
        state.activity(text, 'planning', { source: 'model' });
        executionGraph.note(text);
        return '进度摘要已显示给用户。';
      },
    }, ctx),
    ...(runControl?.askUser ? [makePiTool({
      name: 'ask_user',
      description: '就缺失的必要事实或选项向用户提问，并等待回答后继续同一任务。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', minLength: 1, maxLength: 8000 },
          options: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        },
        required: ['question'],
      },
      run: async (input) => {
        signal?.throwIfAborted();
        if (assessExecutionClaims(input.question, state.evidence()).issues.length) {
          return { error: '问题包含尚无执行证据支持的完成声明，不能作为提交审批依据。请先完成实际编辑，或如实提问缺少的信息。' };
        }
        state.activity('需要补充信息，正在等待你的回答。', 'waiting');
        stage.enter('waiting', '等待你补充信息');
        workflow?.wait();
        collaboration?.wait();
        let answer;
        try { answer = await runControl.askUser(input); }
        finally {
          if (!signal?.aborted) {
            workflow?.resume();
            collaboration?.resume();
            stage.resume('已收到补充，继续处理');
          }
        }
        signal?.throwIfAborted();
        state.questionAnswers.push({ question: input.question, answer });
        await receiveAnswer(answer);
        state.activity('已收到回答，继续执行当前任务。');
        return { answer };
      },
    }, ctx)] : []),
    ...mcpTools.map((t) => makePiTool({
      name: `mcp__${t.server}__${t.name}`,
      description: t.description || '',
      parameters: t.inputSchema || { type: 'object', properties: {} },
      run: async (input, toolSignal) => {
        try {
          ctx.assertDraftCurrent();
          const scopeError = manuscriptScopeError('mcp__' + t.server + '__' + t.name, input || {}, ctx);
          if (scopeError) return scopeError;
          return await callMcpTool(user.id, t.server, t.name, input, { signal: toolSignal, structured: true });
        } catch (err) {
          return { error: err.message || String(err) };
        }
      },
    }, ctx)),
  ];

  for (const tool of piTools) {
    const isCompile = tool.name === 'compile_and_preview';
    if (!isCompile && !toolInvalidatesCompilation(tool.name)) continue;
    const execute = tool.execute;
    tool.execute = (id, ...args) => {
      state.compilationToolsInvoked.add(id);
      if (isCompile) workflow.toolStart(tool.name);
      return execute.call(tool, id, ...args);
    };
  }
  return ctx.agentConfig.replyOnly ? piTools.filter(tool => canAnswerWith(tool.name)) : piTools;
}

export async function runAgent({ user, project, chat, messages, modelConfig, currentFile, currentContent, manuscriptFocus, reviewThread,
  replyOnly = false, reviewStatusOnly: recoveredReviewMode, emit, signal, runControl }) {
  signal?.throwIfAborted();
  const db = getDb();
  const settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(user.id);
  if (!modelConfig) throw new HttpError(400, '请先在设置中配置模型');

  let agentConfig = {};
  try { agentConfig = JSON.parse(settings?.agent_config || '{}'); } catch { /* 默认 */ }
  const orchestrationPolicy = collaborationPolicy(replyOnly ? { collaborationTier: 'off' } : agentConfig);
  agentConfig = { ...agentConfig, replyOnly, graphOrchestration: orchestrationPolicy.enabled };

  const redactor = createRedactor([
    modelConfig.apiKey,
    ...parseModelSettings(settings).providers.map((provider) => provider.apiKey),
  ]);
  const publishEvent = emit;
  emit = (event) => publishEvent(redactor.publicValue(event));
  let confirmBeforeApply = agentConfig.confirmBeforeApply === true;
  const chatId = chat.id;

  const requireRunWriteAccess = () => {
    const activeUser = db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!activeUser || activeUser.status !== 'active') throw new HttpError(403, '账号已被禁用或删除');
    requireProjectAccess(activeUser, project.public_id, { write: true });
  };

  const contextUsage = createContextUsageTracker(modelConfig);
  const requestRuntime = createOrchestrationRuntime({
    ...orchestrationPolicy,
    onRequestStart: contextUsage.onRequestStart,
    onRequestSettled(request) {
      try { recordAiUsage({ db, userId: user.id, projectId: project.id, chatId, entry: request.entry }); }
      finally { contextUsage.onRequestSettled(request); }
    },
  });

  const pdir = projectDir(project.id);
  const getProjectMemoryPrompt = () => buildProjectMemoryPrompt(db, project.id);
  const ctx = {
    project,
    user,
    db,
    projectDir: pdir,
    workspaceDir: path.join(pdir, '_workspace'),
    chatId,
    signal,
    get steeringSignal() { return runControl?.steeringSignal; },
    changesetBuffer: [],
    agentConfig,
    currentFile,
    currentContent,
    compilationCache: createCompilationCache({ signal }),
    vision: modelConfig.vision !== false,
    reads: new Map(),
    fileReads: new Map(),
    readEvidence: new Map(),
    shortenedReadPaths: new Set(),
    readShortenVersion: new Map(),
    executionRecovery: requestRuntime.toolRecovery,
    onMemoryUpdated: () => emit({ type: 'memory_updated' }),
  };

  // ---------- Stage 1: Prepare（草稿恢复、历史压缩、记忆与系统提示词） ----------
  let draft;
  try { draft = openAgentDraft(ctx); }
  catch (error) {
    await ctx.compilationCache.cleanup();
    if (error.status !== 409) throw error;
    const note = `本轮尚未开始执行：${error.message}\n未应用草稿不会自动写入项目，也没有重放上次工具。请先处理提示的审核或文件冲突，再在本会话继续。`;
    const messageId = Number(db.prepare("INSERT INTO chat_messages(chat_id,role,content,tool_calls,steps) VALUES(?,'assistant',?,'[]',?)")
      .run(chatId, note, JSON.stringify([{ type: 'text', text: note }])).lastInsertRowid);
    runControl?.setMessageId?.(messageId);
    emit({ type: 'token', text: note });
    emit({ type: 'done', messageId, state: 'failed' });
    return { messageId, changeset: null, status: 'failed' };
  }
  if (draft.resumed) {
    emit({ type: 'status', text: `已恢复本会话未应用草稿（版本 ${draft.version}）；读取、修改和编译均使用该草稿，继续保持待审。` });
    confirmBeforeApply = true;
    ctx.agentConfig = { ...agentConfig, confirmBeforeApply: true };
  }
  const draftRecoveries = draft.recoveries || [];

  // Refresh writing preferences at each author interaction. Model, access
  // and approval settings remain bound to the run that admitted the work.
  function readGuidance() {
    const prefs = db.prepare('SELECT user_id, chinese_support FROM settings WHERE user_id=?').get(user.id) || { user_id: user.id };
    const stylePrompt = activeStylePrompt(getActiveStylePresets(user.id, db));
    const skills = skillPromptSection(user.id);
    const render = createSystemPrompt({
      project, settings: prefs, agentConfig: ctx.agentConfig, confirmBeforeApply, stylePrompt, skills,
      orchestrationPolicy, canAskUser: Boolean(runControl?.askUser),
    });
    return { render, stylePrompt, skills, chineseSupport: !!prefs.chinese_support };
  }
  let guidance = readGuidance();
  const currentSystem = () => guidance.render(getProjectMemoryPrompt());
  const compressed = await prepareModelContext({
    db, chat, messages, modelConfig, maxTokens: modelConfig.maxTokens, signal, requestRuntime,
    replayEstimate: messages.length > 1 || chat.summary
      ? estimateReplayContextTokens({ chat, messages,
          estimateFixedTokens: () => estimateCoordinatorFixedTokens(currentSystem(), ctx.agentConfig, orchestrationPolicy) })
      : undefined,
    beforeRequest: requireRunWriteAccess,
    beforePersist: requireRunWriteAccess,
    onModelChange: () => emit({ type: 'status', text: '已切换模型，正在由新模型压缩并接续历史上下文，完成后开始本轮任务。' }),
  }).catch((error) => {
    signal?.throwIfAborted();
    throw new Error(visibleModelError(error, redactor.keys), { cause: error });
  });
  signal?.throwIfAborted();
  if (compressed.compressed) {
    emit({ type: 'status', text: compressed.modelChanged ? '新模型已完成上下文压缩，开始处理本轮任务。' : '已将较早的对话内容压缩为摘要，继续处理本轮任务。' });
  }

  const mcpTools = replyOnly ? [] : await getMcpTools(user.id, { signal });
  signal?.throwIfAborted();

  const runStartedAt = Date.now();
  const messageId = Number(
    db.prepare("INSERT INTO chat_messages (chat_id, role, content, tool_calls, steps) VALUES (?, 'assistant', '', '[]', '[]')").run(chatId).lastInsertRowid
  );
  runControl?.setMessageId?.(messageId);

  let authorGoal = stripContextWrappers(extractTextContent(messages.findLast(m => m.role === 'user')?.content));
  const reviewStatusOnly = !replyOnly && (recoveredReviewMode ?? isReviewStatusQuestion(authorGoal));
  const { piMessages, lastUserText, manuscriptReference, refreshNote } = buildTurnMessages({
    user, messages, compressedMessages: compressed.messages, modelConfig,
    userHistory: compressed.userHistory, historySummary: compressed.historySummary,
    currentFile, currentContent, manuscriptFocus, reviewThread,
    draft, draftRecoveries, changesetBuffer: ctx.changesetBuffer, reviewStatusOnly,
  });
  const touchedChat = touchChat(db, chatId, { autoTitleFrom: lastUserText, currentFile });
  if (touchedChat?.changed && touchedChat.title) {
    emit({ type: 'chat_title', chatId, title: touchedChat.title, titleSource: touchedChat.titleSource });
  }

  // ---------- Stage 2: Assemble Runtime（状态机、编排器、子智能体、门禁与压缩器） ----------
  const state = createRunState({
    db, chatId, messageId, runStartedAt, ctx, requestRuntime, redactor, emit, lastUserText, reviewStatusOnly,
  });
  // Only real user input updates this request. The last role=user message
  // may instead be a workflow instruction, a report or a recovery note.
  const taskReminder = () => {
    const text = redactor.redactText(authorGoal).trim();
    // Do not splice the start and end of an instruction. The omitted middle
    // can contain a negation, exception or a limit on what may be changed.
    if (text.length > 320) return '\n请按上文本轮完整请求和用户的后续更正继续，保留原有范围与限制。';
    return text ? '\n本轮用户请求摘录 ' + JSON.stringify(text) + '。以完整请求及用户后续更正为准。' : '';
  };
  ctx.onNoProgress = (gate) => state.requestHandoff(gate);
  ctx.manuscriptTask = () => !!reviewThread || state.reviewStatusOnly || isManuscriptTask(authorGoal);

  if (compressed.modelChanged && compressed.compressed) {
    state.activity('新模型已完成历史上下文压缩，本轮使用该摘要继续。', 'context_compaction');
  }
  for (const recovery of draftRecoveries) {
    state.activity(`旧草稿 #${recovery.id} 已完整保留：${recovery.reason}。本轮以当前文件继续，旧草稿不会自动应用，可下载后对照。`, 'draft_recovery', {
      code: 'DRAFT_RECOVERY_ISOLATED',
      recovery: { draftId: recovery.id, projectId: project.public_id, chatId, version: recovery.version },
      paths: recovery.paths,
      changesetId: recovery.changesetId ?? null,
    });
  }

  const orchestrator = createOrchestrator({
    policy: { ...orchestrationPolicy, allowWebAccess: agentConfig.allowWebAccess },
    requestRuntime,
    signal,
    task: redactor.redactText(authorGoal),
    redact: redactor.redactText,
    onChange: (graph) => state.publishCollaboration(graph),
    onStage: (payload) => emit(payload),
  });
  state.orchestrator = orchestrator;
  orchestrator.stage.enter('preparing', '上下文与项目记忆已就绪');
  orchestrator.workflow.plan({ automatic: true, scenario: 'answer', summary: '按标准工作流程直接处理当前请求，按实际工具操作进入必要分支' });

  const ensureWriteAccess = () => {
    try {
      requireRunWriteAccess();
      return true;
    } catch (error) {
      state.runFailed = true;
      if (!state.accessLost) {
        state.accessLost = true;
        state.activity(`项目编辑权限已失效，已停止执行：${error.message}。已产生的草稿保留待审，未自动应用。`, 'error');
      }
      return false;
    }
  };
  const assertModelAccess = () => {
    signal?.throwIfAborted();
    if (!ensureWriteAccess()) throw new Error('403 项目访问权限已失效，未发起模型请求');
  };

  const { collaboration, takeOverSpecialistResources } = createSpecialistRunner({
    state, ctx, db, user, project, settings, agentConfig, confirmBeforeApply, orchestrationPolicy,
    orchestrator, requestRuntime, modelConfig, compressed,
    getProjectMemoryPrompt,
    getGuidance: () => guidance, currentFile,
    manuscriptReference, redactor, ensureWriteAccess, emit, signal,
  });

  const pendingReplay = [];
  const collectUpdates = async (answer) => {
    const inputs = await runControl?.takeInputs?.() || [];
    if (!inputs.length && answer === undefined) return;
    const updates = inputs.map(input => ({ label: '本轮补充指令', text: extractTextContent(input.content) }));
    for (const input of inputs) pendingReplay.push({ ...input, [RUN_CONTEXT_ANCHOR]: true });
    if (answer !== undefined) {
      updates.push({ label: '用户回答', text: answer });
      // The SDK delivers tool results before steering. If the author also
      // wrote while waiting, preserve their actual order in both contexts.
      if (inputs.length) pendingReplay.push({ role: 'user', content: '[随后回答] ' + answer,
        timestamp: Date.now(), [RUN_CONTEXT_ANCHOR]: true });
    }
    ctx.executionRecovery.reset();
    requestRuntime.clearIssues();
    state.discardFinalCandidate();
    for (const { text, label } of updates) {
      if (state.reviewStatusOnly && requestsReviewAction(text)) state.reviewStatusOnly = false;
      const addition = '\n\n' + label + '：' + text;
      state.collaborationUserRequest += addition;
      authorGoal += addition;
    }
    state.goalVersion++;
    state.collaborationRevision++;
    guidance = readGuidance();
    refreshNote(authorGoal, state.reviewStatusOnly);
    orchestrator.updateGoal({ task: redactor.redactText(authorGoal), changedPaths: state.changedPaths, reason: '用户要求已更新，重新核对范围和分工' });
    if (inputs.length) {
      state.activity(`已接收 ${inputs.length} 条补充指令，将据此调整后续操作。`);
      orchestrator.execution.note('已收到用户补充要求，将据此调整后续执行');
    }
  };
  const piTools = buildCoordinatorTools({
    ctx, state, orchestrator, collaboration, mcpTools, user, agentConfig,
    orchestrationPolicy, requestRuntime, redactor, runControl, signal, receiveAnswer: collectUpdates,
  });

  const takeInputs = async () => {
    if (signal?.aborted) return [];
    await collectUpdates();
    return pendingReplay.splice(0);
  };

  const followUpForCurrentEvidence = async () => {
    if (signal?.aborted || state.handoff) return [];
    for (const [file, hash] of state.workspaceCompiledPaths) {
      if (!workspaceSourceMatches(ctx.projectDir, file, hash)) state.workspaceCompiledPaths.delete(file);
    }
    const { changes } = state.refreshFileEvidence();
    const compileFreshness = !state.runFailed ? await state.invalidateChangedCompile() : null;
    if (compileFreshness === 'unverifiable') {
      state.requestHandoff({ code: 'COMPILE_INPUT_UNVERIFIABLE', reason: '编译后无法重新确认项目输入，不能将旧编译结果用于当前版本；请检查项目后继续。' });
      return [];
    }
    if (compileFreshness) {
      state.activity(compileFreshness === 'unstable' ? '项目输入正在变化，正在核验当前版本。' : '编译后项目输入已变化，正在核验当前版本。', 'verification');
    }
    if (changes.length && !state.runFailed) {
      const key = JSON.stringify(changes);
      if (state.freshnessFollowups.has(key)) {
        state.requestHandoff({ code: 'FILE_CONTEXT_STALE', reason: '已读文件已变化，但尚未重新核对当前内容或解决草稿冲突；不能交付基于旧版本的结论。请核对当前文件后继续。' });
        return [];
      }
      state.freshnessFollowups.add(key);
      return [{ role: 'user', content: freshnessNote(changes), timestamp: Date.now() }];
    }
    return [];
  };

  const withFreshnessNotice = (list, changes) => {
    const current = list.filter((message) => message.fileFreshnessNotice !== true);
    if (changes.length && !state.handingOff) {
      current.push({ role: 'user', timestamp: Date.now(), fileFreshnessNotice: true, content: freshnessNote(changes) });
    }
    return current;
  };

  const retryingStream = createRetryingStream({
    requestRuntime,
    beforeDispatch: ({ context }) => {
      assertModelAccess();
      // The SDK copies the initial system string. Rebind at actual dispatch
      // (including provider retries) after any memory edits or human input.
      context.systemPrompt = currentSystem();
      if (state.reviewStatusOnly) context.tools = context.tools?.filter(tool => canAnswerWith(tool.name));
      const { changes } = state.refreshFileEvidence();
      context.messages = withFreshnessNotice(context.messages, changes);
    },
    onRetry: ({ attempt, maxRetries, waitMs, error }) => {
      state.discardResponseBlocks();
      emit({ type: 'response_reset' });
      const reason = describeRetryReason(error);
      const reasonSuffix = reason ? `（${reason}）` : '';
      orchestrator.execution.note(`模型连接重试 ${attempt}/${maxRetries}${reasonSuffix}`, { phase: 'retry' });
      state.activity(`模型 API 连接暂时失败${reasonSuffix}，${waitMs / 1000} 秒后自动重连（${attempt}/${maxRetries}）。`, 'retry', { attempt, maxAttempts: maxRetries });
    },
  });

  const { fixedTokens } = estimateRequestContext({ systemPrompt: currentSystem(), tools: piTools });
  const { inputBudget, hardInputBudget } = contextCompactionBudget(modelConfig, modelConfig.maxTokens, fixedTokens);
  const prepareRequestMessages = (list) => pruneContextImages(compactDuplicateReads(list), { maxImages: 4, byteBudget: 512 * 1024 });

  const compactBeforeRequest = createRunContextCompactor({
    inputBudget,
    checkActive: assertModelAccess,
    summarize: async ({ messages: msgs, priorSummary, outputLimit }) => redactor.redactText(await summarizeRunContext({
      messages: msgs, priorSummary, outputLimit, modelConfig, signal, requestRuntime, beforeRequest: assertModelAccess,
    })),
    save: (summary) => {
      const { changes } = db.prepare("UPDATE chat_messages SET run_context_summary = ? WHERE id = ? AND chat_id = ? AND role = 'assistant'")
        .run(summary, messageId, chatId);
      if (!changes) throw new Error('本轮对话已不存在，未保存工作摘要');
    },
    onStart: (kind) => emit({ type: 'status', text: kind === 'history' ? '正在压缩较早的对话…' : '正在压缩本轮较早的工作上下文…' }),
    onCompacted: (msgs, kind) => {
      retainVisibleReadPermissions(ctx, msgs);
      state.activity(kind === 'history' ? '已压缩本次请求中较早的对话。' : '已压缩本轮较早的工作上下文。', 'context_compaction');
    },
    onFailure: (error) => state.activity(`无法应用上下文摘要，继续使用原有工作上下文。${visibleModelError(error, redactor.keys)}`, 'context_compaction'),
  });

  const prepareLiveContext = async (list) => {
    signal?.throwIfAborted();
    const system = currentSystem();
    const changes = state.latestFileChanges;
    const estimateOutgoing = (candidate) => {
      const context = { systemPrompt: system, messages: withFreshnessNotice(candidate, changes), tools: state.handingOff ? [] : piTools };
      const rawTokens = estimateRequestContext(context).usedTokens;
      return { rawTokens, usedTokens: contextUsage.getRequestEstimate(context, rawTokens) };
    };
    const estimate = (candidate) => estimateOutgoing(prepareRequestMessages(candidate));
    let outgoing = prepareRequestMessages(list);
    let usage = estimateOutgoing(outgoing);

    if (usage.usedTokens >= inputBudget && await compactBeforeRequest(list, estimate, usage)) {
      assertModelAccess();
      if (!state.handingOff) list.push(...await takeInputs());
      outgoing = prepareRequestMessages(list);
      usage = estimateOutgoing(outgoing);
    }
    if (usage.usedTokens > hardInputBudget && list.some((message) => message.role === 'toolResult')) {
      assertModelAccess();
      const shortened = shortenOversizedToolResults(list, hardInputBudget, usage, estimate);
      if (shortened) {
        const shortenedNow = new Set();
        for (const [index, message] of shortened.entries()) {
          const readMeta = message?.role === 'toolResult' && message.toolName === 'read_file' ? message.details?.readVersion : null;
          if (readMeta?.path && message !== list[index]) shortenedNow.add(readMeta.path);
          list[index] = message;
        }
        retainVisibleReadPermissions(ctx, list);
        for (const file of shortenedNow) {
          const remaining = ctx.fileReads.get(`effective:${file}`);
          const stillFull = !!remaining && remaining.ranges.some(([a, b]) => a <= 0 && b >= remaining.size);
          if (!stillFull) {
            ctx.shortenedReadPaths.add(file);
            ctx.readShortenVersion.set(file, (ctx.readShortenVersion.get(file) || 0) + 1);
          }
        }
        emit({ type: 'status', text: '已缩短过长的工具结果，保留开头和结尾。修改相关文件前需要重新读取原文。' });
        outgoing = prepareRequestMessages(list);
      }
    }
    return outgoing;
  };

  const debugAgent = process.env.CORELATEX_DEBUG_AGENT === '1';
  const debugSummary = (list) => list.slice(Math.max(0, list.length - 40)).map((m, i) => {
    const len = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
    const imgs = Array.isArray(m.content) ? m.content.filter((p) => p?.type === 'image').length : 0;
    return `#${Math.max(0, list.length - 40) + i}${m.role}:${len}${imgs ? `(img×${imgs})` : ''}`;
  }).join(' ');
  const logPayload = (payload) => {
    if (debugAgent) {
      try {
        const list = payload.messages || [];
        const sysHash = createHash('sha1').update(String(list[0]?.content ?? '')).digest('hex').slice(0, 8);
        console.error(`[agent][payload] sys=${sysHash} msgs=${list.length} recent=${debugSummary(list)}`);
      } catch { /* 调试日志失败不影响请求 */ }
    }
    return payload;
  };

  const { beforeToolCall, getFollowUpMessages, handleLoopEvent } = createTurnHandlers({
    state, ctx, db, user, project, currentFile, orchestrationPolicy, orchestrator,
    collaboration, takeOverSpecialistResources, requestRuntime, redactor,
    ensureWriteAccess, takeInputs, followUpForCurrentEvidence, emit, signal,
  });

  // ---------- Stage 3: Execute Loop（执行、受阻交接与上下文超限重试） ----------
  let workMessages = pruneContextImages(piMessages, { maxImages: 4, byteBudget: 512 * 1024 });
  for (;;) {
    state.ctxRetry = false;
    try {
      const system = currentSystem();
      await runAgentLoopContinue(
        { systemPrompt: system, messages: workMessages, tools: state.handingOff ? [] : piTools },
        {
          systemPrompt: system,
          model: toPiModel(modelConfig, modelConfig.maxTokens),
          apiKey: modelConfig.apiKey,
          temperature: modelConfig.temperature,
          ...modelReasoningOptions(modelConfig),
          maxTokens: modelConfig.maxTokens,
          toolExecution: 'sequential',
          beforeToolCall,
          shouldStopAfterTurn: ({ message }) => state.accessLost || !!state.handoff || message.stopReason === 'length',
          convertToLlm: (msgs) => {
            if (debugAgent) {
              try { console.error(`[agent][ctx] msgs=${msgs.length} recent=${debugSummary(msgs)}`); } catch { /* 忽略 */ }
            }
            return msgs;
          },
          transformContext: prepareLiveContext,
          onPayload: logPayload,
          getSteeringMessages: takeInputs,
          // Keep internal follow-ups tied to the original question. Steering
          // messages already carry the user's words and stay verbatim.
          getFollowUpMessages: async () => (await getFollowUpMessages()).map(message =>
            message[RUN_CONTEXT_ANCHOR] ? message : { ...message, content: message.content + taskReminder() }),
        },
        handleLoopEvent,
        signal,
        retryingStream
      );
    } catch (err) {
      state.recordNarration();
      if (!signal?.aborted && !state.accessLost) {
        state.runFailed = true;
        state.appendNote(`⚠️ 模型连接中断：${visibleModelError(err, redactor.keys)}`);
      }
      break;
    }

    if (state.handoff && !state.handingOff && !signal?.aborted && !state.accessLost) {
      state.handingOff = true;
      state.ctxRetry = false;
      const paths = state.reviewStatusOnly ? [] : filterMeaningfulChanges(ctx.changesetBuffer).map((file) => file.path);
      workMessages.push({
        role: 'user',
        timestamp: Date.now(),
        [RUN_CONTEXT_ANCHOR]: true,
        content:
          '【执行受阻交接】停止执行工具，用自然语言直接答复用户。结合用户目标与本轮真实工具结果解释：已经做了什么；卡在哪一层及原因；哪些结果未验证；如何恢复。' +
          '不要只输出系统警告，不得声称任务、编译或应用已经完成，不要重复尝试、绕过限制或把额度/服务问题当作正文错误。' +
          '当前受阻事实：' + JSON.stringify(state.handoff) +
          '。正式文件净改动：' + JSON.stringify(paths) + (paths.length ? '；这些草稿将保留待审，未自动应用。' : '；没有待应用的正式文件草稿。') +
          (state.handoff.code === 'COMPILE_QUOTA_EXHAUSTED' ? '请说明管理员补充今日额度或次日额度恢复后可从现有草稿继续编译验证，无需重做。' : '请给出与实际原因相符的下一步。'),
      });
      continue;
    }

    if (state.handingOff || !state.ctxRetry || signal?.aborted || state.ctxAttempt >= 2) {
      if (!state.runFailed && !signal?.aborted && runControl?.sealInputs && !runControl.sealInputs()) {
        const inputs = await takeInputs();
        if (inputs.length) { workMessages.push(...inputs); continue; }
      }
      break;
    }

    state.runFailed = false;
    state.ctxAttempt++;
    while (workMessages.length && workMessages[workMessages.length - 1].role === 'assistant') workMessages.pop();
    const taskAnchorIdx = workMessages.findIndex((message) => message[RUN_CONTEXT_ANCHOR] === 'task');
    workMessages = shrinkForContextRetry(workMessages, state.ctxAttempt, taskAnchorIdx);
    const omittedReads = retainVisibleReadPermissions(ctx, workMessages);
    workMessages.push({
      role: 'user',
      content: buildResumeNote({
        toolCalls: state.allToolCalls,
        successfulEdits: state.successfulEdits,
        pendingPaths: state.changedPaths,
        lastNarration: state.narrations[state.narrations.length - 1] || '',
        compileSucceeded: state.compileSucceeded,
      }) + (omittedReads.length
        ? '\n部分当前文件原文已不在缩短后的上下文中，编辑前须重新 read_file；进度摘要不能替代原文。路径数据：' + JSON.stringify(omittedReads)
        : ''),
      timestamp: Date.now(),
    });
    const retryNote = state.ctxAttempt === 1
      ? '⚠️ 请求超出模型上下文上限，已省略较早的预览图与冗长工具结果并重试…'
      : '⚠️ 仍超出上下文上限，已裁剪中段对话（保留原始需求与进度备忘）并重试…';
    emit({ type: 'status', text: retryNote.replace('⚠️ ', '') });
    state.steps.push({ type: 'text', text: retryNote });
  }

  // ---------- Stage 4: Finalize & Deliver（复核、草稿落盘、收敛与发布） ----------
  const { changeset, status } = await finalizeRunDelivery({
    state, ctx, draft, orchestrator, collaboration, confirmBeforeApply, ensureWriteAccess, redactor, emit, signal,
  });
  touchChat(db, chatId);
  emit({ type: 'done', messageId, state: status });
  const measurement = status === 'completed' ? contextUsage.getMeasurement() : null;
  return { messageId, changeset, status, ...(measurement ? { contextUsage: measurement } : {}) };
}
