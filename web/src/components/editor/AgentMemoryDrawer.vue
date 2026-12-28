<script setup>
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';

const CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'terminology', label: '术语符号' },
  { id: 'style', label: '格式规范' },
  { id: 'reviewer', label: '审稿跟踪' },
  { id: 'constraint', label: '写作约束' },
  { id: 'fact', label: '项目事实' },
];

const props = defineProps({
  open: { type: Boolean, default: false },
  memories: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  readOnly: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'refresh', 'create', 'update', 'delete']);

const activeCategory = ref('all');
const query = ref('');
const showForm = ref(false);
const editingId = ref(null);
const saving = ref(false);
const confirmingDeleteId = ref(null);

const form = reactive({
  category: 'terminology',
  title: '',
  content: '',
  pinned: false,
});

const filteredMemories = computed(() => {
  const q = query.value.trim().toLowerCase();
  return props.memories.filter((item) => {
    if (activeCategory.value !== 'all' && item.category !== activeCategory.value) return false;
    if (!q) return true;
    return String(item.title || '').toLowerCase().includes(q) || String(item.content || '').toLowerCase().includes(q);
  });
});

function categoryLabel(id) {
  return CATEGORIES.find((c) => c.id === id)?.label || '项目事实';
}

function openCreateForm() {
  editingId.value = null;
  form.category = activeCategory.value === 'all' ? 'terminology' : activeCategory.value;
  form.title = '';
  form.content = '';
  form.pinned = false;
  showForm.value = true;
}

function openEditForm(item) {
  editingId.value = item.id;
  form.category = item.category || 'fact';
  form.title = item.title || '';
  form.content = item.content || '';
  form.pinned = Boolean(item.pinned);
  showForm.value = true;
}

function cancelForm() {
  showForm.value = false;
  editingId.value = null;
}

async function submitForm() {
  const title = form.title.trim();
  const content = form.content.trim();
  if (!title || !content || saving.value) return;
  saving.value = true;
  try {
    const payload = { category: form.category, title, content, pinned: form.pinned };
    if (editingId.value != null) {
      emit('update', { id: editingId.value, patch: payload });
    } else {
      emit('create', payload);
    }
    cancelForm();
  } finally {
    saving.value = false;
  }
}

function togglePin(item) {
  emit('update', { id: item.id, patch: { pinned: !item.pinned } });
}

function requestDelete(item) {
  if (confirmingDeleteId.value === item.id) {
    confirmingDeleteId.value = null;
    emit('delete', item.id);
  } else {
    confirmingDeleteId.value = item.id;
  }
}

function onKeydown(e) {
  if (props.open && e.key === 'Escape') {
    e.preventDefault();
    if (showForm.value) cancelForm();
    else emit('close');
  }
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    emit('refresh');
    document.addEventListener('keydown', onKeydown);
  } else {
    showForm.value = false;
    editingId.value = null;
    confirmingDeleteId.value = null;
    document.removeEventListener('keydown', onKeydown);
  }
});

onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));
</script>

