import { defineStore } from 'pinia';
import { useProjectContext } from '../lib/projectContext.js';
import { modelReasoningLevels, modelReasoningEffort, reasoningLevelLabel } from '../lib/settings.js';
import { readProjectPreferences } from '../lib/agentProjectPreferences.js';
import {
  bindAgentContext,
  isCurrentSession,
  matchesContextModel,
  preferenceKeyFor,
  runtime,
} from './agent/runtime.js';
import { settingsActions } from './agent/settingsActions.js';
import { sessionActions } from './agent/sessionActions.js';
import { streamActions } from './agent/streamActions.js';

export { bindAgentContext };

const agentOptions = {
  state: () => ({
    settings: null,
    sessionSelections: { modelId: '', reasoning: {} },
    projectId: null,
    activeChatId: null,
    activeChatMeta: null,
    chats: [],
    explicitChatSelection: false,
    hasSummary: false,
    chatSwitching: false,
    memories: [],
    memoryCategories: [],
    memoryCount: 0,
    memoriesLoading: false,
    messages: [],
    contextUsage: null,
    compacting: false,
    streaming: false,
    currentStage: null,
    streamText: '',
    liveSteps: [],
    streamStartedAt: null,
    skills: [],
    mcpTools: null,
    lastError: '',
    activeRunId: null,
    activeMessageId: null,
    runState: 'idle',
    pendingQuestion: null,
    reconnectAttempt: 0,
    reconnecting: false,
    connectionLost: false,
    sendingInput: false,
    cancelling: false,
    resetting: false,
  }),
  getters: {
    accountSettings() {
      const account = runtime(this).settingsAccount;
      return this.settings && (!account || isCurrentSession(this, account)) ? this.settings : null;
    },
    availableModels() {
      const settings = this.accountSettings;
      if (!settings) return [];
      if (settings.models?.length) return settings.models.filter((model) => model.enabled !== false && model.hasKey && model.model);
      return settings.model && settings.hasKey ? [{ id: settings.activeModelId || 'legacy', model: settings.model }] : [];
    },
    modelOptions() {
      return this.availableModels.map((model) => ({ id: model.id, label: model.name || model.model }));
    },
    projectSelections() {
      const key = preferenceKeyFor(this);
      return key ? readProjectPreferences(this._p, key) : this.sessionSelections;
    },
    activeModelConfig() {
      if (!this.availableModels.length) return null;
      const preferred = this.projectSelections?.modelId;
      return this.availableModels.find((model) => model.id === preferred) ||
        this.availableModels.find((model) => model.id === this.accountSettings.activeModelId) ||
        this.availableModels[0];
    },
    modelReady() { return !!this.activeModelConfig; },
    activeModelId() { return this.activeModelConfig?.id || ''; },
    contextModel() { return this.activeModelConfig; },
    currentContextUsage() {
      return matchesContextModel(this.contextUsage, this.contextModel) ? this.contextUsage : null;
    },
    compactContextDisabledReason() {
      if (this.streaming) return '任务运行中会按需自动压缩，结束后可手动压缩。';
      if (this.resetting) return '会话正在清空。';
      if (this.activeChatId == null || !this.messages.length) return '有对话后可手动压缩。';
      if (!this.modelReady) return '选择可用模型后可手动压缩。';
      return '';
    },
    canCompactContext() {
      return !this.compacting && !this.compactContextDisabledReason;
    },
    reasoningOptions() {
      return modelReasoningLevels(this.activeModelConfig).map((value) => ({ value, label: reasoningLevelLabel(value) }));
    },
    activeReasoningEffort() {
      const model = this.activeModelConfig;
      if (!model) return '';
      const selected = this.projectSelections?.reasoning[model.id];
      return modelReasoningLevels(model).includes(selected) ? selected : modelReasoningEffort(model);
    },
  },
  actions: {
    ...settingsActions,
    ...sessionActions,
    ...streamActions,
  },
};

const useDefaultAgentStore = defineStore('agent', agentOptions);
const projectAgentDefinitions = new Map();

export function createProjectAgentStore(key, pinia) {
  const id = `agent.project.${String(key)}`;
  if (!projectAgentDefinitions.has(id)) projectAgentDefinitions.set(id, defineStore(id, agentOptions));
  const store = projectAgentDefinitions.get(id)(pinia);
  store.setProject(key);
  return store;
}

export function useAgentStore(pinia, hot) {
  const project = !pinia && !hot ? useProjectContext() : null;
  return project?.agent || useDefaultAgentStore(pinia, hot);
}
useAgentStore.$id = useDefaultAgentStore.$id;
