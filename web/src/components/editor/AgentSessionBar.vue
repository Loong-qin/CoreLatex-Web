<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps({
  chats: { type: Array, default: () => [] },
  activeChatId: { type: [Number, String], default: null },
  activeChatMeta: { type: Object, default: null },
  busy: { type: Boolean, default: false },
  readOnly: { type: Boolean, default: false },
});

const emit = defineEmits(['select', 'create', 'rename', 'pin', 'delete']);

const open = ref(false);
const search = ref('');
const editingId = ref(null);
const editTitle = ref('');
const confirmingDeleteId = ref(null);
const rootRef = ref(null);
const editInputRef = ref(null);

const activeChat = computed(() =>
  props.chats.find((c) => String(c.id) === String(props.activeChatId)) || props.activeChatMeta || null
);

// 旧版服务没有 seq，按完整列表的创建顺序编号，置顶和搜索都不改变编号。
const legacyNumbers = computed(() => new Map(
  [...props.chats].sort((a, b) => a.id - b.id).map((chat, i) => [String(chat.id), i + 1])
));

function sessionTitle(chat, inTrigger = false) {
  const title = String(chat?.title || '').trim();
  if (title) return title;
  if (inTrigger && props.chats.length <= 1) return '默认对话';
  const seq = Number(chat?.seq);
  const number = Number.isSafeInteger(seq) && seq > 0 ? seq : legacyNumbers.value.get(String(chat?.id));
  return number ? `${inTrigger ? '会话' : '对话'} #${number}` : '默认对话';
}

const filteredChats = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return props.chats;
  return props.chats.filter((c) =>
    sessionTitle(c).toLowerCase().includes(q) ||
    String(c.lastMessagePreview || '').toLowerCase().includes(q)
  );
});

function closeMenu() {
  open.value = false;
  editingId.value = null;
  confirmingDeleteId.value = null;
  search.value = '';
}

function toggleMenu() {
  if (open.value) closeMenu();
  else open.value = true;
}

function selectChat(chat) {
  if (editingId.value != null) return;
  emit('select', chat.id);
  closeMenu();
}

function startRename(chat) {
  confirmingDeleteId.value = null;
  editingId.value = chat.id;
  editTitle.value = chat.title || '';
  nextTick(() => editInputRef.value?.focus());
}

function commitRename(chat) {
  if (editingId.value !== chat.id) return;
  const trimmed = editTitle.value.trim();
  editingId.value = null;
  if (trimmed !== (chat.title || '')) {
    emit('rename', { chatId: chat.id, title: trimmed });
  }
}

function cancelRename() {
  editingId.value = null;
}

function requestDelete(chat) {
  editingId.value = null;
  if (confirmingDeleteId.value === chat.id) {
    confirmingDeleteId.value = null;
    emit('delete', chat.id);
  } else {
    confirmingDeleteId.value = chat.id;
  }
}

