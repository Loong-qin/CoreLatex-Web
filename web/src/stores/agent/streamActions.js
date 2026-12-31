import { api, ssePost, sseGet } from '../../api.js';
import { truncateContext, pickAgentMetadata, pickDraftRecovery } from '../../lib/agentUtils.js';
import { orderRunInputs, isRunInput } from '../../lib/agentRunInputs.js';
import { isWorkflowGraph } from '../../lib/agentWorkflow.js';
import { pendingProjectEdits } from '../../lib/collabClient.js';
import { notifyAgentCompletion, notifyAgentQuestion } from '../../lib/agentCompletionSound.js';
import {
  CONTEXT_MAX,
  MAX_RECONNECT_ATTEMPTS,
  RUN_STATUS_TIMEOUT_MS,
  TERMINAL_RUN_STATES,
  createRequestId,
  editorFor,
  isCurrentSession,
  notifyWorkspaceMutation,
  prepareRunModel,
  reconnectDelay,
  runtime,
  scopedChatIdFor,
  trackRun,
  uiFor,
  workspaceMutationFromTool,
} from './runtime.js';

/** 流式对话、重连恢复、追加指令、人机问答、取消与事件归约 actions。 */
export const streamActions = {
  _beginStream({ requestId = null, session = null } = {}) {
    const state = runtime(this);
    state.stream?.controller.abort();
    ++state.chatRequest;
    const stream = {
      projectId: this.projectId,
      projectVersion: state.projectVersion,
      resetRequest: state.resetRequest,
      chatId: this.activeChatId,
      controller: new AbortController(),
      runId: null,
      requestId,
      session,
      notificationArmed: !!requestId,
      questionNotificationAfterSeq: 0,
      notifiedQuestions: new Set(),
      terminalState: null,
      runObserved: false,
      lastSeq: 0,
    };
    state.stream = stream;
    this.streaming = true;
    this.currentStage = { stage: 'preparing', label: '准备上下文', detail: '', startedAt: Date.now(), stages: [] };
    this.streamText = '';
    this.liveSteps = [];
    this.streamStartedAt = Date.now();
    this.lastError = '';
    this.activeRunId = null;
    this.activeMessageId = null;
    this.runState = 'running';
    this.pendingQuestion = null;
    this.connectionLost = false;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    this.cancelling = false;
    trackRun(this, requestId);
    return stream;
  },

  _isCurrentStream(stream) {
    return !!stream && runtime(this).stream === stream &&
      this.projectId === stream.projectId && this.streaming && (!stream.session || isCurrentSession(this, stream.session));
  },

  _adoptRun(run, stream) {
    if (!this._isCurrentStream(stream)) return;
    stream.runId = String(run.runId || run.id);
    stream.runObserved = true;
    trackRun(this, stream.runId);
    if (['running', 'waiting_for_user', 'cancelling'].includes(run.state)) stream.notificationArmed = true;
    this.activeRunId = stream.runId;
    if (Number.isSafeInteger(Number(run.messageId)) && Number(run.messageId) > 0) this.activeMessageId = stream.messageId = Number(run.messageId);
    this.runState = run.state || 'running';
    this.pendingQuestion = run.question || null;
    if (!stream.requestId) stream.questionNotificationAfterSeq = Math.max(stream.questionNotificationAfterSeq, Number(run.lastSeq) || 0);
    if (run.question?.questionId) stream.notifiedQuestions.add(String(run.question.questionId));
    if (stream.cancelRequested) this._requestCancellation(stream);
  },

  async _discoverRun(stream) {
    const scopedChatId = scopedChatIdFor(this, stream.chatId);
    const qs = scopedChatId != null ? `?chatId=${encodeURIComponent(scopedChatId)}` : '';
    const result = await api.get(`/api/projects/${stream.projectId}/agent/runs/active${qs}`, { cache: 'no-store' });
    if (!this._isCurrentStream(stream)) return false;
    if (result.run) this._adoptRun(result.run, stream);
    return !!stream.runId;
  },

  async _watchRun(stream, { initial = false } = {}) {
    if (!this._isCurrentStream(stream)) return;
    if (!stream.runId && stream.requestId) {
      stream.runId = stream.requestId;
      this.activeRunId = stream.runId;
    }
    if (!stream.runId) {
      try { await this._discoverRun(stream); } catch { /* 下方展示断连提示 */ }
    }
    if (!this._isCurrentStream(stream)) return;
    if (!stream.runId) {
      stream.failed = true;
      this.lastError = '连接已中断，未找到活动任务。请重新打开面板核对已保存的结果。';
      await this._finishStream(stream.chatId, { stream });
      return;
    }
    if (stream.terminal) return;
    for (let attempt = initial ? 1 : 0; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      if (!this._isCurrentStream(stream)) return;
      try {
        if (attempt > 0) {
          this.reconnectAttempt = attempt;
          this.reconnecting = true;
          this.liveSteps.push({ type: 'activity', phase: 'retry', source: 'system', text: `连接中断，正在重连 ${attempt}/${MAX_RECONNECT_ATTEMPTS}（继续接收当前任务）` });
          await reconnectDelay(Math.min(500 * 2 ** (attempt - 1), 8000), stream.controller.signal);
          if (!this._isCurrentStream(stream)) return;
        }
        this.connectionLost = false;
        await sseGet(`/api/projects/${stream.projectId}/agent/runs/${encodeURIComponent(stream.runId)}/events?after=${stream.lastSeq}`, (ev) => this._onEvent(ev, stream), {
          signal: stream.controller.signal,
          onActivity: () => { if (this._isCurrentStream(stream)) this.reconnecting = false; },
        });
        if (!this._isCurrentStream(stream) || stream.terminal) return;
        throw new Error('事件流提前结束');
      } catch (e) {
        if (!this._isCurrentStream(stream) || e?.name === 'AbortError') return;
        if (stream.recoveredById && e?.status === 404) {
          await this._finishStream(stream.chatId, { reload: false, stream });
          return;
        }
        const requestNotRegistered = e?.status === 404 && stream.requestId && !stream.runObserved;
        if (attempt === MAX_RECONNECT_ATTEMPTS || ([401, 403, 404].includes(e?.status) && !requestNotRegistered)) {
          this.connectionLost = true;
          this.reconnecting = false;
          this.lastError = `连接未恢复（已重连 ${attempt} 次）。任务可能仍在运行，可重新连接或停止任务。`;
          await this.refreshRunStatus();
          return;
        }
      }
    }
  },

  refreshRunStatus() {
    const stream = runtime(this).stream;
    if (!this._isCurrentStream(stream) || !this.connectionLost || !stream.runId) return;
    if (stream.statusRequest) return stream.statusRequest;
    const runId = stream.runId;
    const current = () => this._isCurrentStream(stream) && this.connectionLost && stream.runId === runId;
    const controller = new AbortController();
    const abort = () => controller.abort();
    stream.controller.signal.addEventListener('abort', abort, { once: true });
    const deadline = setTimeout(abort, RUN_STATUS_TIMEOUT_MS);
    stream.statusRequest = (async () => {
      try {
        const result = await api.get(`/api/projects/${stream.projectId}/agent/runs/${encodeURIComponent(runId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        const run = result?.run;
        if (!current() || String(run?.runId || run?.id) !== runId) return;
        stream.runObserved = true;
        if (TERMINAL_RUN_STATES.has(run.state)) {
          this.lastError = '';
          this._onEvent({ ...run, type: 'run', runId }, stream);
        }
      } catch (error) {
        if (current() && stream.runObserved && error?.status === 404) {
          this.lastError = '';
          this._onEvent({ type: 'run', runId, state: 'interrupted', error: '任务记录已不可用，请核对已保存的结果。' }, stream);
        }
      } finally {
        clearTimeout(deadline);
        stream.controller.signal.removeEventListener('abort', abort);
      }
    })().finally(() => { stream.statusRequest = null; });
    return stream.statusRequest;
  },

  async reconnectRun() {
    const stream = runtime(this).stream;
    if (!stream || !this.connectionLost || this.reconnecting) return;
    this.reconnecting = true;
    await this.refreshRunStatus();
    if (!this._isCurrentStream(stream) || !this.connectionLost) return;
    this.lastError = '';
    this.connectionLost = false;
    return this._watchRun(stream);
  },

  _recordRunInput(event, stream) {
    if (!stream || (stream.session && !isCurrentSession(this, stream.session)) || this.projectId !== stream.projectId ||
        runtime(this).projectVersion !== stream.projectVersion || runtime(this).resetRequest !== stream.resetRequest) return false;
    const inputKind = event.inputKind || (event.type === 'answer' ? 'answer' : 'steering');
    const text = String(event.inputText ?? event.answer ?? event.message ?? '');
    const runId = String(event.runId || stream.runId);
    const id = event.chatMessageId ?? (inputKind === 'answer'
      ? `local-answer-${runId}-${event.questionId}`
      : event.localId || `local-input-${runId}-${Date.now()}`);
    const same = (message) => isRunInput(message) && String(message.runId) === runId && message.inputKind === inputKind && (
      String(message.id) === String(id) ||
      (inputKind === 'answer' && event.questionId && message.questionId === event.questionId) ||
      (event.inputId != null && message.inputId === event.inputId)
    );
    const previous = this.messages.find(same) || this.messages.find((message) => String(message.id) === String(id));
    const consumed = previous?.consumed === true || event.consumed === true || inputKind === 'answer' || stream.consumedInputs?.has(event.inputId) || false;
    const message = {
      ...previous,
      id,
      role: 'user',
      content: text,
      inputText: text,
      runId,
      inputKind,
      parentMessageId: event.parentMessageId || stream.messageId || previous?.parentMessageId,
      ...(event.questionId ? { questionId: event.questionId } : {}),
      ...(event.question ? { question: event.question } : {}),
      ...(event.inputId != null ? { inputId: event.inputId } : {}),
      consumed,
      createdAt: previous?.createdAt || new Date().toISOString(),
    };
    if (previous) this.messages.splice(this.messages.indexOf(previous), 1, message);
    else this.messages.push(message);
    this.messages = orderRunInputs(this.messages);
    stream.receivedInputs ||= [];
    if (!stream.receivedInputs.some((input) => String(input.chatMessageId) === String(event.chatMessageId) && event.chatMessageId != null)) {
      stream.receivedInputs.push({ ...event, inputKind, runId, inputText: text });
    }
    if (inputKind === 'answer' && this._isCurrentStream(stream) && this.pendingQuestion?.questionId === event.questionId) {
      this.pendingQuestion = null;
      if (this.runState === 'waiting_for_user') this.runState = 'running';
    }
    return true;
  },

  async sendInput(message) {
    const stream = runtime(this).stream;
    const text = String(message || '').trim();
    if (!text || !stream?.runId || !this._isCurrentStream(stream) || this.sendingInput || this.cancelling || this.pendingQuestion) return false;
    const afterSeq = stream.lastSeq;
    const acceptedEvent = () => stream.receivedInputs?.find((input) => input.inputKind === 'steering' && input.inputText === text && input.seq > afterSeq);
    this.sendingInput = true;
    try {
      const response = await api.post(`/api/projects/${stream.projectId}/agent/runs/${encodeURIComponent(stream.runId)}/input`, { message: text });
      this._recordRunInput(response?.input || acceptedEvent() || { type: 'input', inputText: text, consumed: false }, stream);
      return true;
    } catch (e) {
      if (acceptedEvent()) return true;
      if (this._isCurrentStream(stream)) { this.lastError = e.message || '补充指令发送失败'; uiFor(this).error(this.lastError); }
      return false;
    } finally { if (runtime(this).stream === stream) this.sendingInput = false; }
  },

  async answerQuestion(answer) {
    const stream = runtime(this).stream;
    const question = this.pendingQuestion;
    const text = String(answer || '').trim();
    if (!text || !stream?.runId || !this._isCurrentStream(stream) || !question || this.sendingInput || this.cancelling) return false;
    const acceptedEvent = () => stream.receivedInputs?.find((input) => input.inputKind === 'answer' && input.questionId === question.questionId && input.inputText === text);
    this.sendingInput = true;
    try {
      const response = await api.post(`/api/projects/${stream.projectId}/agent/runs/${encodeURIComponent(stream.runId)}/answer`, { questionId: question.questionId, answer: text });
      this._recordRunInput(response?.answer || acceptedEvent() || { type: 'answer', questionId: question.questionId, question: question.question, inputText: text, consumed: true }, stream);
      return true;
    } catch (e) {
      if (acceptedEvent()) return true;
      if (this._isCurrentStream(stream)) { this.lastError = e.message || '回答发送失败'; uiFor(this).error(this.lastError); }
      return false;
    } finally { if (runtime(this).stream === stream) this.sendingInput = false; }
  },

  _pushTextStep(text) {
    if (!text) return;
    const last = this.liveSteps[this.liveSteps.length - 1];
    if (last && last.type === 'text') last.text += text;
    else this.liveSteps.push({ type: 'text', text });
  },

  _putResponseBlock(stream, type, blockIndex, text, replace = false) {
    stream.responseBlocks ||= new Map();
    const key = `${type}:${blockIndex}`;
    let step = stream.responseBlocks.get(key);
    if (!step || !this.liveSteps.includes(step)) {
      if (!text) return null;
      const later = [...stream.responseBlocks.values()]
        .filter((item) => item.blockIndex > blockIndex && this.liveSteps.includes(item))
        .sort((a, b) => a.blockIndex - b.blockIndex)[0];
      const at = later ? this.liveSteps.indexOf(later) : this.liveSteps.length;
      this.liveSteps.splice(at, 0, { type, text, blockIndex, ...(type === 'model_thinking' ? { source: 'provider' } : {}) });
      step = this.liveSteps[at];
      stream.responseBlocks.set(key, step);
    } else if (replace) step.text = text;
    else step.text += text;
    return step;
  },

  _onEvent(ev, stream = runtime(this).stream) {
    if (!this._isCurrentStream(stream) || !ev || typeof ev !== 'object') return;
    if (ev.runId) {
      if (stream.runId && String(ev.runId) !== stream.runId) return;
      if (!stream.runId) trackRun(this, ev.runId);
      stream.runId = String(ev.runId);
      stream.runObserved = true;
      this.activeRunId = stream.runId;
      if (stream.cancelRequested && !TERMINAL_RUN_STATES.has(ev.state)) this._requestCancellation(stream);
    }
    if (Number.isFinite(ev.seq)) {
      if (ev.seq <= stream.lastSeq) return;
      stream.lastSeq = ev.seq;
    }
    this.connectionLost = false;
    this.reconnecting = false;
    if (['run', 'done'].includes(ev.type) && Number.isSafeInteger(Number(ev.messageId)) && Number(ev.messageId) > 0) {
      this.activeMessageId = stream.messageId = Number(ev.messageId);
    }
    switch (ev.type) {
      case 'response_start':
        stream.responseStep = this.liveSteps.length;
        stream.responseTextStart = this.streamText.length;
        stream.newResponse = true;
        stream.thinkingStep = null;
        stream.responseBlocks = new Map();
        break;
      case 'response_reset':
        if (stream.responseStep != null) {
          this.liveSteps = this.liveSteps.filter((s, i) => i < stream.responseStep || !['text', 'model_thinking'].includes(s.type));
          this.streamText = this.streamText.slice(0, stream.responseTextStart || 0);
        }
        stream.newResponse = true;
        stream.thinkingStep = null;
        stream.responseBlocks = new Map();
        break;
      case 'run':
        this.runState = ev.state || this.runState;
        if (ev.state && ev.state !== 'waiting_for_user') this.pendingQuestion = null;
        if (TERMINAL_RUN_STATES.has(ev.state)) {
          stream.terminal = true;
          stream.terminalState = ev.state;
          stream.failed = ev.state === 'failed' || ev.state === 'interrupted';
          stream.cancelled = ev.state === 'cancelled';
          if (stream.failed && !this.lastError) this.lastError = ev.error || (ev.state === 'interrupted' ? '任务被中断，请核对已保存的结果。' : '任务执行失败，请查看过程记录。');
          this._finishStream(stream.chatId, { stream, contextUsage: ev.contextUsage }).catch(() => {});
        }
        break;
      case 'question':
        this.pendingQuestion = { questionId: ev.questionId, question: ev.question, options: ev.options || [] };
        this.runState = 'waiting_for_user';
        if (ev.questionId && !stream.notifiedQuestions.has(String(ev.questionId))) {
          stream.notifiedQuestions.add(String(ev.questionId));
          const fresh = !Number.isFinite(ev.seq) || ev.seq > stream.questionNotificationAfterSeq;
          if (fresh) {
            void notifyAgentQuestion({
              runId: stream.runId || stream.requestId,
              projectId: stream.projectId,
              questionId: ev.questionId,
              live: stream.notificationArmed,
            }).catch(() => {});
          }
        }
        break;
      case 'answer':
      case 'input':
        this._recordRunInput(ev, stream);
        break;
      case 'input_consumed': {
        stream.consumedInputs ||= new Set();
        for (const id of ev.inputIds || []) stream.consumedInputs.add(id);
        for (const message of this.messages) {
          if (message.runId === stream.runId && message.inputKind === 'steering' && stream.consumedInputs.has(message.inputId)) message.consumed = true;
        }
        this.messages = orderRunInputs(this.messages);
        break;
      }
      case 'workflow': {
        if (!isWorkflowGraph(ev.graph)) break;
        const existing = this.liveSteps.find((step) => step.type === 'workflow');
        if (existing) existing.graph = ev.graph;
        else this.liveSteps.push({ type: 'workflow', graph: ev.graph });
        break;
      }
      case 'activity':
        if (ev.source !== 'model' && typeof ev.draftPath === 'string' && ev.draftPath.startsWith('_workspace/')) {
          notifyWorkspaceMutation(this, stream, ev.draftPath);
        }
        if (ev.text) {
          this.liveSteps.push({
            type: 'activity',
            ...pickAgentMetadata(ev),
            ...pickDraftRecovery(ev),
            text: ev.text,
            phase: ev.phase || 'working',
            source: ev.source === 'model' ? 'model' : 'system',
            attempt: ev.attempt,
            maxAttempts: ev.maxAttempts,
          });
        }
        break;
      case 'agent_report': {
        if (!ev.agentExecutionId && !ev.agentId) break;
        const existing = this.liveSteps.find((step) => step.type === 'agent_report' &&
          (ev.agentExecutionId ? step.agentExecutionId === ev.agentExecutionId : !step.agentExecutionId && step.agentId === ev.agentId));
        const result = {
          type: 'agent_report',
          ...pickAgentMetadata(ev),
          report: ev.report,
          usage: ev.usage,
          toolCount: ev.toolCount,
          status: ev.status || ev.agentStatus,
          startedAt: ev.startedAt,
          finishedAt: ev.finishedAt,
          durationMs: ev.durationMs,
        };
        if (existing) Object.assign(existing, result);
        else this.liveSteps.push(result);
        break;
      }
      case 'model_thinking': {
        if (typeof ev.text !== 'string') break;
        const indexed = Number.isSafeInteger(ev.blockIndex) && ev.blockIndex >= 0;
        let step;
        if (indexed) step = this._putResponseBlock(stream, 'model_thinking', ev.blockIndex, ev.text, ev.replace === true);
        else {
          step = stream.thinkingStep == null ? null : this.liveSteps[stream.thinkingStep];
          if (step?.type !== 'model_thinking') {
            if (!ev.text) break;
            stream.thinkingStep = this.liveSteps.length;
            this.liveSteps.push({ type: 'model_thinking', text: ev.text, source: 'provider' });
            step = this.liveSteps[stream.thinkingStep];
          } else if (ev.replace) step.text = ev.text;
          else step.text += ev.text;
        }
        if (step && Number.isFinite(ev.startedAt) && ev.startedAt > 0) step.startedAt = ev.startedAt;
        if (step && Number.isFinite(ev.durationMs) && ev.durationMs >= 0) step.durationMs = ev.durationMs;
        break;
      }
      case 'token': {
        if (Number.isSafeInteger(ev.blockIndex) && ev.blockIndex >= 0 && typeof ev.text === 'string') {
          this._putResponseBlock(stream, 'text', ev.blockIndex, ev.text, ev.replace === true);
          this.streamText = this.liveSteps.filter((s) => s.type === 'text' && !s.system).map((s) => s.text).join('');
          stream.newResponse = false;
        } else {
          this.streamText += ev.text || '';
          if (stream.newResponse && ev.text) { this.liveSteps.push({ type: 'text', text: ev.text }); stream.newResponse = false; }
          else this._pushTextStep(ev.text || '');
        }
        break;
      }
      case 'stage':
        this.currentStage = {
          stage: ev.stage || 'executing',
          label: ev.label || '执行中',
          detail: ev.detail || '',
          startedAt: ev.startedAt || Date.now(),
          stages: Array.isArray(ev.stages) ? ev.stages : [],
        };
        break;
      case 'memory_updated':
        if (stream.projectId != null) this.loadMemories(stream.projectId).catch(() => {});
        break;
      case 'chat_title': {
        const title = String(ev.title || '').trim();
        const cid = ev.chatId ?? stream.chatId ?? this.activeChatId;
        if (!title || cid == null) break;
        const source = ev.titleSource || 'fallback';
        if (String(this.activeChatId) === String(cid)) {
          this.activeChatMeta = { ...(this.activeChatMeta || { id: cid }), title, titleSource: source };
        }
        const idx = this.chats.findIndex((item) => String(item.id) === String(cid));
        if (idx >= 0) {
          this.chats = this.chats.map((item, i) => (i === idx ? { ...item, title, titleSource: source } : item));
        }
        break;
      }
      case 'status':
        if (ev.text) this.liveSteps.push({ type: 'text', text: ev.text, system: true });
        break;
      case 'tool': {
        if (['end', 'error', 'cancelled'].includes(ev.status)) {
          const t = [...this.liveSteps]
            .reverse()
            .find((x) => x.type === 'tool' && (ev.toolCallId
              ? x.toolCallId === ev.toolCallId
              : x.name === ev.name && (x.agentExecutionId || '') === (ev.agentExecutionId || '') && (x.agentId || '') === (ev.agentId || '')) && x.status === 'start');
          if (workspaceMutationFromTool(ev, t)) notifyWorkspaceMutation(this, stream, ev.toolCallId);
          if (t) {
            t.status = ev.status;
            if (ev.detail != null) t.detail = ev.detail;
            if (ev.result != null) t.result = ev.result;
            if (ev.display != null) t.display = ev.display;
            if (ev.summary != null) t.summary = ev.summary;
            if (ev.input != null) t.input = ev.input;
            if (ev.ms != null) t.ms = ev.ms;
            Object.assign(t, pickAgentMetadata(ev));
            break;
          }
        }
        this.liveSteps.push({
          type: 'tool',
          name: ev.name || 'tool',
          toolCallId: ev.toolCallId,
          ...pickAgentMetadata(ev),
          status: ev.status || 'start',
          detail: ev.detail || '',
          ...(ev.result != null ? { result: ev.result } : {}),
          ...(ev.display ? { display: ev.display } : {}),
          summary: ev.summary || '',
          input: ev.input,
          ms: ev.ms,
        });
        break;
      }
      case 'changeset':
        if (ev.changeset) {
          stream.hasProjectChanges ||= ev.changeset.id != null && ev.changeset.status !== 'reverted';
          void editorFor(this).reconcileChangeset(ev.changeset).catch(() => {});
        }
        break;
      case 'error':
        stream.failed = true;
        this.lastError = ev.message || 'AI 服务出错';
        if (!stream.recoveredById) uiFor(this).error(this.lastError);
        break;
      case 'done':
        stream.terminal = true;
        if (TERMINAL_RUN_STATES.has(ev.state)) {
          stream.terminalState = ev.state;
          this.runState = ev.state;
          stream.failed = ev.state === 'failed' || ev.state === 'interrupted';
          stream.cancelled = ev.state === 'cancelled';
        }
        this._finishStream(stream.chatId, { stream, contextUsage: ev.contextUsage }).catch(() => {});
        break;
      default:
        break;
    }
  },

  async _finishStream(chatId, { reload = true, stream = runtime(this).stream, contextUsage } = {}) {
    if (!this._isCurrentStream(stream)) return;
    const text = this.streamText;
    const completed = stream.terminalState === 'completed' && !stream.failed && !stream.cancelled;
    const runId = stream.runId || stream.requestId;
    if (runId) runtime(this).context?.settleRun?.(runId, completed && !stream.hasProjectChanges);
    if (completed) {
      void notifyAgentCompletion({ runId, projectId: stream.projectId, state: stream.terminalState, live: stream.notificationArmed }).catch(() => {});
    }
    if (text || this.liveSteps.length) {
      if (stream.recoveredById) this.messages = this.messages.filter((m) => m.role !== 'assistant' || m.runId !== runId);
      this.messages.push({
        id: this.activeMessageId || `local-a-${Date.now()}`,
        role: 'assistant',
        runId: stream.runId,
        runState: stream.terminalState || (stream.cancelled ? 'cancelled' : stream.failed ? 'failed' : 'completed'),
        content: text,
        steps: this.liveSteps.map((s) => (s.type === 'tool' && s.status === 'start'
          ? { ...s, status: stream.cancelled ? 'cancelled' : stream.failed ? 'error' : 'end', detail: stream.cancelled ? '已停止' : stream.failed ? '任务中断，步骤未完成' : (s.detail || '本轮已结束') }
          : ({ ...s }))),
        createdAt: new Date().toISOString(),
      });
    }
    this.messages = orderRunInputs(this.messages);
    this.streamText = '';
    this.liveSteps = [];
    this.streamStartedAt = null;
    this.currentStage = null;
    this.streaming = false;
    if (completed && chatId === this.activeChatId && contextUsage?.runId === runId) this._recordContextUsage(contextUsage);
    stream.finished = true;
    this.pendingQuestion = null;
    this.activeRunId = null;
    this.cancelling = false;
    this.sendingInput = false;
    this.connectionLost = false;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    runtime(this).stream = null;
    if ((stream.runObserved || stream.runId || stream.terminal) && stream.projectId != null) {
      const editor = editorFor(this);
      if (String(editor.projectId) === String(stream.projectId)) void editor.reconcileChangeset().catch(() => {});
    }
    if (reload && (!stream.failed || stream.terminal) && stream.projectId != null) {
      try {
        const finalError = this.lastError;
        await this.loadChat(stream.projectId, {
          ...(scopedChatIdFor(this, stream.chatId) != null ? { chatId: stream.chatId } : {}),
          noStore: true,
          restoreRun: false,
        });
        if (this.projectId === stream.projectId && !this.streaming && finalError) this.lastError = finalError;
        if (completed && this.projectId === stream.projectId && !this.streaming && this.messages.length >= 2) {
          const meta = this.activeChatMeta;
          const needsTitle = meta && (meta.titleSource === 'fallback' || (!meta.title && meta.titleSource !== 'manual'));
          if (needsTitle) void this.autoNameChat(meta.id ?? stream.chatId).catch(() => {});
        }
      } catch { /* 保留本地消息 */ }
    }
  },

  async _requestCancellation(stream) {
    if (!this._isCurrentStream(stream) || stream.cancelRequest) return stream?.cancelRequest;
    const runId = stream.runId || stream.requestId;
    if (!runId) return;
    const observedAtRequest = stream.runObserved;
    let retryAfterRegistration = false;
    stream.cancelRequest = (async () => {
      try {
        const result = await api.post(`/api/projects/${stream.projectId}/agent/runs/${encodeURIComponent(runId)}/cancel`, {});
        if (!this._isCurrentStream(stream)) return;
        if (result.run && TERMINAL_RUN_STATES.has(result.run.state)) this._onEvent({ ...result.run, type: 'run', runId }, stream);
        else if (this.connectionLost) this.reconnectRun();
      } catch (e) {
        if (!this._isCurrentStream(stream)) return;
        if (e?.status === 404 && !observedAtRequest) {
          retryAfterRegistration = stream.runObserved;
          if (this.connectionLost) this.reconnectRun();
          return;
        }
        stream.cancelRequested = false;
        this.cancelling = false;
        this.lastError = e.message || '停止失败，请重试';
        uiFor(this).error(this.lastError);
      }
    })();
    try { await stream.cancelRequest; } finally {
      stream.cancelRequest = null;
      if (retryAfterRegistration && stream.cancelRequested) this._requestCancellation(stream);
    }
  },

  async cancelStream() {
    const stream = runtime(this).stream;
    if (!this._isCurrentStream(stream)) return;
    stream.cancelRequested = true;
    this.cancelling = true;
    this.runState = 'cancelling';
    return this._requestCancellation(stream);
  },

  async sendMessage(projectId, text, { currentFile, currentContent, manuscriptFocus, selection, attachments, reviewId, recoverFrom } = {}) {
    const ui = uiFor(this);
    const msg = String(text ?? '').trim();
    const hasAtts = !!(attachments?.images?.length || attachments?.files?.length);
    if ((!msg && !hasAtts) || this.streaming || this.resetting || this.compacting) return false;
    const preparation = prepareRunModel(this, projectId);
    if (!preparation) return false;
    if (preparation.loading) await preparation.loading;
    const model = preparation.takeModel();
    if (!model) return false;
    let stream;
    let optimisticId = null;
    try {
      const attNames = hasAtts
        ? [...(attachments.images || []).map((i) => i.name), ...(attachments.files || []).map((f) => f.name)]
        : [];
      optimisticId = `local-u-${Date.now()}`;
      this.messages.push({
        id: optimisticId,
        role: 'user',
        content: attNames.length ? `${msg}\n\n[附件：${attNames.join('、')}]` : msg,
        createdAt: new Date().toISOString(),
      });
      stream = this._beginStream({ requestId: createRequestId(), session: preparation.session });
      const body = { requestId: stream.requestId, message: msg || '请查看我刚上传的附件。', ...model };
      const scopedChatId = scopedChatIdFor(this);
      if (scopedChatId != null) body.chatId = scopedChatId;
      if (currentFile) body.currentFile = currentFile;
      if (reviewId != null) body.reviewId = reviewId;
      if (recoverFrom != null) body.recoverFrom = recoverFrom;
      if (manuscriptFocus) body.manuscriptFocus = manuscriptFocus;
      if (currentContent != null) body.currentContent = truncateContext(currentContent, CONTEXT_MAX);
      if (selection && selection.text) body.selection = selection;
      if (attachments?.images?.length) body.images = attachments.images;
      if (attachments?.files?.length) body.files = attachments.files;
      await ssePost(`/api/projects/${projectId}/agent/chat`, body, (ev) => this._onEvent(ev, stream), {
        signal: stream.controller.signal,
      });
      if (this._isCurrentStream(stream) && (stream.runId || stream.requestId)) await this._watchRun(stream, { initial: true });
      else await this._finishStream(stream.chatId, { stream });
      return !!stream.finished && !stream.failed && !stream.cancelled && this.projectId === stream.projectId &&
        runtime(this).projectVersion === stream.projectVersion;
    } catch (e) {
      if (!this._isCurrentStream(stream)) return false;
      if (e?.name !== 'AbortError' && !e?.status) {
        await this._watchRun(stream, { initial: true });
        return !!stream.finished && !stream.failed && !stream.cancelled && this.projectId === stream.projectId &&
          runtime(this).projectVersion === stream.projectVersion;
      }
      if (optimisticId && !stream.runObserved) {
        this.messages = this.messages.filter((m) => m.id !== optimisticId);
      }
      if (e?.name !== 'AbortError') {
        this.lastError = e.message || '发送失败';
        ui.error(this.lastError);
      }
      await this._finishStream(stream.chatId, { reload: false, stream });
      return false;
    }
  },

  async runSelectionAction(projectId, action, { file, start, end, selectionText } = {}) {
    const ui = uiFor(this);
    if (this.streaming || this.resetting || this.compacting) return false;
    const preparation = prepareRunModel(this, projectId);
    if (!preparation) return false;
    if (preparation.loading) await preparation.loading;
    const saving = preparation.current() && !preparation.failed && file && pendingProjectEdits(projectId, undefined, file);
    if (saving) {
      try { await saving; }
      catch (error) {
        if (!preparation.release()) return false;
        this.lastError = error.message;
        ui.error(this.lastError);
        throw error;
      }
    }
    const model = preparation.takeModel();
    if (!model) return false;
    const stream = this._beginStream({ requestId: createRequestId(), session: preparation.session });
    try {
      const body = { requestId: stream.requestId, action, file, start, end, ...model };
      const scopedChatId = scopedChatIdFor(this);
      if (scopedChatId != null) body.chatId = scopedChatId;
      if (typeof selectionText === 'string') body.selectionText = selectionText;
      await ssePost(
        `/api/projects/${projectId}/agent/selection-action`,
        body,
        (ev) => this._onEvent(ev, stream),
        { signal: stream.controller.signal },
      );
      if (!this._isCurrentStream(stream) && !stream.finished) return false;
      if (this._isCurrentStream(stream) && (stream.runId || stream.requestId)) await this._watchRun(stream, { initial: true });
      else await this._finishStream(stream.chatId, { stream });
      return !!stream.finished && !stream.failed && !stream.cancelled && this.projectId === stream.projectId &&
        runtime(this).projectVersion === stream.projectVersion;
    } catch (e) {
      if (!this._isCurrentStream(stream)) return false;
      if (e?.name !== 'AbortError' && !e?.status) {
        await this._watchRun(stream, { initial: true });
        return !!stream.finished && !stream.failed && !stream.cancelled;
      }
      await this._finishStream(stream.chatId, { reload: false, stream });
      if (e?.name === 'AbortError') return false;
      this.lastError = e.message || 'AI 处理失败';
      ui.error(this.lastError);
      throw e;
    }
  },
};
