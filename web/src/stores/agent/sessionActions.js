import { api } from '../../api.js';
import { validAgentAccount } from '../../lib/agentProjectPreferences.js';
import { parseToolCalls } from '../../lib/agentUtils.js';
import { orderRunInputs } from '../../lib/agentRunInputs.js';
import {
  ACCOUNT_CHANGED,
  TERMINAL_RUN_STATES,
  contextSelection,
  editorFor,
  isCurrentSession,
  matchesContextModel,
  modelParameters,
  readRememberedChatId,
  rememberChatId,
  runSession,
  runtime,
  sameSession,
  scopedChatIdFor,
  sessionFor,
  trackRun,
  uiFor,
  validContextUsage,
} from './runtime.js';

/** 会话历史、单项目多会话、项目级结构化记忆与上下文压缩 actions。 */
export const sessionActions = {
  _shapeMessages(rows) {
    return orderRunInputs((rows || []).map((m) => ({
      ...m,
      toolCalls: parseToolCalls(m.toolCalls),
      steps: Array.isArray(m.steps) ? m.steps : [],
    })));
  },

  _recordContextUsage(usage) {
    const snapshot = validContextUsage(usage);
    if (!snapshot || (this.settings && !matchesContextModel(snapshot, this.contextModel))) return;
    const previous = this.contextUsage;
    const sameModel = previous?.modelId === snapshot.modelId && previous.modelKey === snapshot.modelKey &&
      previous.maxTokens === snapshot.maxTokens;
    if (sameModel && snapshot.updatedAt <= previous.updatedAt) return;
    this.contextUsage = snapshot;
  },

  async refreshContextUsage() {
    const { projectId, activeChatId: chatId, contextModel: model } = this;
    if (projectId == null || chatId == null || !model || this.streaming || this.resetting || this.compacting) return;
    const state = runtime(this);
    const selection = contextSelection(model);
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) return;
    const chatRequest = state.chatRequest;
    const usageAtRequest = this.contextUsage;
    const pending = state.contextLoad;
    if (pending && pending.selection === selection && pending.chatRequest === chatRequest && sameSession(pending.session, session)) {
      return pending.promise;
    }
    const load = { selection, chatRequest, session };
    state.contextLoad = load;
    load.promise = (async () => {
      const params = new URLSearchParams({ modelId: model.id });
      const scopedChatId = scopedChatIdFor(this, chatId);
      if (scopedChatId != null) params.set('chatId', String(scopedChatId));
      const result = await api.get(`/api/projects/${projectId}/agent/context?${params.toString()}`, { cache: 'no-store' });
      if (state.contextLoad !== load || state.chatRequest !== chatRequest || !isCurrentSession(this, session) ||
          this.projectId !== projectId || this.activeChatId !== chatId || contextSelection(this.contextModel) !== selection ||
          String(result.chatId) !== String(chatId)) return;
      if (typeof result.hasSummary === 'boolean') this.hasSummary = result.hasSummary;
      if (result.contextUsage === null && this.contextUsage === usageAtRequest) this.contextUsage = null;
      this._recordContextUsage(result.contextUsage);
    })().finally(() => { if (state.contextLoad === load) state.contextLoad = null; });
    return load.promise;
  },

  setProject(projectId) {
    const id = projectId == null ? null : String(projectId);
    if (this.projectId === id) return;
    this.clearLocal();
    this.projectId = id;
    this.syncProjectPreferences();
  },

  async restoreActiveRun(projectId, { strictRestore = false } = {}) {
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) {
      if (strictRestore) throw new Error(ACCOUNT_CHANGED);
      return this.messages;
    }
    this.setProject(projectId);
    if (!this.projectId || this.streaming || this.resetting || this.compacting) return this.messages;
    const state = runtime(this);
    const id = this.projectId;
    let pending = state.activeProbe;
    if (!pending || pending.id !== id || pending.projectVersion !== state.projectVersion ||
        pending.chatRequest !== state.chatRequest || !sameSession(pending.session, session)) {
      pending = { id, projectVersion: state.projectVersion, chatRequest: state.chatRequest, session };
      state.activeProbe = pending;
      this.lastError = '';
      pending.promise = (async () => {
        try {
          const remembered = scopedChatIdFor(this) ?? readRememberedChatId(id);
          const activeQuery = remembered ? `?chatId=${encodeURIComponent(remembered)}` : '';
          let active;
          try {
            active = await api.get(`/api/projects/${id}/agent/runs/active${activeQuery}`, { cache: 'no-store' });
          } catch (err) {
            if (err?.status === 404 && remembered) {
              rememberChatId(id, null);
              active = await api.get(`/api/projects/${id}/agent/runs/active`, { cache: 'no-store' });
            } else throw err;
          }
          if (!active || !Object.hasOwn(active, 'run') || (active.run !== null &&
              (!active.run || typeof active.run !== 'object' || !(active.run.runId || active.run.id) || typeof active.run.state !== 'string'))) {
            throw new Error('智能体任务状态响应无效');
          }
          if (!isCurrentSession(this, session) || this.projectId !== id || state.projectVersion !== pending.projectVersion ||
              state.chatRequest !== pending.chatRequest || this.streaming || this.resetting || this.compacting) return {};
          const run = active.run;
          if (run && !TERMINAL_RUN_STATES.has(run.state)) trackRun(this, run.runId || run.id);
          if ((run && !TERMINAL_RUN_STATES.has(run.state)) || state.context?.trackedRunId?.()) {
            const loading = this.loadChat(id, { noStore: true, strictRestore: true });
            pending.chatRequest = state.chatRequest;
            await loading;
          }
          return {};
        } catch (restoreError) { return { restoreError }; }
      })().finally(() => { if (state.activeProbe === pending) state.activeProbe = null; });
    }
    const result = await pending.promise;
    if (result.restoreError && isCurrentSession(this, session) && this.projectId === id && state.projectVersion === pending.projectVersion &&
        state.chatRequest === pending.chatRequest) {
      if (strictRestore) throw result.restoreError;
      this.lastError = '智能体任务状态读取失败，请打开面板重试';
    }
    return this.messages;
  },

  async loadChat(projectId, { chatId = undefined, noStore = false, restoreRun = true, strictRestore = false } = {}) {
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) {
      if (strictRestore) throw new Error(ACCOUNT_CHANGED);
      return this.messages;
    }
    this.setProject(projectId);
    if ((this.streaming && (chatId == null || String(chatId) === String(this.activeChatId))) || this.resetting || this.compacting) {
      return this.messages;
    }
    const state = runtime(this);
    const id = this.projectId;
    const requestedChatId = chatId !== undefined ? chatId : (scopedChatIdFor(this) ?? readRememberedChatId(id));
    const key = `${restoreRun ? 'restore' : 'history'}:${requestedChatId ?? 'latest'}`;
    let pending = state.chatLoads.get(key);
    if (!pending || pending.id !== id || pending.request !== state.chatRequest || !sameSession(pending.session, session)) {
      const request = ++state.chatRequest;
      pending = { id, request, session };
      state.chatLoads.set(key, pending);
      if (restoreRun) this.lastError = '';
      const model = this.contextModel;
      const selection = contextSelection(model);
      const buildQuery = (cid) => {
        const qs = new URLSearchParams();
        if (model) qs.set('modelId', model.id);
        if (cid != null) qs.set('chatId', String(cid));
        const s = qs.toString();
        return s ? `?${s}` : '';
      };
      const usageAtRequest = this.contextUsage;
      const isCurrent = () => request === state.chatRequest && this.projectId === id && isCurrentSession(this, session);
      pending.promise = (async () => {
        let r;
        try {
          r = await api.get(`/api/projects/${id}/chat${buildQuery(requestedChatId)}`, noStore ? { cache: 'no-store' } : undefined);
        } catch (err) {
          if (err?.status === 404 && requestedChatId != null && chatId === undefined) {
            rememberChatId(id, null);
            r = await api.get(`/api/projects/${id}/chat${buildQuery(null)}`, noStore ? { cache: 'no-store' } : undefined);
          } else throw err;
        }
        if (!isCurrent()) return {};
        if (this.activeChatId != null && String(this.activeChatId) !== String(r.chatId)) this.contextUsage = null;
        this.activeChatId = r.chatId;
        if (Array.isArray(r.chats)) this.chats = r.chats;
        if (this.chats.length > 1 || this.explicitChatSelection) rememberChatId(id, r.chatId);
        else rememberChatId(id, null);
        this.activeChatMeta = r.chat || this.chats.find((item) => item.id === r.chatId) || null;
        this.hasSummary = Boolean(r.hasSummary ?? this.activeChatMeta?.hasSummary);
        if (typeof r.memoryCount === 'number') this.memoryCount = r.memoryCount;
        this.messages = this._shapeMessages(r.messages);
        if (r.contextUsage === null && Array.isArray(r.messages) && !r.messages.length && this.contextUsage === usageAtRequest) {
          this.contextUsage = null;
        }
        this._recordContextUsage(r.contextUsage);
        if (this.messages.length && !this.currentContextUsage && contextSelection(this.contextModel) !== selection) {
          this.refreshContextUsage().catch(() => {});
        }
        if (restoreRun) {
          try {
            const scopedActiveChatId = scopedChatIdFor(this, r.chatId);
            const activeQs = scopedActiveChatId != null ? `?chatId=${encodeURIComponent(scopedActiveChatId)}` : '';
            const active = await api.get(`/api/projects/${id}/agent/runs/active${activeQs}`, { cache: 'no-store' });
            if (!isCurrent() || this.streaming) return {};
            const run = active.run && !TERMINAL_RUN_STATES.has(active.run.state) ? active.run : null;
            const trackedRunId = state.context?.trackedRunId?.();
            if (run || (trackedRunId && (!this.chats.length || this.chats.length === 1))) {
              if (run?.messageId) this.messages = this.messages.filter((m) => m.id !== run.messageId);
              const stream = this._beginStream({ session });
              if (run) this._adoptRun(run, stream);
              else {
                stream.runId = this.activeRunId = trackedRunId;
                stream.recoveredById = true;
                stream.questionNotificationAfterSeq = Infinity;
              }
              this._watchRun(stream).catch(() => {});
            }
          } catch (restoreError) { return { restoreError }; }
        }
        return {};
      })().finally(() => {
        if (state.chatLoads.get(key) === pending) state.chatLoads.delete(key);
      });
    }
    const result = await pending.promise;
    if (strictRestore && result.restoreError && pending.request === state.chatRequest && this.projectId === id && isCurrentSession(this, session)) {
      throw result.restoreError;
    }
    return this.messages;
  },

  async loadChats(projectId = this.projectId) {
    const id = projectId ?? this.projectId;
    if (!id) return [];
    const r = await api.get(`/api/projects/${id}/chats`, { cache: 'no-store' });
    if (String(this.projectId) === String(id)) {
      this.chats = r.chats || [];
      if (this.activeChatId != null) {
        this.activeChatMeta = this.chats.find((item) => item.id === this.activeChatId) || this.activeChatMeta;
      }
    }
    return r.chats || [];
  },

  _detachActiveStream() {
    const state = runtime(this);
    const stream = state.stream;
    state.stream = null;
    stream?.controller.abort();
    this.streaming = false;
    this.streamText = '';
    this.liveSteps = [];
    this.streamStartedAt = null;
    this.currentStage = null;
    this.activeRunId = null;
    this.activeMessageId = null;
    this.runState = 'idle';
    this.pendingQuestion = null;
    this.connectionLost = false;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    this.cancelling = false;
    this.sendingInput = false;
  },

  async createNewChat(projectId = this.projectId, title = '') {
    const id = projectId ?? this.projectId;
    if (!id || this.compacting || this.resetting) return null;
    const session = runSession(this);
    if (!session) return null;
    this.setProject(id);
    if (this.streaming) this._detachActiveStream();
    this.chatSwitching = true;
    this.explicitChatSelection = true;
    try {
      const r = await api.post(`/api/projects/${id}/chats`, { title });
      if (this.projectId !== String(id) || !isCurrentSession(this, session)) return null;
      this.chats = r.chats || this.chats;
      this.activeChatId = r.chatId;
      this.activeChatMeta = r.chat || null;
      this.explicitChatSelection = true;
      rememberChatId(id, r.chatId);
      this.messages = [];
      this.contextUsage = null;
      this.hasSummary = false;
      this.liveSteps = [];
      this.streamText = '';
      this.lastError = '';
      this.currentStage = null;
      uiFor(this).toast('已新建对话');
      return r.chat;
    } catch (e) {
      uiFor(this).error(e.message || '新建对话失败');
      return null;
    } finally {
      this.chatSwitching = false;
    }
  },

  async switchChat(chatId) {
    const id = this.projectId;
    const targetId = Number(chatId);
    if (!id || !Number.isSafeInteger(targetId) || targetId <= 0 || this.compacting || this.resetting) return false;
    if (String(this.activeChatId) === String(targetId)) return true;
    if (this.streaming) this._detachActiveStream();
    this.chatSwitching = true;
    this.explicitChatSelection = true;
    try {
      this.messages = [];
      this.contextUsage = null;
      this.hasSummary = false;
      this.lastError = '';
      await this.loadChat(id, { chatId: targetId, noStore: true, restoreRun: true });
      return true;
    } catch (e) {
      uiFor(this).error(e.message || '切换会话失败');
      return false;
    } finally {
      this.chatSwitching = false;
    }
  },

  async renameChat(chatId, title) {
    const id = this.projectId;
    if (!id || chatId == null) return null;
    const r = await api.patch(`/api/projects/${id}/chats/${encodeURIComponent(chatId)}`, { title });
    if (String(this.projectId) === String(id)) {
      if (Array.isArray(r.chats)) this.chats = r.chats;
      if (String(this.activeChatId) === String(chatId) && r.chat) this.activeChatMeta = r.chat;
    }
    return r.chat;
  },

  async autoNameChat(chatId = this.activeChatId, { force = false } = {}) {
    const id = this.projectId;
    if (!id || chatId == null || editorFor(this).readOnly) return null;
    const modelId = this.contextModel?.id || undefined;
    const currentFile = editorFor(this).activeFile || '';
    const r = await api.post(`/api/projects/${id}/chats/${encodeURIComponent(chatId)}/auto-title`, {
      ...(modelId ? { modelId } : {}),
      ...(currentFile ? { currentFile } : {}),
      ...(force ? { force: true } : {}),
    });
    if (String(this.projectId) === String(id)) {
      if (Array.isArray(r.chats)) this.chats = r.chats;
      if (String(this.activeChatId) === String(chatId) && r.chat) this.activeChatMeta = r.chat;
    }
    return r.chat || null;
  },

  async togglePinChat(chatId) {
    const id = this.projectId;
    if (!id || chatId == null) return null;
    const target = this.chats.find((item) => String(item.id) === String(chatId));
    const r = await api.patch(`/api/projects/${id}/chats/${encodeURIComponent(chatId)}`, { pinned: !(target?.pinned) });
    if (String(this.projectId) === String(id)) {
      if (Array.isArray(r.chats)) this.chats = r.chats;
      if (String(this.activeChatId) === String(chatId) && r.chat) this.activeChatMeta = r.chat;
    }
    return r.chat;
  },

  async deleteChat(chatId) {
    const id = this.projectId;
    if (!id || chatId == null || this.compacting || this.resetting) return false;
    const deletingActive = String(this.activeChatId) === String(chatId);
    if (deletingActive && this.streaming) this._detachActiveStream();
    try {
      const r = await api.del(`/api/projects/${id}/chats/${encodeURIComponent(chatId)}`);
      if (String(this.projectId) !== String(id)) return false;
      this.chats = r.chats || [];
      if (deletingActive) {
        this.activeChatId = null;
        this.activeChatMeta = null;
        this.messages = [];
        this.contextUsage = null;
        this.hasSummary = false;
        rememberChatId(id, null);
        const next = this.chats[0];
        await this.loadChat(id, { chatId: next?.id, noStore: true, restoreRun: true });
      }
      uiFor(this).toast('会话已删除');
      return true;
    } catch (e) {
      uiFor(this).error(e.message || '删除会话失败');
      return false;
    }
  },

  async loadMemories(projectId = this.projectId, { category = '', q = '' } = {}) {
    const id = projectId ?? this.projectId;
    if (!id) return [];
    this.memoriesLoading = true;
    try {
      const qs = new URLSearchParams();
      if (category && category !== 'all') qs.set('category', category);
      if (q) qs.set('q', q);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const r = await api.get(`/api/projects/${id}/memories${suffix}`, { cache: 'no-store' });
      if (String(this.projectId) === String(id)) {
        this.memories = r.memories || [];
        if (Array.isArray(r.categories) && r.categories.length) this.memoryCategories = r.categories;
        if (!category && !q) this.memoryCount = this.memories.length;
      }
      return r.memories || [];
    } finally {
      if (String(this.projectId) === String(id)) this.memoriesLoading = false;
    }
  },

  async createMemory(payload) {
    const id = this.projectId;
    if (!id) return null;
    const r = await api.post(`/api/projects/${id}/memories`, payload);
    if (String(this.projectId) === String(id)) {
      await this.loadMemories(id).catch(() => {});
      if (typeof r.count === 'number') this.memoryCount = r.count;
    }
    return r.memory;
  },

  async updateMemory(memoryId, patch) {
    const id = this.projectId;
    if (!id || !memoryId) return null;
    const r = await api.patch(`/api/projects/${id}/memories/${encodeURIComponent(memoryId)}`, patch);
    if (String(this.projectId) === String(id)) await this.loadMemories(id).catch(() => {});
    return r.memory;
  },

  async deleteMemory(memoryId) {
    const id = this.projectId;
    if (!id || !memoryId) return false;
    const r = await api.del(`/api/projects/${id}/memories/${encodeURIComponent(memoryId)}`);
    if (String(this.projectId) === String(id)) {
      this.memories = this.memories.filter((item) => String(item.id) !== String(memoryId));
      this.memoryCount = typeof r.count === 'number' ? r.count : this.memories.length;
    }
    return true;
  },

  async compactContext() {
    const id = this.projectId;
    if (!id || !this.canCompactContext || editorFor(this).readOnly) return false;
    const session = runSession(this);
    if (!session || (session.token && !validAgentAccount(session.userId))) return false;
    const model = modelParameters(this);
    const state = runtime(this);
    const version = state.projectVersion;
    const currentProject = () => this.projectId === id && state.projectVersion === version;
    ++state.chatRequest;
    this.compacting = true;
    try {
      const scopedChatId = scopedChatIdFor(this);
      const result = await api.post(`/api/projects/${id}/agent/context/compact`, {
        ...model,
        ...(scopedChatId != null ? { chatId: scopedChatId } : {}),
      });
      if (!currentProject() || !isCurrentSession(this, session)) return false;
      if (typeof result.hasSummary === 'boolean') this.hasSummary = result.hasSummary;
      this._recordContextUsage(result.contextUsage);
      if (result.compressed) uiFor(this).toast('上下文已压缩');
      else uiFor(this).toast('没有可进一步精简的较早对话，已保留现有上下文');
      return !!result.compressed;
    } catch (error) {
      if (currentProject() && isCurrentSession(this, session)) uiFor(this).error(error.message || '压缩上下文失败');
      return false;
    } finally {
      if (currentProject()) this.compacting = false;
    }
  },

  async resetChat() {
    const pid = editorFor(this).projectId;
    if (!pid || this.resetting || this.streaming || this.compacting) return;
    const session = runSession(this);
    if (!session) return;
    this.setProject(pid);
    const state = runtime(this);
    state.runPreparation = null;
    const request = ++state.resetRequest;
    ++state.chatRequest;
    this.resetting = true;
    try {
      const scopedChatId = scopedChatIdFor(this);
      const qs = scopedChatId != null ? `?chatId=${encodeURIComponent(scopedChatId)}` : '';
      const res = await api.del(`/api/projects/${pid}/chat${qs}`);
      if (request !== state.resetRequest || this.projectId !== String(pid) || !isCurrentSession(this, session)) return;
      this.messages = [];
      this.contextUsage = null;
      this.hasSummary = false;
      this.liveSteps = [];
      this.streamText = '';
      this.lastError = '';
      this.currentStage = null;
      if (Array.isArray(res?.chats)) {
        this.chats = res.chats;
        if (this.activeChatId != null) {
          this.activeChatMeta = this.chats.find((item) => String(item.id) === String(this.activeChatId)) || this.activeChatMeta;
        }
      }
      uiFor(this).toast('会话已清空，可重新开始');
    } catch (e) {
      if (request === state.resetRequest && this.projectId === String(pid) && isCurrentSession(this, session)) {
        uiFor(this).error(e.message || '清空会话失败');
      }
    } finally {
      if (request === state.resetRequest) this.resetting = false;
    }
  },

  clearLocal() {
    const state = runtime(this);
    const stream = state.stream;
    state.stream = null;
    ++state.chatRequest;
    state.chatLoads.clear();
    state.contextLoad = null;
    state.runPreparation = null;
    ++state.resetRequest;
    ++state.projectVersion;
    stream?.controller.abort();
    this.projectId = null;
    this.sessionSelections = { modelId: '', reasoning: {} };
    this.streaming = false;
    this.streamStartedAt = null;
    this.currentStage = null;
    this.resetting = false;
    this.messages = [];
    this.contextUsage = null;
    this.hasSummary = false;
    this.chats = [];
    this.activeChatMeta = null;
    this.explicitChatSelection = false;
    this.chatSwitching = false;
    this.memories = [];
    this.memoryCount = 0;
    this.memoriesLoading = false;
    this.compacting = false;
    this.liveSteps = [];
    this.streamText = '';
    this.lastError = '';
    this.activeChatId = null;
    this.activeRunId = null;
    this.activeMessageId = null;
    this.runState = 'idle';
    this.pendingQuestion = null;
    this.connectionLost = false;
    this.reconnectAttempt = 0;
    this.reconnecting = false;
    this.sendingInput = false;
    this.cancelling = false;
  },
};