function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(String(ts).includes('T') ? ts : String(ts).replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function onOutsidePointer(e) {
  if (open.value && rootRef.value && !rootRef.value.contains(e.target)) closeMenu();
}
function onKeydown(e) {
  if (open.value && e.key === 'Escape') {
    e.preventDefault();
    if (editingId.value != null) cancelRename();
    else closeMenu();
  }
}

watch(open, (val) => {
  if (val) {
    document.addEventListener('pointerdown', onOutsidePointer, true);
    document.addEventListener('keydown', onKeydown);
  } else {
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    document.removeEventListener('keydown', onKeydown);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutsidePointer, true);
  document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div ref="rootRef" class="session-bar">
    <button
      type="button"
      class="session-trigger"
      :aria-expanded="open"
      aria-haspopup="dialog"
      title="切换或管理当前项目的对话会话"
      @click="toggleMenu"
    >
      <svg class="session-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7A2.5 2.5 0 0 1 16.5 16H10l-4 3.5V16H7.5A2.5 2.5 0 0 1 5 13.5z" />
      </svg>
      <span class="session-title">{{ sessionTitle(activeChat, true) }}</span>
      <span v-if="chats.length > 1" class="session-count">{{ chats.length }}</span>
      <svg class="session-chevron" :class="{ open }" viewBox="0 0 12 12" aria-hidden="true">
        <path d="m3 4.5 3 3 3-3" />
      </svg>
    </button>

    <button
      v-if="!readOnly"
      type="button"
      class="session-new-btn"
      aria-label="新建对话"
      title="新建独立对话（共享本项目记忆）"
      :disabled="busy"
      @click="emit('create')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>

    <section v-if="open" class="session-popover" role="dialog" aria-label="项目会话列表">
      <div class="session-popover-head">
        <span>项目会话（{{ chats.length }}）</span>
        <button
          v-if="!readOnly"
          type="button"
          class="session-create-link"
          :disabled="busy"
          @click="emit('create'); closeMenu()"
        >
          + 新对话
        </button>
      </div>

      <div v-if="chats.length >= 4" class="session-search-wrap">
        <input
          v-model="search"
          type="search"
          class="session-search"
          placeholder="搜索会话标题或内容…"
          aria-label="搜索会话"
        />
      </div>

      <ul class="session-list" role="listbox" aria-label="会话列表">
        <li
          v-for="chat in filteredChats"
          :key="chat.id"
          class="session-item"
          :class="{ active: String(chat.id) === String(activeChatId) }"
        >
          <div v-if="editingId === chat.id" class="session-rename-row">
            <input
              ref="editInputRef"
              v-model="editTitle"
              type="text"
              maxlength="80"
              class="session-rename-input"
              placeholder="输入会话名称…"
              @keydown.enter.prevent="commitRename(chat)"
              @keydown.esc.stop.prevent="cancelRename"
            />
            <button type="button" class="session-mini-btn primary" @click="commitRename(chat)">保存</button>
            <button type="button" class="session-mini-btn" @click="cancelRename">取消</button>
          </div>

          <template v-else>
            <button type="button" class="session-item-main" @click="selectChat(chat)">
              <div class="session-item-top">
                <span v-if="chat.activeRunState" class="session-live-dot" title="该会话有任务正在后台运行"></span>
                <span v-if="chat.pinned" class="session-pin-tag">置顶</span>
                <span class="session-item-name">{{ sessionTitle(chat) }}</span>
                <span class="session-item-time">{{ formatTime(chat.updatedAt) }}</span>
              </div>
              <div class="session-item-sub">
                <span class="session-item-preview">{{ chat.lastMessagePreview || '空白对话' }}</span>
                <span class="session-item-meta">{{ chat.messageCount || 0 }} 条</span>
              </div>
            </button>

            <div v-if="!readOnly" class="session-item-actions">
              <button
                type="button"
                class="session-act-btn"
                :class="{ active: chat.pinned }"
                :title="chat.pinned ? '取消置顶' : '置顶会话'"
                :aria-label="chat.pinned ? '取消置顶' : '置顶会话'"
                @click.stop="emit('pin', chat.id)"
              >★</button>
              <button
                type="button"
                class="session-act-btn"
                title="重命名会话"
                aria-label="重命名会话"
                @click.stop="startRename(chat)"
              >✎</button>
              <button
                type="button"
                class="session-act-btn danger"
                :title="confirmingDeleteId === chat.id ? '再次点击确认删除' : '删除会话'"
                :aria-label="confirmingDeleteId === chat.id ? '确认删除会话' : '删除会话'"
                @click.stop="requestDelete(chat)"
              >{{ confirmingDeleteId === chat.id ? '确认?' : '×' }}</button>
            </div>
          </template>
        </li>
        <li v-if="!filteredChats.length" class="session-empty">没有匹配的会话</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.session-bar {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--glass-inset);
}
.session-trigger {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--motion-hover) var(--ease-standard), border-color var(--motion-hover) var(--ease-standard);
}
.session-trigger:hover, .session-trigger[aria-expanded='true'] {
  background: var(--bg-hover);
  border-color: var(--border);
}
.session-trigger:focus-visible, .session-new-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.session-icon {
  width: 14px;
  height: 14px;
  flex: none;
  fill: none;
  stroke: var(--accent-secondary, var(--fg-dim));
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.session-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
}
.session-count {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-muted);
  color: var(--fg-dim);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}
