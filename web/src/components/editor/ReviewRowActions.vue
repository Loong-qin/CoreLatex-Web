<script setup>
import { computed } from 'vue';
import { useEditorStore } from '../../stores/editor.js';

const props = defineProps({ item: { type: Object, required: true }, busy: Boolean, details: Boolean });
const emit = defineEmits(['open', 'resolve']);
const store = useEditorStore();
const deletion = computed(() => props.item.kind === 'delete');
const draft = computed(() => store.reviewDrafts.get(props.item.filePath));
const locked = computed(() => props.busy || store.editingLocked || (!props.item.kind && draft.value?.stale));

function decide(action, event) {
  // 第一条提交后下一条可能移到同一位置，忽略双击的第二次点击。
  if (event?.detail > 1 || locked.value) return;
  emit('resolve', action, props.item);
}
</script>

<template>
  <span class="row-actions">
    <el-button v-if="details" size="small" text :disabled="busy" @click="emit('open', item)">查看详情</el-button>
    <el-button size="small" :disabled="locked || !!(item.kind && item.applied && draft)"
      @click="decide('revert', $event)">{{ deletion ? '保留文件' : '撤销' }}</el-button>
    <el-button size="small" :type="deletion ? 'danger' : 'primary'" plain :disabled="locked || !!(item.kind && draft)"
      :aria-label="(deletion ? '批准删除 ' : '应用 ') + item.filePath"
      @click="decide('accept', $event)">{{ deletion ? '批准删除' : '应用' }}</el-button>
  </span>
</template>

<style scoped>
.row-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; justify-content: flex-end; margin-left: auto; }
.row-actions .el-button { margin-left: 0; padding-inline: 8px; }
.deletion-queue .row-actions .el-button { height: 30px; }
</style>
