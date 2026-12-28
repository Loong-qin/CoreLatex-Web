<script setup>
// 合并更改条：按文件聚合展示待确认修改（滚动基线模型）。
// 审查 = 在编辑区内显示 基线 vs 当前文档 的行内 diff；逐块 保存/撤销；
// 全部处理完自动接受变更集；新一轮 agent 修改自动并入同一条审阅。
import { ref, computed, watch, onBeforeUnmount } from 'vue';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { api, fmtBytes } from '../../api.js';
import { reviewHunksFor } from '../../lib/diffDecorations.js';
import { buildDiffRows } from '../../lib/diffRows.js';
import { fileReviewKind, fileReviewLabel, groupPendingChangesetFiles, reviewBatchKey } from '../../lib/changesetUtils.js';
import { useProjectContext } from '../../lib/projectContext.js';
import FileReview from './FileReview.vue';
import ReviewRowActions from './ReviewRowActions.vue';
import DiffDialog from './DiffDialog.vue';

const store = useEditorStore();
const ui = useUiStore();
const context = useProjectContext();

const busy = ref(false);
const otherBusy = computed(() => busy.value || !!store.reviewBusy || !!store.diffReview?.busy);
const operationBusy = computed(() => otherBusy.value || !!fileReview.value?.submitting);

// 按文件聚合所有未确认变更集的修改（同文件多轮修改合并为一个审阅条目）
const fileGroups = computed(() => groupPendingChangesetFiles(store.pendingChangesets));
const fileReview = ref(null);
const fileReviews = computed(() => fileGroups.value.flatMap(g => g.fileReviews));
const reviewSize = item => item.kind === 'replace'
  ? `${fmtBytes(item.beforeBytes ?? 0)} → ${fmtBytes(item.afterBytes ?? 0)}`
  : fmtBytes((item.kind === 'add' ? item.afterBytes : item.beforeBytes) ?? 0);
const deleteCount = computed(() => fileReviews.value.filter(item => item.kind === 'delete').length);
const batchHint = computed(() => deleteCount.value
  ? `应用全部待审更改，包括删除 ${deleteCount.value} 个文件` : '应用全部待审更改');
const batchLocked = computed(() => store.editingLocked || operationBusy.value || hasDraftConflict.value);
const canApply = computed(() => !batchLocked.value && !fileReviews.value.some(item => store.reviewDrafts.has(item.filePath)));
const canRevert = computed(() => !batchLocked.value && !fileReviews.value.some(item => item.applied && store.reviewDrafts.has(item.filePath)));
const staleDrafts = computed(() => [...store.reviewDrafts].filter(([, draft]) => draft.stale));
const draftCount = path => Object.keys(store.reviewDrafts.get(path)?.edits || {}).length;
const hasDraftConflict = computed(() => fileGroups.value.some(g => g.changesetIds.length && store.reviewDrafts.get(g.filePath)?.stale));
const editableReview = computed(() => {
  const dr = store.diffReview;
  return dr?.applied && dr.reviewProof && dr.filePath === store.activeFile && dr.hunks.some(h => h.adds)
    && !store.editingLocked && !store.diffReviewSyncing && !store.reviewDrafts.get(dr.filePath)?.stale;
});