<template>
  <section v-if="open" class="memory-drawer" role="dialog" aria-label="项目级共享记忆">
    <header class="memory-head">
      <div class="memory-head-title">
        <strong>项目记忆</strong>
        <span class="memory-sub">跨会话共享</span>
      </div>
      <div class="memory-head-actions">
        <button
          v-if="!readOnly"
          type="button"
          class="memory-add-btn"
          @click="showForm ? cancelForm() : openCreateForm()"
        >
          {{ showForm ? '收起' : '+ 添加' }}
        </button>
        <button type="button" class="memory-close-btn" aria-label="关闭项目记忆" title="关闭项目记忆" @click="emit('close')">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </div>
    </header>

    <div class="memory-filters">
      <div class="memory-tabs" role="tablist" aria-label="记忆分类">
        <button
          v-for="cat in CATEGORIES"
          :key="cat.id"
          type="button"
          role="tab"
          class="memory-tab"
          :class="{ active: activeCategory === cat.id }"
          :aria-selected="activeCategory === cat.id"
          @click="activeCategory = cat.id"
        >
          {{ cat.label }}
        </button>
      </div>
      <input
        v-model="query"
        type="search"
        class="memory-search"
        placeholder="筛选术语、规范、审稿意见…"
        aria-label="筛选项目记忆"
      />
    </div>

    <form v-if="showForm && !readOnly" class="memory-form" @submit.prevent="submitForm">
      <div class="memory-form-row">
        <select v-model="form.category" class="memory-select" aria-label="记忆分类">
          <option v-for="cat in CATEGORIES.slice(1)" :key="cat.id" :value="cat.id">{{ cat.label }}</option>
        </select>
        <label class="memory-pin-check">
          <input v-model="form.pinned" type="checkbox" />
          <span>置顶优先</span>
        </label>
      </div>
      <input
        v-model="form.title"
        type="text"
        maxlength="120"
        required
        class="memory-input"
        placeholder="简短标题，如：目标期刊 IEEE T-PAMI 格式 / 符号 θ 含义"
      />
      <textarea
        v-model="form.content"
        rows="3"
        maxlength="2000"
        required
        class="memory-textarea"
        placeholder="填写供 CoreAgent 在全部会话中参考的规范、约束或审稿要点…"
      ></textarea>
      <div class="memory-form-actions">
        <button type="button" class="memory-btn" @click="cancelForm">取消</button>
        <button type="submit" class="memory-btn primary" :disabled="!form.title.trim() || !form.content.trim() || saving">
          {{ editingId != null ? '保存修改' : '保存记忆' }}
        </button>
      </div>
    </form>

    <div class="memory-body">
      <div v-if="loading && !memories.length" class="memory-empty">正在加载项目记忆…</div>
      <div v-else-if="!filteredMemories.length" class="memory-empty">
        <p>{{ memories.length ? '没有匹配当前筛选条件的记忆条目。' : '尚未添加项目级记忆。' }}</p>
        <p class="memory-empty-hint">适合沉淀术语符号约定、目标期刊排版要求、审稿人核心意见与长期写作约束；CoreAgent 在本项目所有会话中都会自动参考，也可在对话中自动更新。</p>
      </div>
      <ul v-else class="memory-list">
        <li v-for="item in filteredMemories" :key="item.id" class="memory-card" :class="{ pinned: item.pinned }">
          <div class="memory-card-head">
            <span class="memory-id-badge">#{{ item.seq ?? item.id }}</span>
            <span class="memory-cat-badge">{{ item.categoryLabel || categoryLabel(item.category) }}</span>
            <span class="memory-src-badge" :class="item.source">{{ item.source === 'agent' ? 'CoreAgent' : '作者' }}</span>
            <div v-if="!readOnly" class="memory-card-actions">
              <button
                type="button"
                class="memory-icon-btn"
                :class="{ active: item.pinned }"
                :title="item.pinned ? '取消置顶' : '置顶记忆'"
                @click="togglePin(item)"
              >★</button>
              <button type="button" class="memory-icon-btn" title="编辑" @click="openEditForm(item)">✎</button>
              <button
                type="button"
                class="memory-icon-btn danger"
                :title="confirmingDeleteId === item.id ? '再次点击确认删除' : '删除'"
                @click="requestDelete(item)"
              >{{ confirmingDeleteId === item.id ? '确认?' : '×' }}</button>
            </div>
          </div>
          <div class="memory-card-title">{{ item.title }}</div>
          <p class="memory-card-content">{{ item.content }}</p>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.memory-drawer {
  position: absolute;
  inset: 42px 0 0 0;
  z-index: 25;
  display: flex;
  flex-direction: column;
  background: var(--bg2);
  border-top: 1px solid var(--border);
  overflow: auto;
  scrollbar-width: thin;
}
.memory-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--glass-inset);
}
.memory-head-title { display: flex; align-items: baseline; gap: 6px; font-size: 13px; }
.memory-sub { font-size: 11px; color: var(--fg-muted); }
.memory-head-actions { display: flex; align-items: center; gap: 6px; }
.memory-add-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 9px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 550;
  line-height: 1;
  cursor: pointer;
}
.memory-add-btn:hover { background: var(--accent); color: #fff; }
.memory-close-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg-dim);
  line-height: 1;
  cursor: pointer;
}
.memory-close-btn svg {
  width: 15px;
  height: 15px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.memory-close-btn:hover { background: var(--bg-hover); color: var(--fg); }

.memory-filters {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
}
.memory-tabs { display: flex; flex-wrap: wrap; gap: 4px; }
.memory-tab {
  height: 23px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--fg-dim);
  font-size: 11px;
  cursor: pointer;
}
.memory-tab:hover { background: var(--bg-hover); color: var(--fg); }
.memory-tab.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.memory-search {
  width: 100%;
  box-sizing: border-box;
  height: 27px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-size: 12px;
}
.memory-search:focus { outline: none; border-color: var(--accent); }

