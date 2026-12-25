<script setup>
import { computed, defineAsyncComponent, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue';
import { fmtBytes } from '../../api.js';
import { fileReviewKind, fileReviewLabel } from '../../lib/changesetUtils.js';
import { useProjectContext } from '../../lib/projectContext.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';

const FilePreview = defineAsyncComponent(() => import('./FilePreview.vue'));
const props = defineProps({ pending: { type: Array, required: true }, busy: Boolean });
const store = useEditorStore();
const ui = useUiStore();
const context = useProjectContext();
const mounted = ref(true);
const active = computed(() => mounted.value && !!store.projectId && (context?.active.value ?? true));
const items = computed(() => [...props.pending, ...store.recentDeletions]);
const key = item => JSON.stringify([item.id, item.filePath, item.proposalRevision, item.kind, !!item.applied]);
const selection = ref('');
const selected = computed(() => items.value.find(item => key(item) === selection.value));
const preview = shallowRef(null);
const snapshotStates = ref({});
const loading = ref(false);
const error = ref('');
const checked = ref(false);
const submitting = ref(false);
const busy = computed(() => props.busy || submitting.value);
const locked = computed(() => busy.value || store.editingLocked);
const hasDraft = computed(() => store.reviewDrafts.has(selected.value?.filePath));
const operation = computed(() => fileReviewLabel(selected.value?.kind));
const snapshots = computed(() => {
  const item = selected.value;
  const diff = preview.value;
  if (!item || item.deleted || !diff?.binary || diff.conflict || !diff.reviewedContentHash) return [];
  const sides = item.kind === 'replace' ? ['before', 'after'] : [item.kind === 'delete' ? 'before' : 'after'];
  return sides.map(side => ({
    label: operation.value + (side === 'before' ? '前' : '后'),
    bytes: (side === 'before' ? diff.beforeBytes : diff.afterBytes) ?? 0,
    url: `/api/projects/${store.projectId}/changesets/${item.id}/preview?file=${encodeURIComponent(item.filePath)}` +
      `&side=${side}&revision=${item.proposalRevision}&hash=${encodeURIComponent(diff.reviewedContentHash)}`,
  }));
});
function onSnapshotState(url, state) {
  if (snapshots.value.some(s => s.url === url)) snapshotStates.value[url] = state;
}
const snapshotFailed = computed(() => snapshots.value.some(s => snapshotStates.value[s.url] === 'failed'));
const canConfirm = computed(() => !locked.value && !loading.value && !hasDraft.value &&
  !selected.value?.deleted && !preview.value?.conflict && !!preview.value?.reviewedContentHash &&
  snapshots.value.every(s => snapshotStates.value[s.url] === 'ready'));
let request = 0;
let decision = 0;
let seen = new Set();

function open(item) {
  if (active.value && item) selection.value = key(item);
}
defineExpose({ open });
function close() {
  ++request;
  checked.value = false;
  selection.value = '';
}
onActivated(() => { mounted.value = true; });
onDeactivated(() => { mounted.value = false; close(); });
onBeforeUnmount(() => { mounted.value = false; close(); });
watch(canConfirm, allowed => { if (!allowed) checked.value = false; });
watch([() => store.projectId, () => store.projectVersion], () => {
  ++decision;
  submitting.value = false;
  seen.clear();
  close();
});

// 每个项目只弹出新到的版本。后台项目等切回来再提示，刷新同一列表不打断已关闭的审核。
watch([items, active, () => store.editingLocked], () => {
  if (!active.value) { close(); return; }
  const incoming = props.pending.find(item => !seen.has(key(item)));
  if (!store.editingLocked) seen = new Set(props.pending.map(key));
  if (selection.value && !selected.value) {
    if (props.pending.length) open(incoming || props.pending[0]);
    else close();
  } else if (incoming && !selection.value && !store.editingLocked) open(incoming);
}, { immediate: true });

async function loadPreview() {
  const seq = ++request;
  const item = selected.value;
  checked.value = false;
  preview.value = null;
  snapshotStates.value = {};
  error.value = '';
  loading.value = false;
  if (!item || item.deleted || !active.value) return;
  loading.value = true;
  try {
    const [diff] = await store.loadProposalDiffs([item.id], item.filePath);
    if (request !== seq || !active.value) return;
    if (fileReviewKind(diff) !== item.kind || (diff.proposalRevision ?? 0) !== item.proposalRevision ||
        (diff.applied != null && !!diff.applied !== item.applied)) {
      error.value = '提案已变化，请重新加载后核对。';
      await store.loadPendingChangesets();
    } else if (!diff.conflict && (!diff.reviewedContentHash || !['add', 'replace', 'delete'].includes(item.kind) ||
        (!diff.binary && (item.kind !== 'delete' || item.binary || typeof diff.before !== 'string')))) {
      error.value = '无法确认文件内容，请重新加载后核对。';
    } else {
      preview.value = diff;
    }
  } catch (e) {
    if (request !== seq || !active.value) return;
    error.value = e.message || '加载文件提案失败。';
    if (e.status === 409 || e.status === 404) await store.loadPendingChangesets();
  } finally {
    if (request === seq) loading.value = false;
  }
}
// 同一文件从待审转为已删除时清掉原文和勾选状态，不把确认动作带到下一个文件。
watch([selection, () => selected.value?.deleted, () => store.projectId, () => store.projectVersion], loadPreview, { immediate: true });

async function decide(action) {
  const item = selected.value;
  if (!item || !active.value || locked.value || !!item.deleted !== (action === 'restore')) return;
  if ((action === 'accept' || (action === 'revert' && item.applied)) && (!checked.value || !canConfirm.value)) return;
  const { projectId, projectVersion } = store;
  const seq = ++decision;
  const current = () => seq === decision && active.value && store.isCurrentProject(projectId, projectVersion);
  const { id, filePath, proposalRevision } = item;
  const hash = preview.value?.reviewedContentHash;
  checked.value = false;
  submitting.value = true;
  try {
    let result;
    if (action === 'restore') result = await store.restoreDeletedFile(id, filePath, proposalRevision);
    else if (action === 'accept') result = await store.acceptChangeset(id, filePath, proposalRevision, hash,
      item.kind === 'delete' ? { confirmDeletion: true } : { confirmFile: true });
    else result = await store.revertChangeset(id, filePath, proposalRevision);
    if (result === false || !current()) return;
    const label = fileReviewLabel(item.kind);
    const verb = action === 'restore' ? '已恢复' : action === 'accept'
      ? (item.applied ? '已保留' : '已') + label : (item.applied ? '已撤销' + label : '已放弃' + label + '提案');
    ui.toast(`${verb}「${filePath}」`);
  } catch (e) {
    if (!current()) return;
    ui.error(e.message || '操作失败，请重新核对文件。');
    if (action !== 'restore' && selection.value === key(item)) {
      if (e.status === 409 || e.status === 404) await loadPreview();
      else if (action === 'accept' || item.applied) {
        // 本地保存失败后保留草稿，等待用户主动重试，避免再次自动写入。
        preview.value = null;
        error.value = e.message || '请重新加载并核对文件。';
      }
    }
  } finally {
    if (seq === decision) submitting.value = false;
  }
}
</script>

<template>
  <div v-if="store.recentDeletions.length" class="deletion-history">
    <span>已删除 {{ store.recentDeletions.length }} 个文件</span>
    <el-button text size="small" :disabled="busy" @click="open(store.recentDeletions[0])">查看并恢复</el-button>
  </div>
  <el-dialog class="editor-file-review" :model-value="active && !!selected" :title="selected?.deleted ? '恢复已删文件' : '审核文件' + operation"
    :width="selected?.kind === 'replace' ? 'min(1160px, calc(100vw - 24px))' : 'min(940px, calc(100vw - 24px))'"
    align-center append-to-body destroy-on-close :close-on-click-modal="false"
    :show-close="!submitting" :close-on-press-escape="!submitting" @update:model-value="!$event && close()">
    <div v-if="selected" class="file-review" :class="{ 'deletion-review': selected.kind === 'delete' }">
      <nav v-if="items.length > 1" class="review-list" aria-label="逐个审核文件">
        <strong>{{ pending.length }} 项待审核</strong>
        <button v-for="item in items" :key="key(item)" type="button" :aria-current="key(item) === selection"
          :disabled="busy" @click="open(item)">
          <bdi class="mono">{{ item.filePath }}</bdi>
          <small>{{ item.deleted || item.applied ? '已' : '待' }}{{ fileReviewLabel(item.kind) }} · #{{ item.id }}</small>
        </button>
      </nav>
      <section class="review-detail">
        <p v-if="store.project?.name" class="muted">项目「{{ store.project.name }}」</p>
        <strong class="review-path mono"><bdi>{{ selected.filePath }}</bdi></strong>
        <p v-if="selected.deleted" role="status">此文件已删除。本次打开项目期间可以恢复到原路径，已有同名文件时不会覆盖。</p>
        <template v-else>
          <p v-if="selected.applied" role="status">项目已{{ operation }}此文件。{{ selected.kind === 'add' ? '撤销将移除这个文件。' : '撤销将恢复替换前的文件。' }}</p>
          <p v-else-if="selected.kind === 'delete'" class="warning">确认后会从项目中删除整个文件。关闭窗口将保留待审提案。</p>
          <p v-else>{{ selected.kind === 'add' ? '确认后将把此文件添加到项目。' : '确认后将用“替换后”的内容覆盖项目中的原文件。' }}</p>
          <p v-if="loading" role="status">正在核对文件…</p>
          <p v-else-if="error || preview?.conflict" role="alert" class="warning">
            {{ error || preview.conflictReason || '文件已变化，请重新核对后再处理。' }}
            <el-button size="small" :disabled="busy" @click="loadPreview">重新加载</el-button>
          </p>
          <template v-else-if="preview">
            <div v-if="preview.binary" class="snapshots" :class="{ compare: snapshots.length === 2 }">
              <figure v-for="snapshot in snapshots" :key="snapshot.url">
                <figcaption>
                  <strong>{{ snapshot.label }}</strong>
                  <span class="muted">{{ fmtBytes(snapshot.bytes) }}</span>
                </figcaption>
                <div class="binary-preview">
                  <FilePreview :project-id="store.projectId" :path="selected.filePath" :snapshot-url="snapshot.url"
                    @snapshot-state="onSnapshotState" />
                </div>
              </figure>
            </div>
            <template v-else>
              <p class="muted">文本文件 · {{ fmtBytes(preview.beforeBytes ?? selected.beforeBytes ?? 0) }}</p>
              <pre class="deletion-text" aria-label="将删除的原文">{{ preview.before || '（空文件）' }}</pre>
            </template>
            <p v-if="snapshotFailed" class="warning" role="alert">
              文件预览不完整，请重新加载后核对。
              <el-button size="small" :disabled="busy" @click="loadPreview">重新加载</el-button>
            </p>
          </template>
          <p v-if="hasDraft" class="warning" role="alert">文件还有手改草稿，请先处理草稿再审核。</p>
        </template>
        <p v-if="store.editingLocked" class="muted">当前处于只读或审阅模式，无法操作。</p>
      </section>
    </div>
    <template #footer>
      <div v-if="selected" class="review-actions">
        <label v-if="!selected.deleted && canConfirm" class="review-check" :class="{ 'deletion-check': selected.kind === 'delete' }">
          <input type="checkbox" v-model="checked" />
          {{ selected.kind === 'delete' ? '我已核对路径，要删除整个文件' : '我已核对文件路径和内容' }}
        </label>
        <el-button :disabled="submitting" @click="close">{{ pending.length ? '稍后处理' : '关闭' }}</el-button>
        <el-button v-if="selected.deleted" type="primary" :disabled="locked" @click="decide('restore')">恢复文件</el-button>
        <template v-else>
          <el-button :disabled="locked || (selected.applied && (!checked || !canConfirm))"
            :type="selected.applied ? 'danger' : 'default'" plain @click="decide('revert')">
            {{ selected.applied ? '撤销' + operation : selected.kind === 'delete' ? '保留文件' : '放弃' + operation }}
          </el-button>
          <el-button :type="selected.kind === 'delete' ? 'danger' : 'primary'"
            :disabled="!canConfirm || !checked" @click="decide('accept')">{{ selected.applied ? '保留' : '确认' }}{{ operation }}</el-button>
        </template>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
:global(.el-dialog.editor-file-review) {
  display: flex;
  flex-direction: column;
  margin: auto;
  max-height: calc(100dvh - 24px);
}
:global(.editor-file-review > .el-dialog__body) {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
}
.review-list, .review-detail, .snapshots figure { min-width: 0; }
.review-list button { overflow-wrap: anywhere; }
.deletion-history, .review-actions, .review-check { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.deletion-history { padding: 3px 12px; flex: none; border-bottom: 1px solid var(--border); background: var(--bg2); font-size: 12px; }
.file-review { display: flex; gap: 16px; max-height: 62dvh; overflow: auto; overflow-wrap: anywhere; color: var(--fg); }
.review-list { display: flex; flex-direction: column; gap: 5px; flex: 0 0 23%; overflow-y: auto; padding-right: 6px; }
.review-list strong { padding: 4px 8px; font-size: 13px; }
.review-list button { display: grid; gap: 4px; padding: 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; cursor: pointer; text-align: left; color: inherit; }
.review-list button:hover { background: var(--bg-hover); }
.review-list button[aria-current="true"] { border-color: var(--accent); background: var(--accent-soft); }
.review-list small { color: var(--fg-muted); }
.review-detail { flex: 1; min-width: 0; overflow-y: auto; }
.review-path { display: block; font-size: 15px; white-space: pre-wrap; }
.review-detail p { margin: 8px 0; }
.warning { color: var(--danger); }
.snapshots { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); }
.snapshots.compare { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.snapshots figure { margin: 0; }
.snapshots figcaption { display: flex; align-items: center; justify-content: space-between; font-size: 13px; padding: 6px 0; }
.binary-preview, .deletion-text { border-radius: 6px; border: 1px solid var(--border); overflow: auto; }
.binary-preview { height: clamp(200px, 40dvh, 520px); }
.deletion-text { max-height: 34dvh; padding: 10px; margin: 0; white-space: pre-wrap; tab-size: 4; font: 12px/1.65 var(--mono); background: var(--danger-soft); }
.review-actions { width: 100%; min-width: 0; justify-content: flex-end; }
.review-actions .el-button { margin-left: 0; }
.review-check { margin-right: auto; cursor: pointer; font-size: 13px; }
.review-check input { accent-color: var(--accent); }
.deletion-check input { accent-color: var(--danger); }
@media (max-width: 720px) {
  .file-review { flex-direction: column; gap: 10px; }
  .review-list { flex: none; max-height: 17dvh; }
  .review-detail { flex: 1 0 auto; }
  .snapshots.compare { grid-template-columns: minmax(0, 1fr); }
  .review-check { width: 100%; }
}
@media (max-width: 520px), (max-height: 520px) {
  :global(.el-dialog.editor-file-review) { --el-dialog-padding-primary: 12px; }
  :global(.editor-file-review > .el-dialog__header) { padding-bottom: 8px; }
  :global(.editor-file-review > .el-dialog__body) { padding-block: 8px; }
  :global(.editor-file-review > .el-dialog__footer) { padding-top: 8px; }
  .review-actions { gap: 6px; }
  .review-actions .el-button { padding-inline: 8px; }
  .review-check { flex-wrap: nowrap; text-align: left; }
}
</style>
