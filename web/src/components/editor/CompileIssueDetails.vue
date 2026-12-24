<script setup>
defineProps({
  items: { type: Array, required: true },
  canFix: { type: Function, required: true },
});
defineEmits(['fix']);

// Local explanations keep hovering instant and never send a paper to a model.
const reasons = [
  [/shell[- ]escape.*(?:not enabled|disabled)/i, '当前编译环境限制了外部命令。依赖外部工具的功能可能无法运行，若输出正常，通常可以忽略。'],
  [/undefined control sequence/i, '编译器无法识别这个命令。请检查拼写、命令定义和所需的宏包。'],
  [/(?:citation.*undefined|undefined citations|citation.*not found)/i, '没有找到对应的文献条目。请核对引用键和文献库，确认参考文献已编译。'],
  [/(?:reference.*undefined|undefined references)/i, '交叉引用尚未解析。请检查标签名称是否一致，必要时重新编译。'],
  [/multiply defined|multiply-defined/i, '多个位置使用了相同的标签，引用可能指向错误的位置。'],
  [/file .*not found|can.t find file/i, '编译器找不到所需文件。请核对文件名、路径或宏包是否已安装。'],
  [/missing \$ inserted/i, '这里可能使用了需要数学环境的符号，或缺少配对的数学分隔符。'],
  [/missing } inserted|extra },|runaway argument/i, '请检查这一处和前面的花括号、命令参数是否完整配对。'],
  [/\\begin.*ended by \\end/i, '环境的开始和结束名称或嵌套顺序不一致。'],
  [/overfull \\[hv]box/i, '排版内容超出了可用空间，可能伸入页边距。'],
  [/underfull \\[hv]box/i, '排版内容不足以填满可用空间，可能出现过大的间距。'],
];
function explanation(message) {
  return reasons.find(([pattern]) => pattern.test(message))?.[1];
}

function describeLocation(issue, location) {
  const file = issue.file || '项目';
  if (!location) {
    const origin = issue.packageName ? issue.packageName + ' 宏包' : issue.className && issue.className + ' 文档类';
    return [file, origin, '未定位到源码'].filter(Boolean).join(' · ');
  }
  const line = file + ' · 第 ' + location.line + ' 行';
  return line + (location.approximate ? '（仅定位到行）' : '，第 ' + location.column + ' 列');
}
</script>

<template>
  <div class="compile-details" role="group" aria-label="编译问题" @mousedown.stop @click.stop>
    <article v-for="({ issue, location }, i) in items" :key="i" :class="issue.kind">
      <header>
        <strong>{{ issue.kind === 'error' ? '错误' : '警告' }}</strong>
        <span class="where">{{ describeLocation(issue, location) }}</span>
        <button type="button" :disabled="!canFix(issue)"
          :title="canFix(issue) ? '交给智能体修复此处，修改后进入审阅' : '当前状态下无法发起修复'"
          @click="$emit('fix', issue, location)">AI 修复</button>
      </header>
      <p v-if="explanation(issue.message)">{{ explanation(issue.message) }}</p>
      <div class="message" dir="auto">{{ issue.message }}</div>
    </article>
  </div>
</template>

<style scoped>
.compile-details {
  width: min(360px, calc(100vw - 52px));
  max-height: min(320px, 44vh);
  overflow: auto;
  overscroll-behavior: contain;
  color: var(--fg);
  font: 13px/1.55 var(--font, system-ui, sans-serif);
  white-space: normal;
  overflow-wrap: anywhere;
  user-select: text;
}
article { --tone: var(--warn); }
article.error { --tone: var(--danger); }
article + article { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
header { display: flex; align-items: baseline; gap: 9px; font-size: 12px; }
strong { color: var(--tone); flex-shrink: 0; }
.where { flex: 1; min-width: 0; color: var(--fg-dim); }
button {
  flex-shrink: 0; border: 1px solid color-mix(in srgb, var(--accent) 32%, transparent);
  color: var(--accent); background: var(--accent-soft); font: inherit; font-weight: 600;
  border-radius: 6px; padding: 2px 8px; cursor: pointer;
}
button:hover:not(:disabled) { border-color: var(--accent); }
button:disabled { opacity: .55; cursor: not-allowed; }
p { margin: 7px 0 0; }
.message { margin-top: 6px; color: var(--fg-dim); font: 12px/1.5 var(--mono); white-space: pre-wrap; }
</style>
