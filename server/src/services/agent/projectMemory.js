import { HttpError } from '../../util.js';

export const MEMORY_CATEGORIES = [
  { id: 'terminology', label: '术语与符号' },
  { id: 'style', label: '格式与投稿规范' },
  { id: 'reviewer', label: '审稿意见跟踪' },
  { id: 'constraint', label: '写作约束' },
  { id: 'fact', label: '项目事实' },
];

const CATEGORY_MAP = new Map(MEMORY_CATEGORIES.map((c) => [c.id, c.label]));
export const MAX_MEMORIES_PER_PROJECT = 100;
export const MAX_MEMORY_TITLE_LENGTH = 120;
export const MAX_MEMORY_CONTENT_LENGTH = 2000;
export const DEFAULT_MEMORY_PROMPT_CHARS = 6000;

export function normalizeCategory(category, { strict = false } = {}) {
  const raw = String(category ?? '').trim().toLowerCase();
  if (!raw) return 'fact';
  if (CATEGORY_MAP.has(raw)) return raw;
  if (strict) {
    throw new HttpError(400, `不支持的记忆分类：${category}（可选：${MEMORY_CATEGORIES.map((c) => c.id).join(' / ')}）`);
  }
  return 'fact';
}

function cleanTitle(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new HttpError(400, '记忆标题不能为空');
  if (text.length > MAX_MEMORY_TITLE_LENGTH) {
    throw new HttpError(400, `记忆标题不能超过 ${MAX_MEMORY_TITLE_LENGTH} 字`);
  }
  return text;
}

function cleanContent(value) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new HttpError(400, '记忆内容不能为空');
  if (text.length > MAX_MEMORY_CONTENT_LENGTH) {
    throw new HttpError(400, `记忆内容不能超过 ${MAX_MEMORY_CONTENT_LENGTH} 字`);
  }
  return text;
}

export function serializeMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    seq: row.seq,
    projectId: row.project_id,
    category: row.category,
    categoryLabel: CATEGORY_MAP.get(row.category) || '项目事实',
    title: row.title,
    content: row.content,
    source: row.source === 'agent' ? 'agent' : 'user',
    pinned: Boolean(row.pinned),
    createdBy: row.created_by ?? null,
    updatedBy: row.updated_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function countProjectMemories(db, projectId) {
  return db.prepare('SELECT COUNT(*) AS n FROM project_memories WHERE project_id = ?').get(projectId)?.n || 0;
}

// 工具里的 id 与提示词中的 [#编号] 一致。只按项目内编号查找，避免与全局主键撞号时操作错误条目。
export function projectMemoryIdForSeq(db, projectId, seq) {
  const number = Number(seq);
  if (!Number.isSafeInteger(number) || number <= 0) throw new HttpError(400, '记忆编号无效');
  const row = db.prepare('SELECT id FROM project_memories WHERE project_id = ? AND seq = ?').get(projectId, number);
  if (!row) throw new HttpError(404, '记忆条目不存在');
  return row.id;
}

export function toAgentMemory({ seq, ...memory }) {
  return { ...memory, id: seq };
}

export function listProjectMemories(db, projectId, { category = '', query = '', limit = MAX_MEMORIES_PER_PROJECT } = {}) {
  const params = [projectId];
  let where = 'project_id = ?';
  const normCat = String(category || '').trim().toLowerCase();
  if (normCat && normCat !== 'all' && CATEGORY_MAP.has(normCat)) {
    where += ' AND category = ?';
    params.push(normCat);
  }
  const q = String(query || '').trim();
  if (q) {
    where += ' AND (title LIKE ? ESCAPE \'\\\' OR content LIKE ? ESCAPE \'\\\')';
    const escaped = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    params.push(escaped, escaped);
  }
  const maxRows = Math.max(1, Math.min(Number(limit) || MAX_MEMORIES_PER_PROJECT, MAX_MEMORIES_PER_PROJECT));
  params.push(maxRows);
  const rows = db.prepare(`
    SELECT * FROM project_memories
    WHERE ${where}
    ORDER BY pinned DESC, updated_at DESC, id DESC
    LIMIT ?
  `).all(...params);
  return rows.map(serializeMemory);
}

