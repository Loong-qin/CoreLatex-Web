<template>
  <section class="style-settings" :aria-label="props.publicManagement ? '公共风格预设' : '风格列表'">
    <h3 v-if="props.publicManagement">公共风格预设</h3>
    <p v-if="props.publicManagement" class="hint">批准后的预设会出现在每个账号的「风格引导」中。</p>

    <div class="style-toolbar">
      <div class="style-categories" role="group" aria-label="风格类别">
        <button v-for="item in categories" :key="item.id" type="button" :aria-pressed="category === item.id"
          :disabled="!!busy" @click="chooseCategory(item.id)">{{ item.label }}</button>
      </div>
      <div v-if="catalog && !props.publicManagement" class="style-actions">
        <el-button :disabled="!!busy" @click="openEditor(null, true)">导入 MD/TXT</el-button>
        <el-button type="primary" :disabled="!!busy" @click="openEditor()">新建风格</el-button>
      </div>
    </div>

    <p v-if="busy === 'load'" class="hint" role="status">正在读取风格…</p>
    <div v-if="feedback.error" class="style-feedback">
      <p class="error" role="alert">{{ feedback.error }}</p>
      <el-button text :disabled="!!busy" @click="load">刷新风格列表</el-button>
    </div>
    <p v-if="feedback.message" class="hint" role="status">{{ feedback.message }}</p>

    <template v-if="catalog">
      <p v-if="!styles.length" class="styles-empty">
        暂无{{ props.publicManagement ? '公共' : '' }}{{ categoryLabel }}。<template v-if="!props.publicManagement">可以新建或导入风格。</template>
      </p>
      <ul v-else class="style-list" :aria-label="categoryLabel">
        <li v-for="style in styles" :key="style.id" class="style-row">
          <div class="style-info">
            <strong>{{ style.name }}</strong>
            <span class="style-source">{{ sourceLabels[style.source] }}</span>
            <span v-if="props.publicManagement && style.status === 'pending'" class="style-status pending">待审批</span>
            <span v-else-if="isActive(style)" class="style-status active">使用中</span>
            <span v-else-if="props.publicManagement" class="style-status">已批准</span>
          </div>
          <div class="style-actions">
            <el-button text size="small" :disabled="!!busy" @click="openEditor(style)">
              {{ editorAction(style) }}
            </el-button>
            <el-button v-if="!props.publicManagement" size="small" :disabled="!!busy" @click="setActive(style)">
              {{ isActive(style) ? '停用' : '启用' }}
            </el-button>
          </div>
        </li>
      </ul>
    </template>

    <el-dialog v-model="editorOpen" append-to-body :title="editorTitle" width="min(680px, 94vw)"
      :close-on-click-modal="false" :close-on-press-escape="canCloseEditor" :show-close="canCloseEditor" destroy-on-close>
      <div v-if="importing && !importedFilename" class="style-import">
        <fieldset :disabled="!!busy">
          <legend>文件内容</legend>
          <div class="import-modes">
            <label><input v-model="importMode" type="radio" value="guide"> 风格指南</label>
            <label><input v-model="importMode" type="radio" value="example"> 参考范文</label>
          </div>
        </fieldset>
        <p class="hint">{{ importMode === 'guide' ? '导入已有的风格规则。' : '范文将发送给你当前配置的模型，用于生成可编辑的风格指南。' }}支持 UTF-8 的 MD 或 TXT 文件，最大 64 KiB。</p>
        <input ref="fileInput" type="file" accept=".md,.txt" hidden @change="parseFile">
        <el-button :loading="busy === 'import'" :disabled="!!busy" @click="fileInput?.click()">选择文件</el-button>
      </div>

      <p v-if="importedFilename" class="hint" role="status">已解析 {{ importedFilename }}。请检查并编辑后保存。</p>
      <p v-if="copying" class="hint">可以编辑下方内容并另存为个人风格。</p>
      <p v-else-if="pendingReview" class="hint">{{ changed ? '保存修改后可批准。' : '批准后，用户可以在「风格引导」中启用此预设。' }}</p>
      <p v-else-if="props.publicManagement" class="hint">保存修改后需重新审批，已启用此预设的账号会停用它。</p>
      <p v-else-if="editing && isActive(editing)" class="hint">该风格正在使用，修改保存后生效。</p>

      <el-form v-if="!importing || importedFilename" label-position="top" :disabled="!!busy" @submit.prevent="saveDraft">
        <el-form-item label="风格名称" for="style-preset-name">
          <el-input id="style-preset-name" v-model="draft.name" :maxlength="100" />
        </el-form-item>
        <el-form-item label="风格指南" for="style-preset-instructions">
          <el-input id="style-preset-instructions" v-model="draft.instructions" class="style-guide" type="textarea" :rows="10"
            :maxlength="8000" placeholder="写下 CoreAgent 生成此类内容时应遵循的规则。" />
        </el-form-item>
      </el-form>

      <p v-if="editorFeedback.error" class="error" role="alert">{{ editorFeedback.error }}</p>
      <p v-if="editorFeedback.message" class="hint" role="status">{{ editorFeedback.message }}</p>
      <div v-if="editorConflict" class="style-feedback">
        <p class="hint">可以复制当前修改，载入最新版本后再编辑。</p>
        <el-button text :disabled="!!busy" @click="reloadDraft">载入最新版本</el-button>
      </div>
      <template #footer>
        <div class="style-dialog-actions">
          <el-button :disabled="!canCloseEditor" @click="editorOpen = false">关闭</el-button>
          <el-button v-if="!importing || importedFilename" :type="pendingReview && !changed ? undefined : 'primary'"
            :loading="busy === 'save'" :disabled="!canSave" @click="saveDraft">{{ saveLabel }}</el-button>
          <el-button v-if="pendingReview" :type="changed ? undefined : 'primary'"
            :loading="busy === 'approve'" :disabled="!!busy || changed || editorConflict" @click="approve">批准风格</el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api, getToken } from '../api.js';
