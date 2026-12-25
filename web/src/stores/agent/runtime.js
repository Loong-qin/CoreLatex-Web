import { getToken } from '../../api.js';
import { useEditorStore } from '../editor.js';
import { useUiStore } from '../ui.js';
import { useAuthStore } from '../auth.js';
import { agentProjectPreferenceKey, saveProjectPreferences, validAgentAccount } from '../../lib/agentProjectPreferences.js';

export const CONTEXT_MAX = 12000;
export const TERMINAL_RUN_STATES = new Set(['completed', 'cancelled', 'failed', 'interrupted']);
export const MAX_RECONNECT_ATTEMPTS = 5;
export const RUN_STATUS_TIMEOUT_MS = 10_000;
export const ACCOUNT_CHANGED = '登录状态已变化，请刷新页面后再试';

const CHAT_STORAGE_PREFIX = 'corelatex.agent.chat.';
const runtimes = new WeakMap();

export function createRequestId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function reconnectDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

export function validContextUsage(usage) {
  if (!usage || !Number.isFinite(usage.usedTokens) || usage.usedTokens <= 0
    || !Number.isSafeInteger(usage.maxTokens) || usage.maxTokens <= 0
    || typeof usage.modelId !== 'string'
    || !Number.isSafeInteger(usage.updatedAt) || usage.updatedAt < 0) return null;
  const isRequest = usage.estimated === false && usage.basis === 'request' && typeof usage.runId === 'string' && usage.runId.length > 0;
  const isCompacted = usage.estimated === true && usage.basis === 'compacted';
  return isRequest || isCompacted ? usage : null;
}

