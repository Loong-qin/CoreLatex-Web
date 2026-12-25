<script setup>
import { onDeactivated } from 'vue';

const props = defineProps({ modelValue: Boolean, width: { type: String, required: true }, title: { type: String, required: true } });
const emit = defineEmits(['update:modelValue']);

// A detached editor can remain alive in another project tab. Its teleported
// dialog must not cover the newly selected project.
onDeactivated(() => { if (props.modelValue) emit('update:modelValue', false); });
</script>

<template>
  <el-dialog class="diff-dialog" modal-class="diff-dialog-overlay" append-to-body align-center destroy-on-close
    :width="width" :title="title" :model-value="modelValue"
    @update:model-value="emit('update:modelValue', $event)">
    <template #header="{ titleId, titleClass }">
      <span :id="titleId" :class="titleClass" :title="title">{{ title }}</span>
    </template>
    <slot />
    <template #footer><slot name="footer" /></template>
  </el-dialog>
</template>

<style>
/* The overlay and the dialog content are rendered by Element Plus under body.
   Scope these rules to diff dialogs, leaving all other dialogs unchanged. */
.diff-dialog-overlay, .diff-dialog-overlay > .el-overlay-dialog { overflow: hidden; }
.el-dialog.diff-dialog {
  display: flex;
  flex-direction: column;
  margin: auto;
  min-width: 0;
  max-height: calc(100vh - 32px);
  max-height: calc(100dvh - 32px);
}
.diff-dialog > .el-dialog__header, .diff-dialog > .el-dialog__footer { flex: none; min-width: 0; }
.diff-dialog > .el-dialog__header.show-close { padding-right: 42px; padding-bottom: 12px; }
.diff-dialog .el-dialog__title {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-height: 1.4;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.diff-dialog > .el-dialog__body {
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-wrap: anywhere;
  overscroll-behavior: contain;
  padding-block: 14px;
  scrollbar-width: thin;
}
.diff-dialog > .el-dialog__footer { padding-top: 12px; }
.diff-dialog :is(.diff-body pre, .proposal-row code) {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 4;
}
@media (max-width: 560px), (max-height: 420px) {
  .el-dialog.diff-dialog { --el-dialog-padding-primary: 10px; }
  .diff-dialog .el-dialog__title { font-size: 15px; }
  .diff-dialog > .el-dialog__header.show-close { padding-bottom: 8px; }
  .diff-dialog > .el-dialog__body { padding-block: 8px; }
  .diff-dialog > .el-dialog__footer { padding-top: 8px; }
}
@media (max-height: 300px) {
  .diff-dialog .el-dialog__title { -webkit-line-clamp: 1; }
  .diff-dialog > .el-dialog__footer { display: none; }
}
</style>