function downloadDraft(path, draft) {
  const text = Object.entries(draft.edits).map(([i, value]) => `第 ${Number(i) + 1} 处修改\n${value}`).join('\n\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  link.download = `${path.split('/').pop()}-审阅草稿.txt`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
async function clearDraft(path, draft) {
  if (await ui.confirm('清除后无法找回这份手改内容。需要保留时请先下载草稿。', '清除旧版草稿', { confirmText: '清除' })
    && store.reviewDrafts.get(path) === draft) store.clearStaleReviewDraft(path);
}

async function run(fn, msg, onConflict) {
  if (operationBusy.value) return false;
  const { projectId, projectVersion } = store;
  busy.value = true;
  try {
    if (await fn() === false) return false;
    if (!store.isCurrentProject(projectId, projectVersion)) return false;
    await store.loadPendingChangesets();
    if (!store.isCurrentProject(projectId, projectVersion)) return false;
    if (msg) ui.toast(msg);
    return true;
  } catch (e) {
    if (store.isCurrentProject(projectId, projectVersion)) {
      await store.loadPendingChangesets();
      if (!store.isCurrentProject(projectId, projectVersion)) return false;
      if (store.diffReview) await store.refreshDiffReview({ quiet: true });
      if (!store.isCurrentProject(projectId, projectVersion)) return false;
      if (e.status === 409 && onConflict) await onConflict(e);
      else if (e.reviewProposal) await openPendingProposal(e.reviewProposal.filePath);
      else ui.error(e.message || '操作失败，请重新核对待审列表。');
    }
    return false;
  } finally {
    busy.value = false;
  }
}

// 顶栏和弹窗共用同一份列表、同一批操作。只有主动放弃人工草稿时额外提示。
function resolveAll(action, group = null) {
  const { projectId, projectVersion } = store;
  const active = () => store.isCurrentProject(projectId, projectVersion) && (context?.active.value ?? true);
  const groups = group ? [group] : fileGroups.value;
  const edited = groups.filter(g => g.changesetIds.length).map(g => g.filePath);
  const reverting = action === 'revert';
  const scope = group ? `「${group.filePath}」的修改` : '全部待审修改';
  const message = (reverting ? '已撤销' : '已应用') + scope;
  return run(async () => {
    if (!active() || !groups.length) return false;
    if (reverting && edited.some(draftCount)) {
      const key = reviewBatchKey(store.pendingChangesets);
      const ok = await ui.confirm(`撤销${scope}也会丢弃其中的手改草稿。确定继续？`,
        '撤销手改草稿', { confirmText: group ? '撤销' : '全部撤销', type: 'warning' });
      if (!ok || !active()) return false;
      if (key !== reviewBatchKey(store.pendingChangesets)) throw new Error('待审列表已变化，请重新核对。');
    }
    const done = await store.resolvePendingChangesets(action, { filePath: group?.filePath, isActive: active });
    if (done === false || !active()) return false;
    if (!edited.length) return;
    if (!group || store.diffReview?.filePath === group.filePath) store.closeDiffReview();
    if (!reverting) return;
    // 撤销 AI 新建的正文文件后同步关闭对应标签。
    const paths = new Set();
    const walk = nodes => nodes.forEach(n => {
      if (n.children) walk(n.children);
      else if (n.path) paths.add(n.path);
    });
    walk(store.tree || []);
    for (const f of edited) {
      if (store.openFiles.includes(f) && !f.startsWith('_workspace/') && !paths.has(f)) store.closeFile(f);
    }
  }, message);
}

function openTextDetails(group) {
  if (group.proposalIds.length) return openProposals(group);
  if (reviewingFile(group)) store.openFile(group.filePath);
  else return openDiff(group);
}

// 审查：在编辑区内直接展示行内 diff（仅非审阅态显示入口，审阅中靠 ‹ › 切换修改块）；
// 审阅态存在但修改块为空（如热更新后的残留状态）→ 点「全部保存」退出后可重新进入审阅。
async function openDiff(g) {
  if (g.binary || operationBusy.value) return;
  let ok;
  try {
    ok = await store.openDiffReview(g.appliedIds, g.filePath, true);
  } catch (e) {
    ui.error(e.message || '进入审阅失败');
    return;
  }
  if (ok === false) ui.toast('该文件没有待确认的修改');
}

const resolveBinary = (g, accept) => run(() => store.resolvePendingChangesets(accept ? 'accept' : 'revert', {
  filePath: g.filePath, appliedOnly: true,
}), accept ? '已保留文件' : '已撤销文件修改', () => ui.error('文件已变化，未能完成此操作。'));

const reviewLocked = computed(() => store.editingLocked || store.diffReviewSyncing || (store.diffReview?.hunkIdx ?? -1) < 0
  || store.diffReview?.filePath !== store.activeFile || store.reviewDrafts.get(store.diffReview?.filePath)?.stale);

const reviewingFile = (g) => g.appliedIds.length > 0 && store.diffReview?.filePath === g.filePath;

// 未应用提案在对话框中展示应用前后的差异。
const proposalReview = ref({ visible: false, filePath: '', loading: false, items: [] });
let proposalRequest = 0;
function closeProposals() {
  ++proposalRequest;
  proposalReview.value = { visible: false, filePath: '', loading: false, items: [] };
}
watch(() => [store.projectId, store.projectVersion], closeProposals);
onBeforeUnmount(closeProposals);
async function openPendingProposal(filePath) {
  const group = fileGroups.value.find(item => item.filePath === filePath && item.proposalIds.length);
  if (group) await openProposals(group, true);
  else closeProposals();
}
async function openProposals(g, updated = false) {
  const request = ++proposalRequest;
  const { projectId, projectVersion } = store;
  proposalReview.value = { visible: true, filePath: g.filePath, loading: true, updated, items: [] };
  try {
    const diffs = await store.loadProposalDiffs(g.proposalIds, g.filePath);
    if (request !== proposalRequest || !store.isCurrentProject(projectId, projectVersion)) return;
    if (diffs.some(fileReviewKind)) {
      closeProposals();
      await store.loadPendingChangesets();
      return;
    }
    proposalReview.value.items = diffs.map(({ id, proposalRevision, binary, beforeBytes, afterBytes, before, after, reviewedContentHash }) => {
      const target = { id, proposalRevision: proposalRevision ?? 0 };
      return binary ? { ...target, binary, beforeBytes, afterBytes }
        : { ...target, reviewedContentHash, ...buildDiffRows(before, after) };
    });
  } catch (e) {
    if (request === proposalRequest && store.isCurrentProject(projectId, projectVersion)) {
      ui.error(e.message || '加载提案失败');
      closeProposals();
    }
  } finally {
    if (request === proposalRequest) proposalReview.value.loading = false;
  }
}
async function resolveProposal(item, accept) {
  const request = proposalRequest;
  const filePath = proposalReview.value.filePath;
  const submit = accept
    ? () => store.acceptChangeset(item.id, filePath, item.proposalRevision, item.reviewedContentHash)
    : () => store.revertChangeset(item.id, filePath, item.proposalRevision);
  const ok = await run(submit, accept ? '提案已应用' : '提案已放弃', async () => {
    if (request === proposalRequest) await openPendingProposal(filePath);
  });
  if (!ok || request !== proposalRequest) return;
  proposalReview.value.items = proposalReview.value.items.filter((i) => i.id !== item.id);
  if (!proposalReview.value.items.length) closeProposals();
}
async function applyForInlineReview(g) {
  if (g.binary || operationBusy.value || !g.proposalIds.length) return;
  // 同一路径的多份提案可能互相冲突，先对照差异，再选择具体版本。
  if (g.proposalIds.length > 1) return openProposals(g);
  await run(
    () => store.applyProposalForReview(g.proposalIds, g.filePath),
    '已应用并进入逐条审查',
    () => openPendingProposal(g.filePath),
  );
}
async function applyProposalItemForReview(item) {
  const request = proposalRequest;
  const filePath = proposalReview.value.filePath;
  const ok = await run(
    () => store.applyProposalForReview([item.id], filePath, { [item.id]: item.proposalRevision }),
    '已应用并进入逐条审查',
    async () => {
      if (request === proposalRequest) await openPendingProposal(filePath);
    },
  );
  if (!ok || request !== proposalRequest) return;
  closeProposals();
}

// 审阅中的计数 = 剩余未处理的修改块统计（保存/撤销都会实时扣减）
const reviewStats = computed(() => {
  const dr = store.diffReview;
  const adds = (dr?.hunks || []).reduce((a, h) => a + h.adds, 0);
  const dels = (dr?.hunks || []).reduce((a, h) => a + h.dels, 0);
  return { adds, dels };
});
const displayCounts = (g) => {
  if (g.applied && reviewingFile(g)) return reviewStats.value;
  // 优先用按审阅基线重算的真实数量（与进入审查后的口径一致）
  const real = g.applied && trueCounts.value[g.filePath];
  return real || { adds: g.adds, dels: g.dels };
};

// 按审阅基线重算每个文件的真实差异量：变更集创建时记录的统计与实际
// 行内 diff 口径可能不一致，以「基线 vs 当前文档」的重算结果为准
const trueCounts = ref({});
let statsSeq = 0;
watch([() => store.projectId, () => store.projectVersion, fileGroups, () => store.diffReview?.filePath], async ([projectId, projectVersion, groups, reviewingPath]) => {
  const seq = ++statsSeq;
  trueCounts.value = {};
  for (const g of groups) {
    if (!g.applied || g.binary) continue; // 未应用提案的统计来自 before/after，不能以当前磁盘代替
    if (g.filePath === reviewingPath) continue; // 当前文件直接显示审阅响应里的剩余修改量。
    try {
      const baseResp = await api.get(`/api/projects/${projectId}/review/base?file=${encodeURIComponent(g.filePath)}`);
      if (seq !== statsSeq || !store.isCurrentProject(projectId, projectVersion)) return;
      const base = baseResp.base ?? '';
      const text = baseResp.current;
      if (typeof text !== 'string') continue;
      const hunks = reviewHunksFor(base, text);
      const stats = {
        adds: hunks.reduce((a, h) => a + h.adds, 0),
        dels: hunks.reduce((a, h) => a + h.dels, 0),
      };
      if (seq !== statsSeq || !store.isCurrentProject(projectId, projectVersion)) return;
      trueCounts.value = { ...trueCounts.value, [g.filePath]: stats };
    } catch { /* 单个文件重算失败时回退展示变更集统计 */ }
  }
}, { immediate: true });
onBeforeUnmount(() => { ++statsSeq; });

// 文件列表折叠态：默认展开但限高内部滚动，避免文件过多时无限撑高、压缩编辑区。
const collapsed = ref(false);
const totals = computed(() => fileGroups.value.reduce((acc, g) => {
  if (g.binary) return acc;
  const c = displayCounts(g);
  acc.adds += c.adds; acc.dels += c.dels;
  return acc;
}, { adds: 0, dels: 0 }));
// 进入某文件的行内审阅或有新待审提案提交时自动展开，确保审阅入口立即可见。
watch(() => store.diffReview?.filePath, (path) => { if (path) collapsed.value = false; });
watch(() => store.lastSubmittedProposalSeq, (seq) => { if (seq > 0) collapsed.value = false; });
watch(() => store.proposalReviewRequest, async (req) => {
  if (!req) return;
  store.clearProposalReviewRequest();
  if (operationBusy.value || context?.active.value === false) return;
  collapsed.value = false;
  const groups = fileGroups.value;
  const target = req.filePath ? groups.find(g => g.filePath === req.filePath) : groups[0];
  if (!target) return;
  const multipleRows = groups.length > 1 || target.fileReviews.length > 1
    || (target.fileReviews.length && target.changesetIds.length);
  if (!req.filePath && multipleRows) fileReview.value?.showQueue();
  else if (target.fileReviews.length) fileReview.value?.open(target.fileReviews[0]);
  else if (target.proposalIds.length) await openProposals(target);
});
</script>

<template>
  <div v-for="[path, draft] in staleDrafts" :key="path" class="draft-alert" role="alert">
    <span>{{ path }} 的审阅版本已变化。旧草稿未写入，请下载核对后清除。</span>
    <el-button size="small" @click="downloadDraft(path, draft)">下载草稿</el-button>
    <el-button size="small" :disabled="operationBusy" @click="clearDraft(path, draft)">清除旧草稿</el-button>
  </div>
  <div v-if="fileGroups.length" class="changeset-bar">
    <div class="cs-head">
      <button class="cs-toggle" type="button" :aria-expanded="!collapsed" aria-controls="cs-list" :title="collapsed ? '展开文件列表' : '折叠文件列表'" @click="collapsed = !collapsed">
        <svg class="cs-chevron" :class="{ collapsed }" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <span class="cs-title">合并更改</span>
      <span v-if="editableReview" class="muted cs-mode" title="红色原文和未改动的行只读。手改草稿保留后才写入正文并参与编译。">仅绿色区域可编辑</span>
      <span v-else-if="!fileReviews.length" class="muted cs-mode">{{ fileGroups.some((g) => !g.applied) ? '含待应用提案' : '已应用，待审阅' }}</span>
      <span v-if="deleteCount" class="cs-mode dels">待删除 {{ deleteCount }} 个文件</span>
      <span v-if="!deleteCount || deleteCount !== fileGroups.length || totals.adds || totals.dels" class="cs-summary muted">共 {{ fileGroups.length }} 个文件<template v-if="totals.adds || totals.dels"> · <span class="adds mono">+{{ totals.adds }}</span> <span class="dels mono">-{{ totals.dels }}</span></template></span>
      <span class="cs-actions">
        <el-button v-if="store.diffReview" text size="small" :disabled="operationBusy" title="暂存手改草稿，返回正文编辑。修改正文后需重新核对草稿。" @click="store.closeDiffReview()">退出审阅</el-button>
        <el-button text :type="deleteCount ? 'default' : 'danger'" size="small" :disabled="!canRevert"
          @click="resolveAll('revert')">全部撤销</el-button>
        <el-button :type="deleteCount ? 'danger' : 'primary'" size="small" :disabled="!canApply"
          :title="batchHint" @click="resolveAll('accept')">全部应用</el-button>
      </span>
    </div>
    <div v-show="!collapsed" id="cs-list" class="cs-list">
    <div v-for="g in fileGroups" :key="g.filePath" class="cs-file" :class="{ reviewing: reviewingFile(g) }">
      <span class="file-icon">{}</span>
      <span class="file-path mono" :title="g.filePath">{{ g.filePath }}</span>
      <span v-if="draftCount(g.filePath) && !store.reviewDrafts.get(g.filePath).stale" class="draft-note">
        手改 {{ draftCount(g.filePath) }} 处 · {{ store.reviewDraftStorageError ? '仅存于内存' : '保留后写入' }}
      </span>
      <el-tag v-for="item in g.fileReviews" :key="item.id" size="small" :type="item.kind === 'delete' ? 'danger' : 'warning'" effect="plain" class="badge">{{ item.applied ? '已' : '待' }}{{ fileReviewLabel(item.kind) }}</el-tag>
      <el-tag v-if="g.changesetIds.length" size="small" type="warning" effect="plain" class="badge">{{ g.applied ? '已应用' : g.appliedIds.length ? '部分待应用' : '待应用' }}</el-tag>
      <span v-if="!g.changesetIds.length" class="muted">{{ reviewSize(g.fileReviews[0]) }}</span>
      <span v-else-if="g.binary" class="muted">二进制文件 · {{ fmtBytes(g.beforeBytes ?? 0) }} → {{ fmtBytes(g.afterBytes ?? 0) }}</span>
      <template v-else><span class="adds mono">+{{ displayCounts(g).adds }}</span><span class="dels mono">-{{ displayCounts(g).dels }}</span></template>
      <template v-if="g.binary && g.appliedIds.length">
        <el-button size="small" :disabled="operationBusy" @click="resolveBinary(g, false)">撤销文件</el-button>
        <el-button size="small" type="primary" :disabled="operationBusy" @click="resolveBinary(g, true)">保留文件</el-button>
      </template>
      <span v-if="reviewingFile(g) && store.diffReviewSyncing" class="muted" role="status">正在同步审阅…</span>
      <!-- 审阅中：修改块导航 + 逐条确认 -->
      <span v-if="reviewingFile(g) && store.diffReview?.hunks?.length" class="rev-nav">
        <button class="rev-btn" :disabled="operationBusy || store.diffReviewSyncing" title="上一处修改" aria-label="上一处修改" @click="store.navDiffHunk(-1)">‹</button>
        <span class="rev-pos mono" :class="{ 'rev-current': !store.diffReviewSyncing && store.diffReview.hunkIdx >= 0 }" aria-live="polite">
          <template v-if="store.diffReviewSyncing">剩余 {{ store.diffReview.hunks.length }} 处</template>
          <template v-else>{{ (store.diffReview.hunkIdx ?? -1) + 1 }}/{{ store.diffReview.hunks.length }}</template>
        </span>
        <button class="rev-btn" :disabled="operationBusy || store.diffReviewSyncing" title="下一处修改" aria-label="下一处修改" @click="store.navDiffHunk(1)">›</button>
      </span>
      <span v-if="reviewingFile(g) && store.diffReview?.applied && store.diffReview?.hunks?.length" class="hunk-actions">
        <el-button size="small" type="primary" plain title="保留当前修改，包括这处手改的内容"
          :disabled="operationBusy || reviewLocked" @click="store.saveCurrentHunk()">保留此修改</el-button>
        <el-button size="small" type="warning" plain title="撤销这处 AI 修改和手改草稿，恢复原文"
          :disabled="operationBusy || reviewLocked" @click="store.revertCurrentHunk()">撤销此修改</el-button>
      </span>
      <el-button v-if="!g.binary && g.appliedIds.length && !reviewingFile(g)" size="small" :disabled="operationBusy" @click="openDiff(g)">{{ g.proposalIds.length ? '审查已应用' : '审查' }}</el-button>
      <el-button v-if="!g.binary && g.proposalIds.length" size="small" type="primary" plain :disabled="operationBusy" @click="applyForInlineReview(g)">逐条审查</el-button>
      <el-button v-if="g.proposalIds.length" size="small" :disabled="operationBusy" @click="openProposals(g)">审查提案</el-button>
      <ReviewRowActions v-if="g.fileReviews.length === 1" :item="g.fileReviews[0]" :busy="operationBusy" details
        @open="fileReview.open($event)" @resolve="(action, item) => fileReview.decide(action, item)" />
      <el-button v-else-if="g.fileReviews.length" size="small" type="primary" plain :disabled="operationBusy" @click="fileReview.open(g.fileReviews[0])">审核{{ g.fileReviews.length > 1 ? '文件' : fileReviewLabel(g.fileReviews[0].kind) }}</el-button>
      <ReviewRowActions v-else-if="!g.binary && !reviewingFile(g)" :item="g" :busy="operationBusy" @resolve="resolveAll" />
    </div>
    </div>
  </div>
  <DiffDialog v-model="proposalReview.visible" :title="'审查提案 · ' + proposalReview.filePath" width="min(1000px, 94vw)" @closed="closeProposals">
    <div class="proposal-path mono">{{ proposalReview.filePath }}</div>
    <p v-if="proposalReview.loading" class="muted" role="status">正在加载提案…</p>
    <p v-else-if="proposalReview.updated" class="muted proposal-note" role="status">提案预览已更新，请核对当前差异。</p>
    <section v-for="item in proposalReview.items" :key="item.id" class="proposal-item">
      <div class="proposal-head">
        <span>提案 #{{ item.id }}</span>
        <span v-if="item.binary" class="muted">二进制文件 · {{ fmtBytes(item.beforeBytes ?? 0) }} → {{ fmtBytes(item.afterBytes ?? 0) }}</span>
        <template v-else><span class="adds mono">+{{ item.adds }}</span><span class="dels mono">-{{ item.dels }}</span></template>
        <el-button size="small" :disabled="operationBusy" @click="resolveProposal(item, false)">放弃此提案</el-button>
        <el-button v-if="!item.binary && !item.reviewedContentHash" size="small" type="primary" plain :disabled="operationBusy" @click="applyProposalItemForReview(item)">应用并逐条审查</el-button>
        <el-button type="primary" size="small" :disabled="operationBusy" @click="resolveProposal(item, true)">应用此提案</el-button>
      </div>
      <p v-if="item.reviewedContentHash" class="muted proposal-note">这处正文也已被编辑，应用将写入下方展示的内容。</p>
      <div v-if="!item.binary" class="proposal-diff" aria-label="提案只读差异">
        <div v-for="(row, index) in item.rows" :key="index" class="proposal-row" :class="row.type">
          <span class="line-no">{{ row.oldNo ?? '' }}</span><span class="line-no">{{ row.newNo ?? '' }}</span>
          <span class="diff-sign">{{ row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' ' }}</span><code>{{ row.text }}</code>
        </div>
      </div>
    </section>
    <template #footer><el-button @click="closeProposals">关闭</el-button></template>
  </DiffDialog>
  <FileReview ref="fileReview" :pending="fileReviews" :groups="fileGroups" :busy="otherBusy"
    :can-apply="canApply" :can-revert="canRevert" @resolve-all="resolveAll" @open-text="openTextDetails" />
</template>

<style scoped>
.draft-alert { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 12px; background: var(--bg2); font-size: 12px; overflow-wrap: anywhere; }
.draft-note { color: var(--accent); }
.changeset-bar {
  background: var(--bg2);
  border-bottom: 1px solid var(--border);
  flex: none;
}
.cs-head {
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px 4px;
}
.cs-head .el-button,
.cs-file .el-button {
  margin-left: 0;
}
.cs-title {
  font-weight: 600;
  font-size: 13px;
}
.cs-mode {
  font-size: 12px;
}
.cs-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex: none;
  padding: 0;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--fg-muted);
  cursor: pointer;
}
.cs-toggle:hover {
  background: var(--bg-hover);
  color: var(--fg);
}
.cs-chevron {
  transition: transform var(--motion-hover) var(--ease-standard);
}
.cs-chevron.collapsed {
  transform: rotate(-90deg);
}
.cs-summary {
  font-size: 12px;
  white-space: nowrap;
}
.cs-actions {
  display: inline-flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}