export function readRememberedChatId(projectId) {
  if (projectId == null) return null;
  try {
    const raw = localStorage.getItem(`${CHAT_STORAGE_PREFIX}${projectId}`);
    const id = Number(raw);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
}

export function rememberChatId(projectId, chatId) {
  if (projectId == null) return;
  try {
    const id = Number(chatId);
    if (Number.isSafeInteger(id) && id > 0) localStorage.setItem(`${CHAT_STORAGE_PREFIX}${projectId}`, String(id));
    else localStorage.removeItem(`${CHAT_STORAGE_PREFIX}${projectId}`);
  } catch { /* 存储不可用时忽略 */ }
}

export function scopedChatIdFor(store, candidate = store.activeChatId) {
  if (candidate == null) return null;
  return (store.chats.length > 1 || store.explicitChatSelection) ? candidate : null;
}

export function matchesContextModel(usage, model) {
  return !!usage && !!model && usage.modelId === model.id &&
    (!Number.isFinite(model.contextLength) || usage.maxTokens === model.contextLength) &&
    (!model.contextModelKey || usage.modelKey === model.contextModelKey);
}

export function contextSelection(model) {
  return model ? JSON.stringify([model.id, model.contextLength, model.contextModelKey]) : '';
}

/** 非响应式运行句柄（请求计数、流控制器、取消令牌按 store 实例隔离）。 */
export function runtime(store) {
  let state = runtimes.get(store);
  if (!state) {
    state = {
      stream: null,
      chatRequest: 0,
      chatLoads: new Map(),
      contextLoad: null,
      activeProbe: null,
      resetRequest: 0,
      projectVersion: 0,
      settingsRequest: 0,
      appliedSettingsRequest: 0,
      settingsAccount: null,
      runPreparation: null,
    };
    runtimes.set(store, state);
  }
  return state;
}

export function bindAgentContext(store, context = {}) {
  runtime(store).context = context;
  return store;
}

export function editorFor(store) {
  return runtime(store).context?.editor || useEditorStore(store._p);
}

export function uiFor(store) {
  return runtime(store).context?.ui || useUiStore(store._p);
}

export function trackRun(store, runId) {
  if (runId) runtime(store).context?.trackRun?.(String(runId));
}

export function sessionFor(store) {
  const auth = useAuthStore(store._p);
  return { token: auth.token, userId: auth.user?.id ?? null };
}

export function isCurrentSession(store, session) {
  const current = sessionFor(store);
  return current.token === session.token && session.token === getToken() &&
    (current.userId === session.userId || (session.token && session.userId == null));
}

export function sameSession(first, second) {
  return first.token === second.token && first.userId === second.userId;
}

export function preferenceKeyFor(store, session = sessionFor(store)) {
  return session.token && isCurrentSession(store, session) ? agentProjectPreferenceKey(session.userId, store.projectId) : '';
}

export function saveSelections(store, selections) {
  const key = preferenceKeyFor(store);
  if (key) saveProjectPreferences(store._p, key, selections);
  else store.sessionSelections = selections;
}

export function runSession(store) {
  const session = sessionFor(store);
  if (isCurrentSession(store, session)) return session;
  uiFor(store).error(ACCOUNT_CHANGED);
  return null;
}

export function modelParameters(store) {
  store.syncProjectPreferences();
  const { activeModelId: modelId, activeReasoningEffort: reasoningEffort } = store;
  return { ...(modelId && { modelId }), ...(reasoningEffort && { reasoningEffort }) };
}

export function prepareRunModel(store, projectId) {
  const session = runSession(store);
  if (!session) return null;
  store.setProject(projectId);
  const state = runtime(store);
  if (state.runPreparation) return null;
  const { projectVersion, resetRequest } = state;
  const preparation = {
    session,
    current: () => state.runPreparation === preparation && state.projectVersion === projectVersion &&
      state.resetRequest === resetRequest && isCurrentSession(store, session),
    release() {
      const current = preparation.current();
      if (state.runPreparation === preparation) state.runPreparation = null;
      return current;
    },
    takeModel() {
      if (!preparation.release() || store.streaming || store.resetting || store.compacting || preparation.failed) return null;
      if (session.token && !validAgentAccount(sessionFor(store).userId)) {
        uiFor(store).error('登录状态尚未恢复，请稍后再试');
        return null;
      }
      if (session.token && !store.modelReady) {
        uiFor(store).error('请先在设置中配置可用模型');
        return null;
      }
      return modelParameters(store);
    },
  };
  state.runPreparation = preparation;
  if (session.token && (!validAgentAccount(session.userId) || !store.accountSettings)) {
    preparation.loading = (async () => {
      if (!validAgentAccount(session.userId)) await useAuthStore(store._p).fetchMe();
      if (preparation.current() && !store.accountSettings) await store.loadSettings({ syncSound: false });
    })().catch((error) => {
      preparation.failed = true;
      if (preparation.current()) uiFor(store).error(error.message || '智能体模型设置读取失败');
    });
  }
  return preparation;
}

export function workspaceMutationFromTool(event, started) {
  if (!['end', 'error', 'cancelled'].includes(event.status)) return false;
  if (['run_in_workspace', 'run_skill_script'].includes(event.name)) return true;
  if (event.status !== 'end' || !['write_file', 'edit_file', 'delete_file', 'copy_to_project'].includes(event.name)) return false;
  const raw = event.result ?? event.detail;
  let result = raw && typeof raw === 'object' ? raw : null;
  if (!result && typeof raw === 'string') { try { result = JSON.parse(raw); } catch { /* 忽略非 JSON */ } }
  if (result?.error || result?.changed === false || result?.scope === 'project') return false;
  if (event.name === 'delete_file') return result?.scope === 'workspace' && result.changed === true && result.applied === true;
  if (result?.scope === 'workspace') return result.applied !== false;
  const input = event.input || started?.input || {};
  const target = String(result?.path || (event.name === 'copy_to_project' ? input.targetPath : input.path) || '')
    .replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  return target === '_workspace' || target.startsWith('_workspace/');
}

export function notifyWorkspaceMutation(store, stream, callId) {
  if (stream.projectId == null) return;
  const editor = editorFor(store);
  if (editor.projectId == null || String(editor.projectId) !== String(stream.projectId) || typeof editor.markWorkspaceChanged !== 'function') return;
  stream.workspaceMutationIds ||= new Set();
  if (callId && stream.workspaceMutationIds.has(callId)) return;
  if (callId) stream.workspaceMutationIds.add(callId);
  editor.markWorkspaceChanged();
}