.memory-form {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--glass-inset);
}
.memory-form-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.memory-select {
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font-size: 11.5px;
}
.memory-pin-check { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--fg-dim); cursor: pointer; }
.memory-input, .memory-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg);
  font: inherit;
  font-size: 12px;
}
.memory-textarea { resize: vertical; line-height: 1.55; }
.memory-input:focus, .memory-textarea:focus { outline: none; border-color: var(--accent); }
.memory-form-actions { display: flex; justify-content: flex-end; gap: 6px; }
.memory-btn {
  height: 26px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--fg-dim);
  font-size: 11.5px;
  cursor: pointer;
}
.memory-btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.memory-btn:disabled { opacity: .45; cursor: not-allowed; }

.memory-body { flex: 1; min-height: min(96px, 25cqh); overflow-y: auto; padding: 10px 12px; }
.memory-empty { padding: 28px 10px; text-align: center; font-size: 12px; color: var(--fg-dim); line-height: 1.65; }
.memory-empty-hint { margin-top: 6px; font-size: 11.5px; color: var(--fg-muted); }
.memory-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.memory-card {
  padding: 9px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
}
.memory-card.pinned { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.memory-card-head { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin-bottom: 4px; }
.memory-id-badge {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10px;
  color: var(--fg-muted);
}
.memory-cat-badge {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-muted);
  color: var(--fg-dim);
  font-size: 10px;
  font-weight: 550;
}
.memory-src-badge {
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  background: var(--glass-inset);
  color: var(--fg-muted);
}
.memory-src-badge.agent { background: var(--accent-soft); color: var(--accent); }
.memory-card-actions { margin-left: auto; display: flex; align-items: center; gap: 2px; }
.memory-icon-btn {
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
.memory-icon-btn:hover { background: var(--bg-hover); color: var(--fg); }
.memory-icon-btn.active { color: var(--warn); }
.memory-icon-btn.danger:hover { background: var(--danger-soft); color: var(--danger); }
.memory-card-title { font-size: 12.5px; font-weight: 600; color: var(--fg); margin-bottom: 3px; overflow-wrap: anywhere; }
.memory-card-content { margin: 0; font-size: 11.5px; line-height: 1.55; color: var(--fg-dim); white-space: pre-wrap; overflow-wrap: anywhere; }
@container agent-panel (max-width: 260px) {
  .memory-head, .memory-form-row, .memory-form-actions { flex-wrap: wrap; }
  .memory-head, .memory-body, .memory-filters, .memory-form { padding: 7px; }
  .memory-head-actions { margin-left: auto; }
  .memory-sub { display: none; }
  .memory-card { padding: 7px; }
}
@container agent-panel (max-height: 520px) {
  .memory-drawer { top: 35px; }
  .memory-tabs { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: thin; }
  .memory-tab { flex: none; }
}
</style>
