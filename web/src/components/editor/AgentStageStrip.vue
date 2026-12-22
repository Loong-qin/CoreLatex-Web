<script setup>
import { computed } from 'vue';

const STEPS = [
  { id: 'preparing', label: '准备' },
  { id: 'planning', label: '规划' },
  { id: 'executing', label: '执行' },
  { id: 'verifying', label: '核验' },
  { id: 'finalizing', label: '交付' },
];

const ORDER = { preparing: 0, planning: 1, executing: 2, waiting: 2, verifying: 3, finalizing: 4, completed: 5 };

const props = defineProps({
  stage: { type: Object, default: null },
});

const currentId = computed(() => props.stage?.stage || 'preparing');
const currentOrder = computed(() => ORDER[currentId.value] ?? 2);
const waiting = computed(() => currentId.value === 'waiting');
const detail = computed(() => String(props.stage?.detail || '').trim());
</script>

<template>
  <div v-if="stage" class="stage-strip" :class="{ waiting }" role="status" aria-live="polite">
    <div class="stage-steps" aria-hidden="true">
      <span
        v-for="(step, idx) in STEPS"
        :key="step.id"
        class="stage-step"
        :class="{
          done: idx < currentOrder,
          active: idx === currentOrder && !waiting,
        }"
      >
        <span class="stage-dot"></span>
        <span class="stage-name">{{ step.label }}</span>
      </span>
    </div>
    <span v-if="waiting" class="stage-detail waiting">等待你的回答</span>
    <span v-else-if="detail" class="stage-detail" :title="detail">{{ detail }}</span>
  </div>
</template>

<style scoped>
.stage-strip {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 12px;
  border-top: 1px solid var(--border);
  background: var(--glass-inset);
  font-size: 11px;
  color: var(--fg-dim);
}
.stage-steps {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.stage-step {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--fg-muted);
}
.stage-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--border);
  flex: none;
}
.stage-step.done { color: var(--fg-dim); }
.stage-step.done .stage-dot { background: var(--success); }
.stage-step.active { color: var(--accent); font-weight: 600; }
.stage-step.active .stage-dot { background: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.stage-detail {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--fg-dim);
}
.stage-detail.waiting { color: var(--warn); font-weight: 600; }

@container agent-panel (max-width: 310px) {
  .stage-name { display: none; }
  .stage-step.active .stage-name { display: inline; }
}
@media (prefers-reduced-motion: reduce) {
  .stage-step.active .stage-dot { box-shadow: none; }
}
</style>