.cs-list {
  max-height: min(220px, 30vh);
  overflow-y: auto;
  padding: 2px 0 4px;
  scrollbar-width: thin;
  scrollbar-color: color-mix(in srgb, var(--fg-muted) 38%, transparent) transparent;
}
.cs-list::-webkit-scrollbar {
  width: 8px;
}
.cs-list::-webkit-scrollbar-track {
  background: transparent;
}
.cs-list::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--fg-muted) 38%, transparent);
  border-radius: 4px;
}
.cs-list::-webkit-scrollbar-thumb:hover {
  background: color-mix(in srgb, var(--fg-muted) 60%, transparent);
}
.cs-file {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  column-gap: 8px;
  row-gap: 2px;
  padding: 4px 12px;
  border-radius: 6px;
  font-size: 12px;
}
.cs-file:has(.row-actions) { row-gap: 6px; }
.cs-file:has(.row-actions) .file-path { white-space: pre-wrap; overflow-wrap: anywhere; }
.cs-file.reviewing .file-path { flex-basis: 72px; }
.hunk-actions { display: inline-flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; margin-left: auto; }
.hunk-actions .el-button { padding-inline: 7px; }
.cs-file:hover {
  background: var(--bg-hover);
}
.cs-file.reviewing {
  background: rgba(76, 141, 255, 0.08);
}
.file-icon {
  color: var(--warn);
  font-family: var(--mono);
  font-size: 11px;
  flex: none;
}
.file-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 可伸缩：窄面板先压缩路径宽度，挤压到下限后按钮才换行，保证操作钮始终留在面板内 */
  flex: 1 1 120px;
  min-width: 0;
}
.badge {
  flex: none;
}
.adds {
  color: var(--accent);
  flex: none;
}
.dels {
  color: var(--danger);
  flex: none;
}
.rev-nav {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.rev-btn {
  background: var(--bg3);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 12px;
  color: var(--fg);
  cursor: pointer;
}
.rev-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
.rev-pos {
  min-width: 34px;
  text-align: center;
  font-size: 11px;
  color: var(--fg-dim);
}
.proposal-note { margin-top: 0; }
.proposal-item + .proposal-item { margin-top: 18px; }
.proposal-path { margin-bottom: 10px; font-size: 12px; color: var(--fg-dim); overflow-wrap: anywhere; }
.proposal-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 8px; }
.proposal-head > span:first-child { margin-right: auto; }
.proposal-diff { overflow: clip; border: 1px solid var(--border); border-radius: 6px; font-family: var(--mono); font-size: 12px; }
.proposal-row { display: flex; line-height: 1.65; }
.proposal-row.add { background: rgba(40, 167, 69, 0.13); }
.proposal-row.del { background: rgba(220, 53, 69, 0.13); }
.proposal-row .line-no { width: 42px; flex: none; color: var(--fg-dim); text-align: right; padding-right: 8px; user-select: none; }
.diff-sign { width: 20px; flex: none; text-align: center; user-select: none; }
.proposal-row code { flex: 1; min-width: 0; padding-right: 12px; font: inherit; }