export function getProjectMemory(db, projectId, memoryId) {
  const id = Number(memoryId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const row = db.prepare('SELECT * FROM project_memories WHERE id = ? AND project_id = ?').get(id, projectId);
  return serializeMemory(row);
}

export function createProjectMemory(db, { projectId, userId = null, category = 'fact', title, content, source = 'user', pinned = false }) {
  const normCategory = normalizeCategory(category, { strict: true });
  const normTitle = cleanTitle(title);
  const normContent = cleanContent(content);
  const normSource = source === 'agent' ? 'agent' : 'user';
  const count = countProjectMemories(db, projectId);
  if (count >= MAX_MEMORIES_PER_PROJECT) {
    throw new HttpError(400, `单项目结构化记忆最多保留 ${MAX_MEMORIES_PER_PROJECT} 条，请先清理或合并旧条目`);
  }
  const info = db.prepare(`
    INSERT INTO project_memories (project_id, category, title, content, source, pinned, created_by, updated_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  `).run(projectId, normCategory, normTitle, normContent, normSource, pinned ? 1 : 0, userId, userId);
  return getProjectMemory(db, projectId, Number(info.lastInsertRowid));
}

export function updateProjectMemory(db, { projectId, memoryId, userId = null, patch = {} }) {
  const existing = db.prepare('SELECT * FROM project_memories WHERE id = ? AND project_id = ?').get(Number(memoryId), projectId);
  if (!existing) throw new HttpError(404, '记忆条目不存在');
  const nextCategory = patch.category !== undefined ? normalizeCategory(patch.category, { strict: true }) : existing.category;
  const nextTitle = patch.title !== undefined ? cleanTitle(patch.title) : existing.title;
  const nextContent = patch.content !== undefined ? cleanContent(patch.content) : existing.content;
  const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned;
  const nextSource = patch.source !== undefined ? (patch.source === 'agent' ? 'agent' : 'user') : existing.source;
  db.prepare(`
    UPDATE project_memories
    SET category = ?, title = ?, content = ?, pinned = ?, source = ?, updated_by = ?, updated_at = datetime('now')
    WHERE id = ? AND project_id = ?
  `).run(nextCategory, nextTitle, nextContent, nextPinned, nextSource, userId, existing.id, projectId);
  return getProjectMemory(db, projectId, existing.id);
}

export function upsertProjectMemory(db, { projectId, memoryId = null, userId = null, category, title, content, source = 'agent', pinned }) {
  const normSource = source === 'agent' ? 'agent' : 'user';
  if (memoryId !== null && memoryId !== undefined && memoryId !== '') {
    const id = Number(memoryId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, '记忆编号无效');
    const existingById = db.prepare('SELECT * FROM project_memories WHERE id = ? AND project_id = ?').get(id, projectId);
    if (!existingById) throw new HttpError(404, '记忆条目不存在');
    const patch = { source: normSource };
    if (category !== undefined && String(category).trim() !== '') patch.category = category;
    if (title !== undefined && String(title).trim() !== '') patch.title = title;
    if (content !== undefined && String(content).trim() !== '') patch.content = content;
    if (pinned !== undefined) patch.pinned = Boolean(pinned);
    const updated = updateProjectMemory(db, {
      projectId,
      memoryId: existingById.id,
      userId,
      patch,
    });
    return { action: 'updated', memory: updated, previous: serializeMemory(existingById) };
  }
  const normCategory = normalizeCategory(category ?? 'fact', { strict: true });
  const normTitle = cleanTitle(title);
  const normContent = cleanContent(content);
  const existing = db.prepare(`
    SELECT * FROM project_memories
    WHERE project_id = ? AND category = ? AND lower(trim(title)) = lower(trim(?))
    ORDER BY id DESC LIMIT 1
  `).get(projectId, normCategory, normTitle);
  if (existing) {
    const updated = updateProjectMemory(db, {
      projectId,
      memoryId: existing.id,
      userId,
      patch: {
        title: normTitle,
        content: normContent,
        source: normSource,
        ...(pinned !== undefined ? { pinned: Boolean(pinned) } : {}),
      },
    });
    return { action: 'updated', memory: updated, previous: serializeMemory(existing) };
  }
  const created = createProjectMemory(db, {
    projectId,
    userId,
    category: normCategory,
    title: normTitle,
    content: normContent,
    source: normSource,
    pinned: Boolean(pinned),
  });
  return { action: 'created', memory: created };
}

export function deleteProjectMemory(db, { projectId, memoryId }) {
  const id = Number(memoryId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, '记忆编号无效');
  const info = db.prepare('DELETE FROM project_memories WHERE id = ? AND project_id = ?').run(id, projectId);
  if (!info.changes) throw new HttpError(404, '记忆条目不存在');
  return { deleted: true, id };
}

/**
 * 将项目级结构化记忆渲染为稳定的系统提示词段落（置于项目动态文件列表前以利于提示缓存）。
 * 置顶条目优先，严格受 maxChars 预算约束；若超出则提示模型按需调用 read_project_memory。
 */
export function buildProjectMemoryPrompt(db, projectId, { maxChars = DEFAULT_MEMORY_PROMPT_CHARS } = {}) {
  if (!db || !projectId) return '';
  const items = listProjectMemories(db, projectId);
  if (!items.length) return '';

  const header = [
    '## 项目级共享记忆（跨会话参考，不替代实时读取与文件核对）',
    '以下条目由作者或 CoreAgent 沉淀，适用于当前项目的全部会话，每条以 `[#id]` 标识。若与当前项目源文件冲突，或项目进展使某条目过时/被新约定替代，以项目实际文件内容与最新共识为准，并直接传入对应 `id` 调用 `save_project_memory` 原地更新（支持修改标题、分类与内容）或 `action="delete"` 清理；涉及修改作者置顶条目时先确认或明确说明。',
  ].join('\n');

  const budget = Math.max(600, Number(maxChars) || DEFAULT_MEMORY_PROMPT_CHARS);
  const selected = [];
  let used = header.length;

  for (const item of items) {
    const compactContent = item.content.replace(/\n+/g, ' / ');
    const srcLabel = item.source === 'agent' ? 'CoreAgent' : '作者';
    const line = `- [#${item.seq}]${item.pinned ? ' [置顶]' : ''} **${item.title}**（${srcLabel}）：${compactContent}`;
    const overhead = line.length + 32; // 给分类小标题留余量
    if (used + overhead > budget && selected.length > 0) break;
    selected.push({ ...item, line });
    used += line.length + 1;
  }

  const byCategory = new Map();
  for (const cat of MEMORY_CATEGORIES) byCategory.set(cat.id, []);
  for (const item of selected) {
    const list = byCategory.get(item.category) || byCategory.get('fact');
    list.push(item.line);
  }

  const sections = [header];
  for (const cat of MEMORY_CATEGORIES) {
    const lines = byCategory.get(cat.id);
    if (lines?.length) {
      sections.push(`### ${cat.label}\n${lines.join('\n')}`);
    }
  }

  const omitted = items.length - selected.length;
  if (omitted > 0) {
    sections.push(`（另有 ${omitted} 条较早项目记忆未展开，如需核查完整列表可调用 \`read_project_memory\`。）`);
  }
  return sections.join('\n\n');
}
