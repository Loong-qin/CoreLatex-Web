<script setup>
import { computed, ref, useId, watch } from 'vue';
import { ElPopover } from 'element-plus';

const props = defineProps({
  usage: { type: Object, default: null },
  active: { type: Boolean, default: true },
  disabledReason: { type: String, default: '' },
  compacting: { type: Boolean, default: false },
  hasSummary: { type: Boolean, default: false },
});
const emit = defineEmits(['compact']);
const open = ref(false);
const trigger = ref(null);
const content = ref(null);
const compactHelpId = 'agent-context-compact-' + useId();
const isCompacted = computed(() => props.usage?.basis === 'compacted' && props.usage?.estimated === true);
const readingLabel = computed(() => isCompacted.value ? '压缩后预估占用' : '最近一次实测占用');
const readingDescription = computed(() => isCompacted.value ? '按系统提示、工具、摘要、原话摘录和剩余对话估算' : '最近一次有实测数据的已完成请求');
const emptyLabel = '暂无实测占用数据';
const percent = computed(() => props.usage ? props.usage.usedTokens / props.usage.maxTokens * 100 : null);
const fillPercent = computed(() => percent.value == null ? null : Math.min(100, percent.value));
const percentText = computed(() => {
  const value = percent.value;
  if (value == null) return '—';
  return value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`;
});
const triggerLabel = computed(() => props.usage ? `${readingDescription.value} ${percentText.value}` : emptyLabel);
const warning = computed(() => percent.value >= 80);
const formatTokens = count => `${Number((count / 1000).toFixed(3))}k tokens`;

watch(() => props.active, active => { if (!active) open.value = false; });

function focusContent() {
  if (open.value) content.value?.focus({ preventScroll: true });
}
function closeOnEscape(event) {
  if (!open.value) return;
  event.preventDefault();
  event.stopPropagation();
  open.value = false;
  trigger.value?.focus({ preventScroll: true });
}
function compact() {
  focusContent();
  emit('compact');
}
</script>

<template>
  <ElPopover v-model:visible="open" :disabled="!active" role="dialog" title="上下文窗口"
    trigger="click" placement="top-end" strategy="fixed" :offset="8" :boundaries-padding="10"
    width="min(260px, calc(100vw - 20px))" :show-arrow="false" :persistent="false"
    popper-class="agent-context-popover" @after-enter="focusContent">
    <template #reference>
      <button ref="trigger" type="button" class="context-trigger" :class="{ warning }"
        :title="open ? undefined : `上下文窗口 · ${triggerLabel}`" :aria-label="`上下文窗口，${triggerLabel}`"
        @keydown.esc="closeOnEscape">
        <span class="context-track context-trigger-track" aria-hidden="true">
          <span v-if="usage" class="context-fill" :style="{ width: `${fillPercent}%` }"></span>
        </span>
        <span class="context-trigger-value" aria-hidden="true">{{ percentText }}</span>
      </button>
    </template>

    <div ref="content" class="context-details" :class="{ warning }" tabindex="-1" @keydown.esc="closeOnEscape">
      <template v-if="usage">
        <div class="context-reading">
          <span :title="readingDescription">{{ readingLabel }}</span>
          <strong>{{ percentText }}</strong>
        </div>
        <div class="context-track" role="meter" :aria-label="readingDescription"
          aria-valuemin="0" aria-valuemax="100" :aria-valuenow="fillPercent" :aria-valuetext="percentText">
          <span class="context-fill" :style="{ width: `${fillPercent}%` }"></span>
        </div>
        <dl class="context-tokens">
          <div class="context-reading">
            <dt>{{ isCompacted ? '预估输入' : '实际输入' }}</dt><dd>{{ formatTokens(usage.usedTokens) }}</dd>
          </div>
          <div class="context-reading">
            <dt>窗口容量</dt><dd>{{ formatTokens(usage.maxTokens) }}</dd>
          </div>
        </dl>
      </template>
      <p v-else class="context-reading">{{ emptyLabel }}</p>
      <p v-if="hasSummary || usage?.hasSummary" class="context-summary-badge">已保留较早对话摘要。系统规则和当前项目设置会单独加载。</p>
      <p :id="compactHelpId" class="context-help">{{ disabledReason || '压缩会保留最近一轮，整理较早的对话并按空间附上用户原话。长期约定可在项目记忆中置顶。' }}</p>
      <button type="button" class="context-compact" :disabled="!!disabledReason || compacting"
        :aria-describedby="compactHelpId" @click="compact">
        {{ compacting ? '正在压缩…' : '压缩上下文' }}
      </button>
    </div>
  </ElPopover>
</template>

<style scoped>
.context-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--fg-dim);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
.context-trigger:hover, .context-trigger[aria-expanded='true'] { background: var(--bg-hover); color: var(--fg); }
.context-trigger-value { min-inline-size: 5ch; text-align: end; }
.context-trigger:focus-visible, .context-compact:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.context-track { display: block; height: 5px; border-radius: 999px; background: var(--border); overflow: hidden; }
.context-track.context-trigger-track { width: 24px; height: 4px; }
.context-fill { display: block; height: 100%; border-radius: inherit; background: var(--accent); }
.warning .context-fill { background: var(--warn); }
:global(.el-popper.agent-context-popover) {
  box-sizing: border-box;
  min-width: 0;
  max-height: calc(100dvh - 20px);
  overflow: auto;
  padding: 12px;
  border-radius: var(--radius-md);
}
:global(.agent-context-popover .el-popover__title) { margin-bottom: 9px; font-size: 13px; font-weight: 650; color: var(--fg); }
.context-details { outline: none; }
.context-reading { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 6px; font-size: 12px; color: var(--fg-dim); }
.context-reading strong, .context-reading dd { color: var(--fg); font-weight: 600; font-variant-numeric: tabular-nums; }
.context-tokens { margin: 8px 0 0; }
.context-tokens dd { margin: 0; }
.context-summary-badge { margin: 8px 0 0; padding: 5px 8px; border-radius: var(--radius-sm); background: var(--accent-soft); color: var(--accent); font-size: 11px; line-height: 1.45; }
.context-help { margin: 10px 0; color: var(--fg-dim); font-size: 12px; line-height: 1.55; }
.context-compact { width: 100%; min-height: 32px; font-size: 12px; }
@media (pointer: coarse) {
  .context-trigger, .context-compact { min-height: 40px; }
}
@media (forced-colors: active) {
  .context-track { outline: 1px solid CanvasText; }
  .context-fill, .warning .context-fill { background: Highlight; forced-color-adjust: none; }
}
</style>