/* ---- visual refinement layer (presentation only) ---- */
.changeset-bar { border-bottom-color: color-mix(in srgb, var(--border) 78%, var(--bg2)); background: color-mix(in srgb, var(--warn-soft) 30%, var(--bg2)); }
.cs-title { display: inline-flex; align-items: center; font-weight: 650; letter-spacing: .01em; }
.cs-title::before { content: ''; width: 7px; height: 7px; border-radius: 50%; background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); margin-right: 8px; flex: none; }
.cs-mode { color: var(--fg-muted); }
.cs-file { border-radius: var(--radius-sm); transition: background-color var(--motion-hover) var(--ease-standard), box-shadow var(--motion-hover) var(--ease-standard); }
.cs-file.reviewing { background: var(--accent-soft); box-shadow: inset 2px 0 0 var(--accent); }
.file-icon { font-weight: 700; }
.adds { color: var(--success); font-weight: 650; font-variant-numeric: tabular-nums; }
.dels { color: var(--danger); font-weight: 650; font-variant-numeric: tabular-nums; }
.rev-btn { border-radius: 6px; transition: background-color var(--motion-hover) var(--ease-standard), border-color var(--motion-hover) var(--ease-standard), color var(--motion-hover) var(--ease-standard); }
.rev-btn:hover:not(:disabled) { background: var(--accent-soft); }
.rev-pos { font-variant-numeric: tabular-nums; }
.rev-pos.rev-current {
  color: var(--review-current);
  font-weight: 700;
  background: color-mix(in srgb, var(--review-current) 10%, transparent);
  border-radius: 4px;
  line-height: 20px;
}
.proposal-head { font-weight: 600; }
.proposal-head > span:first-child { letter-spacing: .01em; }
.proposal-diff { border-radius: var(--radius-sm); border-color: color-mix(in srgb, var(--border) 85%, var(--bg2)); scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--fg-muted) 38%, transparent) transparent; }
.proposal-row.add { background: var(--success-soft); }
.proposal-row.del { background: var(--danger-soft); }
.proposal-row.add code { color: color-mix(in srgb, var(--success) 78%, var(--fg)); }
.proposal-row.del code { color: color-mix(in srgb, var(--danger) 82%, var(--fg)); }
.proposal-row .line-no { color: var(--fg-muted); font-variant-numeric: tabular-nums; }
.proposal-row .line-no + .line-no { border-right: 1px solid color-mix(in srgb, var(--border) 65%, transparent); margin-right: 6px; }
.proposal-head .el-button { margin-left: 0; }
@container editor-center (max-width: 510px) {
  .cs-head, .cs-file, .draft-alert { padding-inline: 7px; gap: 4px 6px; }
  .cs-actions { gap: 4px; }
  .cs-actions .el-button { padding-inline: 6px; }
  .file-path { flex-basis: 90px; }
}
@media (max-width: 540px) {
  .proposal-head { gap: 6px; }
  .proposal-row .line-no { width: 32px; padding-right: 4px; }
  .diff-sign { width: 14px; }
  .proposal-row code { padding-right: 4px; }
}
@media (prefers-reduced-motion: reduce) {
  .cs-file, .rev-btn, .cs-chevron, .cs-toggle { transition: none; }
}
@media (forced-colors: active) {
  .changeset-bar { background: Canvas; }
  .cs-title::before { background: CanvasText; box-shadow: none; }
  .cs-file.reviewing { box-shadow: none; }
}
</style>