import { useAuthStore } from '../stores/auth.js';

const props = defineProps({ publicManagement: Boolean });
const endpoint = props.publicManagement ? '/api/admin/style-presets' : '/api/style-presets';
const categories = [
  { id: 'text', label: '文本风格' },
  { id: 'image', label: '图像风格' },
  { id: 'table', label: '表格风格' },
];
const sourceLabels = { builtin: '公共预设', custom: '自定义', imported: '文件导入' };

const auth = useAuthStore();
const token = auth.token;
let disposed = false;
let importController;
const isCurrent = () => !disposed && !!token && auth.token === token && getToken() === token &&
  (!props.publicManagement || auth.isAdmin);

const category = ref('text');
const catalog = ref(null);
const busy = ref('');
const feedback = ref({});
const editorFeedback = ref({});
const editorConflict = ref(false);
const editorOpen = ref(false);
const draft = ref({ name: '', instructions: '' });
const copying = ref(false);
const importing = ref(false);
const importMode = ref('guide');
const importedFilename = ref('');
const fileInput = ref(null);
const categoryLabel = computed(() => categories.find(item => item.id === category.value).label);
const styles = computed(() => catalog.value?.styles.filter(style => style.category === category.value) || []);
const editing = computed(() => catalog.value?.styles.find(style => style.id === draft.value.id));
const pendingReview = computed(() => props.publicManagement && editing.value?.status === 'pending');
const saveLabel = computed(() => copying.value ? '另存为个人风格' : draft.value.id ? '保存修改' : '保存风格');
const editorTitle = computed(() => {
  if (importing.value) return `导入${categoryLabel.value}`;
  if (copying.value) return `查看公共${categoryLabel.value}`;
  if (pendingReview.value) return `审阅${categoryLabel.value}`;
  return `${draft.value.id ? '编辑' : '新建'}${categoryLabel.value}`;
});
const changed = computed(() => !editing.value || draft.value.name.trim() !== editing.value.name ||
  draft.value.instructions.trim() !== editing.value.instructions.trim());
const canSave = computed(() => !busy.value && !editorConflict.value && changed.value &&
  Boolean(draft.value.name.trim() && draft.value.instructions.trim()));
const canCloseEditor = computed(() => !busy.value || busy.value === 'import');
const isActive = style => !props.publicManagement && catalog.value?.active[style.category] === style.id;
const stylePath = id => `${endpoint}/${encodeURIComponent(id)}`;

function setCatalog(result) {
  if (!Array.isArray(result?.styles) || !result.active) throw new Error('服务器返回的风格列表格式无效。');
  catalog.value = {
    ...result,
    styles: result.styles.filter(style => props.publicManagement ? style.source === 'builtin' : style.status === 'approved'),
  };
}

