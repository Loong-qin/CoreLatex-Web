import { readFileSync } from 'node:fs';

// The reviewable Markdown is also the exact text seeded as a pending draft.
function preset(category, slug, name, revision = 1) {
  const instructions = readFileSync(new URL(`./manuscript-guides/${slug}.md`, import.meta.url), 'utf8').trim();
  return { id: `builtin-${slug}-v1`, category, name, instructions, revision };
}

export const BUILTIN_STYLE_PRESETS = [
  preset('text', 'academic-prose', '简洁学术写作', 5),
  preset('image', 'publication-figures', '论文插图与多图编排'),
  preset('table', 'compact-tables', '紧凑学术表格', 2),
];
