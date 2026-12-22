import { api } from '../../api.js';
import { modelReasoningLevels } from '../../lib/settings.js';
import { legacyReasoningPreferences } from '../../lib/agentReasoningPreferences.js';
import { readProjectPreferences, saveProjectPreferences } from '../../lib/agentProjectPreferences.js';
import { getCompletionSoundRevision, syncCompletionSoundPreference } from '../../lib/agentCompletionSound.js';
import {
  ACCOUNT_CHANGED,
  isCurrentSession,
  preferenceKeyFor,
  runtime,
  saveSelections,
  sessionFor,
} from './runtime.js';

/** AI 设置、模型偏好、技能与 MCP 相关 actions。 */
export const settingsActions = {
  async loadSettings({ syncSound = true } = {}) {
    const state = runtime(this);
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) throw new Error(ACCOUNT_CHANGED);
    const request = ++state.settingsRequest;
    const soundRevision = getCompletionSoundRevision();
    const r = await api.get('/api/settings/ai');
    if (!isCurrentSession(this, session) || request < state.appliedSettingsRequest) return this.accountSettings;
    state.appliedSettingsRequest = request;
    if (syncSound) syncCompletionSoundPreference(r.agentConfig?.completionSound !== false, soundRevision);
    if (state.settingsAccount && !isCurrentSession(this, state.settingsAccount)) this.sessionSelections = { modelId: '', reasoning: {} };
    state.settingsAccount = sessionFor(this);
    this.settings = { ...r, chineseSupport: !!r.chineseSupport };
    this.syncProjectPreferences();
    if (this.messages.length && !this.currentContextUsage) this.refreshContextUsage().catch(() => {});
    return this.settings;
  },

  async saveSettings(patch) {
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) throw new Error(ACCOUNT_CHANGED);
    const body = { ...patch };
    if (typeof body.chineseSupport === 'boolean') body.chineseSupport = body.chineseSupport ? 1 : 0;
    await api.put('/api/settings/ai', body);
    if (!isCurrentSession(this, session)) throw new Error(ACCOUNT_CHANGED);
    return this.loadSettings({ syncSound: false });
  },

  syncProjectPreferences() {
    const session = sessionFor(this);
    const key = preferenceKeyFor(this, session);
    if (!key || !this.accountSettings) return;
    const saved = readProjectPreferences(this._p, key);
    const modelId = this.activeModelId || saved?.modelId;
    if (!modelId) return;
    const choices = saved?.reasoning || legacyReasoningPreferences(session.userId);
    const reasoning = Object.fromEntries((this.accountSettings.models || [])
      .filter((model) => Object.hasOwn(choices, model.id) && modelReasoningLevels(model).includes(choices[model.id]))
      .map((model) => [model.id, choices[model.id]]));
    if (!saved || saved.modelId !== modelId || Object.keys(choices).length !== Object.keys(reasoning).length) {
      saveProjectPreferences(this._p, key, { modelId, reasoning });
    }
  },

  async setActiveModel(modelId) {
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) throw new Error(ACCOUNT_CHANGED);
    if (!this.accountSettings || this.streaming || this.resetting || this.compacting) return false;
    if (!this.availableModels.some((model) => model.id === modelId)) throw new Error('所选模型不可用，请重新选择');
    this.syncProjectPreferences();
    saveSelections(this, { modelId, reasoning: this.projectSelections?.reasoning || {} });
    await this.refreshContextUsage().catch(() => {});
    return true;
  },

  setReasoningEffort(level) {
    if (this.streaming || this.resetting || this.compacting) return false;
    const session = sessionFor(this);
    if (!isCurrentSession(this, session)) throw new Error(ACCOUNT_CHANGED);
    const model = this.activeModelConfig;
    if (!model || !modelReasoningLevels(model).includes(level)) throw new Error('当前模型不支持此思考强度');
    this.syncProjectPreferences();
    const selections = this.projectSelections;
    saveSelections(this, { modelId: selections?.modelId || '', reasoning: { ...selections?.reasoning, [model.id]: level } });
    return true;
  },

  async testConnection(overrides = {}) {
    const body = {};
    for (const k of ['provider', 'providerId', 'baseUrl', 'apiKey', 'model', 'modelId']) {
      if (overrides[k]) body[k] = overrides[k];
    }
    return api.post('/api/settings/ai/test', body);
  },

  async loadSkills() {
    const r = await api.get('/api/settings/skills');
    this.skills = r.skills || [];
    return this.skills;
  },

  async importSkillZip(file) {
    const fd = new FormData();
    fd.append('file', file);
    const r = await api.postForm('/api/settings/skills/import', fd);
    await this.loadSkills();
    return r.imported || [];
  },

  async importSkillFiles(formData) {
    const r = await api.postForm('/api/settings/skills/import-files', formData);
    await this.loadSkills();
    return r.imported || [];
  },

  async createSkill(payload) {
    const r = await api.post('/api/settings/skills/create', payload);
    await this.loadSkills();
    return r;
  },

  async setSkillEnabled(name, enabled) {
    await api.post('/api/settings/skills/batch', { names: [name], action: enabled ? 'enable' : 'disable' });
    await this.loadSkills();
  },

  async batchSkills(names, action) {
    const r = await api.post('/api/settings/skills/batch', { names, action });
    await this.loadSkills();
    return r;
  },

  async readSkillContent(name) {
    const res = await api.raw(`/api/settings/skills/${encodeURIComponent(name)}/content`);
    return res.text();
  },

  async updateSkillContent(name, content) {
    await api.put(`/api/settings/skills/${encodeURIComponent(name)}/content`, { content });
    await this.loadSkills();
  },

  async deleteSkill(name) {
    await api.del(`/api/settings/skills/${encodeURIComponent(name)}`);
    this.skills = this.skills.filter((s) => s.name !== name);
  },

  async testMcp() {
    const r = await api.post('/api/settings/mcp/test', {});
    this.mcpTools = r.tools || [];
    return this.mcpTools;
  },
};