async function perform(action, request, apply, { editor = false, checkRevision = false, fallback } = {}) {
  if (!isCurrent() || busy.value) return;
  const notice = editor ? editorFeedback : feedback;
  notice.value = {};
  busy.value = action;
  try {
    const result = await request();
    if (isCurrent()) apply(result);
  } catch (error) {
    if (isCurrent() && error.name !== 'AbortError') {
      if (checkRevision && error.status === 409) editorConflict.value = true;
      notice.value = { error: error.message || fallback };
    }
  } finally {
    busy.value = '';
  }
}

function load() {
  return perform('load', () => api.get(endpoint), setCatalog, { fallback: '读取风格失败。' });
}

function chooseCategory(id) {
  category.value = id;
  if (catalog.value) feedback.value = {};
}

function editorAction(style) {
  if (props.publicManagement && style.status === 'pending') return '审阅';
  return style.source === 'builtin' && !props.publicManagement ? '查看' : '编辑';
}

function openEditor(style, fromFile = false) {
  if (!isCurrent()) return;
  copying.value = style?.source === 'builtin' && !props.publicManagement;
  draft.value = style && !copying.value ? { ...style } : {
    category: category.value, name: style?.name ?? '', instructions: style?.instructions ?? '', source: 'custom',
  };
  importing.value = fromFile;
  importMode.value = 'guide';
  importedFilename.value = '';
  editorFeedback.value = {};
  editorConflict.value = false;
  editorOpen.value = true;
}

async function parseFile(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file || busy.value || !isCurrent()) return;
  if (!/\.(md|txt)$/i.test(file.name)) {
    editorFeedback.value = { error: '请选择 MD 或 TXT 文件。' };
    return;
  }
  if (file.size > 64 * 1024) {
    editorFeedback.value = { error: '文件大小最多为 64 KiB。' };
    return;
  }

  const controller = new AbortController();
  importController = controller;
  const category = draft.value.category;
  const mode = importMode.value;
  await perform('import', async () => {
    const bytes = await file.arrayBuffer();
    if (controller.signal.aborted || !isCurrent()) return;
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error('请将文件保存为 UTF-8 编码后重试。');
    }
    if (!content.trim()) throw new Error('请选择包含内容的风格文件。');
    return api.post(`${endpoint}/import`, { category, filename: file.name, content, mode }, { signal: controller.signal });
  }, result => {
    if (controller.signal.aborted || !editorOpen.value) return;
    if (!result?.draft?.name || !result.draft.instructions) throw new Error('服务器未返回可编辑的风格草稿。');
    Object.assign(draft.value, { name: result.draft.name, instructions: result.draft.instructions, source: 'imported' });
    importedFilename.value = file.name;
  }, { editor: true, fallback: '解析风格文件失败。' });
  importController = undefined;
}

function saveDraft() {
  if (!canSave.value) return;
  const { id, category, name, instructions, source, revision } = draft.value;
  const content = { name: name.trim(), instructions: instructions.trim() };
  return perform('save', () => id
    ? api.put(stylePath(id), { ...content, revision })
    : api.post(endpoint, { ...content, category, source }), result => {
    setCatalog(result);
    if (id) {
      draft.value = { ...editing.value };
      editorFeedback.value = { message: editing.value.status === 'pending' ? '修改已保存，等待审批。' : '修改已保存。' };
    } else {
      editorOpen.value = false;
      feedback.value = { message: '风格已保存，可以手动启用。' };
    }
  }, { editor: true, checkRevision: !!id, fallback: '保存风格失败。' });
}

function approve() {
  if (!pendingReview.value || changed.value || editorConflict.value) return;
  const { id, revision } = draft.value;
  return perform('approve', () => api.post(`${stylePath(id)}/approve`, { revision }), result => {
    setCatalog(result);
    editorOpen.value = false;
    feedback.value = { message: '公共预设已批准，用户可以在「风格引导」中启用。' };
  }, { editor: true, checkRevision: true, fallback: '审批风格失败。' });
}