.session-chevron {
  width: 11px;
  height: 11px;
  flex: none;
  fill: none;
  stroke: var(--fg-dim);
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: transform var(--motion-hover) var(--ease-standard);
}
.session-chevron.open { transform: rotate(180deg); }
.session-new-btn {
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--fg-dim);
  cursor: pointer;
  transition: background-color var(--motion-hover) var(--ease-standard), color var(--motion-hover) var(--ease-standard), border-color var(--motion-hover) var(--ease-standard);
}
.session-new-btn:hover:not(:disabled) {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 40%, var(--border));
  color: var(--accent);
}
.session-new-btn:disabled { opacity: .4; cursor: not-allowed; }
.session-new-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
}

.session-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 8px;
  right: 8px;
  z-index: 30;
  display: flex;
  flex-direction: column;
  max-height: min(360px, max(150px, 100cqh - 106px));
  border: 1px solid var(--glass-edge, var(--border));
  border-radius: var(--radius-md);
  background: var(--glass-strong, var(--bg));
  box-shadow: var(--glass-highlight), var(--shadow-lg);
  -webkit-backdrop-filter: var(--glass-filter);
  backdrop-filter: var(--glass-filter);
  overflow: hidden;
}
.session-popover-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  font-size: 11px;
  font-weight: 600;
  color: var(--fg-dim);
}
.session-create-link {
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
}
.session-create-link:hover:not(:disabled) { background: var(--accent-soft); }
.session-search-wrap { padding: 6px 8px; border-bottom: 1px solid var(--border); }
.session-search {
  width: 100%;
  box-sizing: border-box;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-size: 11.5px;
}
.session-search:focus { outline: none; border-color: var(--accent); }
.session-list {
  list-style: none;
  margin: 0;
  padding: 4px;
  overflow-y: auto;
  flex: 1;
  min-height: 0;
}
.session-item {
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: var(--radius-sm);
  transition: background-color var(--motion-hover) var(--ease-standard);
}
.session-item:hover { background: var(--bg-hover); }
.session-item.active { background: var(--accent-soft); }
.session-item-main {
  flex: 1 1 auto;
  min-width: 0;
  padding: 6px 8px;
  border: 0;
  background: transparent;
  color: var(--fg);
  text-align: left;
  cursor: pointer;
}
.session-item-top {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
}
.session-live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  flex: none;
}
.session-pin-tag {
  flex: none;
  font-size: 9.5px;
  padding: 0 4px;
  border-radius: 3px;
  background: var(--surface-muted);
  color: var(--accent-secondary, var(--fg-dim));
}
.session-item-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 550;
}
.session-item-time {
  flex: none;
  font-size: 10px;
  color: var(--fg-muted);
  font-variant-numeric: tabular-nums;
}
.session-item-sub {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
  color: var(--fg-dim);
}
.session-item-preview {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-item-meta { flex: none; font-size: 10px; color: var(--fg-muted); }
.session-item-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 1px;
  padding-right: 4px;
  opacity: .72;
}
.session-item:hover .session-item-actions, .session-item.active .session-item-actions { opacity: 1; }
.session-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 22px;
  padding: 0 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--fg-dim);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}
.session-act-btn:hover { background: var(--surface-muted); color: var(--fg); }
.session-act-btn.active { color: var(--warn); }
.session-act-btn.danger:hover { background: var(--danger-soft); color: var(--danger); }
.session-rename-row {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  padding: 5px 6px;
}
.session-rename-input {
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--accent);
  border-radius: 4px;
  background: var(--bg);
  color: var(--fg);
  font-size: 12px;
}
.session-mini-btn {
  height: 24px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg2);
  color: var(--fg-dim);
  font-size: 11px;
  cursor: pointer;
}
.session-mini-btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.session-empty { padding: 14px 8px; text-align: center; font-size: 11.5px; color: var(--fg-muted); }

@container agent-panel (max-width: 270px) {
  .session-bar { padding-inline: 7px; }
  .session-popover { inset-inline: 3px; }
  .session-item { flex-wrap: wrap; }
  .session-item-main { flex-basis: 100%; }
  .session-item-actions { margin-left: auto; }
  .session-popover-head { gap: 4px; flex-wrap: wrap; }
}
@media (prefers-reduced-motion: reduce) {
  .session-trigger, .session-new-btn, .session-chevron, .session-item { transition: none; }
}
</style>
