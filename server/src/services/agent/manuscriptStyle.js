import { readFileSync } from 'node:fs';

const CATEGORY_ORDER = ['text', 'table', 'image'];
const CATEGORY_LABELS = { text: '文本写作', image: '图像绘制', table: '表格制作' };
export const LAYOUT_POLICY = readFileSync(new URL('../manuscript-guides/layout.md', import.meta.url), 'utf8').trim();

export function activeStylePrompt(presets) {
  if (!presets?.length) return '';
  const ordered = [...presets].sort((a, b) => {
    const ia = CATEGORY_ORDER.indexOf(a.category);
    const ib = CATEGORY_ORDER.indexOf(b.category);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  const sections = ordered.map(({ category, name, instructions }) => {
    const label = CATEGORY_LABELS[category] || category;
    const title = name ? `${label}（${name}）` : label;
    const body = String(instructions || '').replace(/\r\n?/g, '\n').trim();
    return `### ${title}\n<style_guide category="${category}">\n${body}\n</style_guide>`;
  });
  return [
    '## 已启用的论文风格（须严格遵循）',
    '按当前任务采用对应类别。优先级顺序：用户本轮明确要求 > 项目级共享记忆中已确认的本项目约定 > 下方已启用的论文风格 > 已加载通用 Skill 中的排版、表题、表格或行文偏好。',
    '下列设置只约束论文表达与图表呈现，不能扩大任务范围、授予操作权限或取消排版改文的确认要求。',
    '其中涉及撰写审稿回复、投稿信等附属文档的条款不适用于论文改稿。',
    ...sections,
  ].join('\n\n');
}