function reloadDraft() {
  return perform('reload', () => api.get(endpoint), result => {
    setCatalog(result);
    if (!editing.value) throw new Error('风格已不存在，请关闭后刷新风格列表。');
    draft.value = { ...editing.value };
    editorConflict.value = false;
  }, { editor: true, fallback: '读取最新版本失败。' });
}

function setActive(style) {
  if (props.publicManagement || style.status !== 'approved') return;
  const styleId = isActive(style) ? null : style.id;
  return perform('active', () => api.put(`${endpoint}/active/${style.category}`, { styleId }), result => {
    setCatalog(result);
    feedback.value = { message: styleId ? `已启用「${style.name}」。` : `已停用「${style.name}」。` };
  }, { fallback: '更新启用状态失败。' });
}

watch(editorOpen, visible => { if (!visible) importController?.abort(); });
onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  importController?.abort();
});
</script>

<style scoped>
.style-settings { min-width: 0; }
h3 { margin: 0 0 8px; font-size: 15px; font-weight: 600; }
.hint, .error { margin: 0 0 14px; font-size: 12px; line-height: 1.7; overflow-wrap: anywhere; }
.hint { color: var(--fg-dim); }
.error { color: var(--danger); }
.style-toolbar, .style-row, .style-info, .style-actions, .style-feedback, .style-dialog-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.style-toolbar, .style-row { justify-content: space-between; gap: 12px; }
.style-toolbar { margin-bottom: 14px; }
.style-categories { display: inline-flex; flex-wrap: wrap; gap: 3px; padding: 3px; border: 1px solid var(--border); border-radius: 9px; background: var(--glass-inset); }
.style-categories button { padding: 7px 11px; border: 0; border-radius: 6px; background: transparent; color: var(--fg-dim); font: inherit; font-size: 12px; cursor: pointer; }
.style-categories button:hover:not(:disabled) { color: var(--fg); background: var(--bg-hover); }
.style-categories button[aria-pressed='true'] { color: var(--accent-hover); font-weight: 600; background: var(--surface-raised); box-shadow: var(--shadow-sm); }
.style-categories button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.style-categories button:disabled { cursor: default; }
.style-actions .el-button, .style-dialog-actions .el-button { margin-left: 0; }
.style-list { margin: 0; padding: 0; list-style: none; }
.style-row { padding: 9px 0; min-height: 30px; border-bottom: 1px solid var(--border); }
.style-row:last-child { border-bottom: 0; }
.style-info { flex: 1 1 180px; min-width: 0; }
.style-info strong { font-weight: 550; font-size: 13px; overflow-wrap: anywhere; }
.style-source, .style-status { color: var(--fg-dim); font-size: 11px; white-space: nowrap; }
.style-status { padding: 2px 6px; border-radius: 5px; background: var(--bg3); }
.style-status.pending { color: var(--el-color-warning-dark-2); background: var(--el-color-warning-light-9); }
.style-status.active { color: var(--accent-hover); background: var(--accent-soft); }
.styles-empty { margin: 0; padding: 14px; border: 1px dashed var(--border); border-radius: 8px; color: var(--fg-dim); font-size: 12px; line-height: 1.7; }
.style-feedback { margin-bottom: 8px; }
.style-feedback p { margin: 0; }
.style-import fieldset { margin: 0 0 9px; padding: 0; min-width: 0; border: 0; }
.style-import legend { margin-bottom: 8px; padding: 0; font-size: 13px; }
.import-modes { display: flex; flex-wrap: wrap; gap: 12px; }
.import-modes label { font-size: 13px; }
.import-modes input { margin: 0; accent-color: var(--accent); }
.style-import .el-button { margin-bottom: 12px; }
.style-dialog-actions { justify-content: flex-end; }
@container settings-content (max-width: 480px) {
  .style-toolbar { gap: 10px; }
  .style-categories, .style-toolbar .style-actions { width: 100%; }
  .style-categories button { flex: 1; padding-inline: 4px; }
  .style-toolbar .el-button { flex: 1; }
  .style-row { gap: 8px; }
  .style-info { flex-basis: 130px; gap: 5px 8px; }
  .style-row .style-actions { margin-left: auto; }
}
@media (max-width: 420px) {
  .style-dialog-actions .el-button { flex: 1 0 auto; padding-inline: 9px; }
}
@media (max-height: 600px) {
  .style-guide :deep(.el-textarea__inner) { height: max(96px, 30dvh); }
}
</style>
