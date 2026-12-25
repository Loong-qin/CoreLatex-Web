<script setup>
defineProps({
  presenceText: { type: String, default: '就绪' },
  busy: { type: Boolean, default: false },
  showMemory: { type: Boolean, default: false },
  memoryOpen: { type: Boolean, default: false },
  memoryCount: { type: Number, default: 0 },
  resetting: { type: Boolean, default: false },
  resetDisabled: { type: Boolean, default: false },
});

const emit = defineEmits(['toggle-memory', 'reset', 'close']);
</script>

<template>
  <div class="agent-heading">
    <svg class="agent-mark" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4l1.7 4.9L18.6 10.6l-4.9 1.7L12 17.2l-1.7-4.9L5.4 10.6l4.9-1.7z" />
      <path d="M18.6 15.6l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" />
    </svg>
    <strong>CoreAgent</strong>
    <span class="agent-presence" :class="{ busy }" role="status" :title="presenceText"><span>{{ presenceText }}</span></span>
    <button
      v-if="showMemory"
      type="button"
      class="agent-header-action memory-toggle"
      :class="{ active: memoryOpen }"
      aria-label="项目记忆"
      :aria-expanded="memoryOpen"
      title="查看或管理当前项目的跨会话共享记忆"
      @click="emit('toggle-memory')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v18H7.5A2.5 2.5 0 0 0 5 22z" />
        <path d="M5 19.5A2.5 2.5 0 0 1 7.5 17H19" />
        <path d="M9.5 7.5h6M9.5 11h4" />
      </svg>
      <span v-if="memoryCount > 0" class="memory-badge">{{ memoryCount > 99 ? '99+' : memoryCount }}</span>
    </button>
    <button
      type="button"
      class="agent-header-action reset-chat"
      aria-label="清空会话"
      :title="resetting ? '正在清空会话…' : '清空当前对话记录并重新开始'"
      :disabled="resetDisabled"
      @click="emit('reset')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7M14 10v7" />
      </svg>
    </button>
    <button
      type="button"
      class="agent-header-action agent-close"
      aria-label="关闭左侧面板"
      title="关闭左侧面板"
      @click="emit('close')"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
    </button>
  </div>
</template>

<style scoped>
.agent-heading { flex: none; display: flex; align-items: center; gap: 5px; min-height: 42px; padding: 6px 10px 6px 16px; }
.agent-heading strong { min-width: 0; font-size: 13px; font-weight: 600; letter-spacing: .1px; }
.agent-mark { width: 15px; height: 15px; flex: none; fill: none; stroke: var(--accent); stroke-width: 1.5; stroke-linejoin: round; }
.agent-presence { margin-left: auto; margin-right: 5px; color: var(--fg-muted); font-size: 10px; display: flex; gap: 5px; align-items: center; white-space: nowrap; }
.agent-presence::before { content: ''; width: 5px; height: 5px; border-radius: 50%; background: var(--fg-muted); opacity: .65; }
.agent-presence.busy { color: var(--accent); }
.agent-presence.busy::before { background: var(--accent); opacity: 1; }
.agent-header-action { flex: none; display: grid; place-items: center; width: 28px; height: 28px; padding: 6px; border: 0; border-radius: 6px; background: transparent; color: var(--fg-dim); cursor: pointer; }
.agent-header-action svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.agent-header-action:hover:not(:disabled) { background: var(--bg-hover); color: var(--fg); }
.agent-header-action:disabled { opacity: .35; cursor: not-allowed; }
.agent-header-action:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.memory-toggle { position: relative; }
.memory-toggle.active { background: var(--accent-soft); color: var(--accent); }
.memory-badge {
  position: absolute;
  top: 1px;
  right: 1px;
  min-width: 13px;
  height: 13px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--accent);
  color: #fff;
  font-size: 9px;
  line-height: 13px;
  text-align: center;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.agent-presence { min-width: 6px; }
.agent-presence::before { flex: none; }
.agent-presence span { overflow: hidden; text-overflow: ellipsis; }
.agent-heading strong { flex: none; }
@container agent-panel (max-width: 270px) {
  .agent-heading { padding-inline: 8px; gap: 3px; }
  .agent-presence { margin-right: 0; }
  .agent-mark { display: none; }
}
@container agent-panel (max-width: 210px) {
  .agent-heading { padding-inline: 4px; gap: 2px; }
  .agent-presence span { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); }
}
@container agent-panel (max-width: 180px) {
  .agent-heading strong { position: absolute; width: 1px; height: 1px; overflow: hidden; }
  .agent-mark { display: block; }
}
</style>
