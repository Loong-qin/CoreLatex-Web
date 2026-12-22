import { getDb } from '../db.js';
import { HttpError, newPublicId } from '../util.js';

export const STYLE_NAME_LIMIT = 100;
const STYLE_INSTRUCTIONS_LIMIT = 8000;
const CATEGORIES = ['text', 'image', 'table'];
const PRESET_COLUMNS = 'id, category, name, instructions, source, status, revision';
const PERSONAL_PRESET_COLUMNS = "id, category, name, instructions, source, 'approved' AS status, revision";
const AVAILABLE_PRESETS = `
  SELECT ${PRESET_COLUMNS}, rowid AS sort_order FROM style_presets
  WHERE source = 'builtin' AND status = 'approved'
  UNION ALL
  SELECT ${PERSONAL_PRESET_COLUMNS}, rowid AS sort_order FROM user_style_presets WHERE user_id = @userId`;
const EMPTY_ACTIVE = { text: null, image: null, table: null };

export function validateStyleCategory(category) {
  if (!CATEGORIES.includes(category)) throw new HttpError(400, '请选择文本、图像或表格类别');
}

export function listStylePresets(userId, db = getDb()) {
  const active = { ...EMPTY_ACTIVE };
  const rows = db.prepare(`SELECT presets.*, EXISTS (
      SELECT 1 FROM user_style_selections
      WHERE user_id = @userId AND category = presets.category
        AND presets.id = CASE WHEN presets.source = 'builtin' THEN builtin_style_id ELSE personal_style_id END
    ) AS selected FROM (${AVAILABLE_PRESETS}) AS presets
    ORDER BY source = 'builtin' DESC, sort_order`).all({ userId });
  const styles = rows.map(({ selected, sort_order: _, ...style }) => {
    if (selected) active[style.category] = style.id;
    return style;
  });
  return { styles, active };
}

export function listBuiltinStylePresets(db = getDb()) {
  const styles = db.prepare(`SELECT ${PRESET_COLUMNS} FROM style_presets WHERE source = 'builtin' ORDER BY rowid`).all();
  return { styles, active: { ...EMPTY_ACTIVE } };
}

export function getActiveStylePresets(userId, db = getDb()) {
  if (!Number.isSafeInteger(userId) || userId < 1) return [];
  return db.prepare(`WITH selections AS (
    SELECT builtin_style_id, personal_style_id FROM user_style_selections AS selection
    JOIN users ON users.id = selection.user_id
    WHERE selection.user_id = @userId AND users.status = 'active'
  )
  SELECT ${PRESET_COLUMNS} FROM style_presets
    WHERE source = 'builtin' AND status = 'approved' AND id IN (SELECT builtin_style_id FROM selections)
  UNION ALL
  SELECT ${PERSONAL_PRESET_COLUMNS} FROM user_style_presets
    WHERE user_id = @userId AND id IN (SELECT personal_style_id FROM selections)
  ORDER BY category`).all({ userId });
}

function checkedPresetText(value, label, limit) {
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (!text || text.length > limit || /[\u0000-\u0008\u000B-\u001F\u007F]/.test(text)) {
    throw new HttpError(400, `${label}需为 1–${limit} 字的有效文本`);
  }
  return text;
}

export function normalizeStyleInstructions(value) {
  return checkedPresetText(value, '风格指南', STYLE_INSTRUCTIONS_LIMIT);
}

function editableFields(input) {
  const name = checkedPresetText(input?.name, '风格名称', STYLE_NAME_LIMIT);
  if (/[\n\t]/.test(name)) throw new HttpError(400, '请使用单行风格名称');
  const instructions = normalizeStyleInstructions(input?.instructions);
  return { name, instructions };
}

function findBuiltinStylePreset(db, id) {
  const preset = db.prepare(`SELECT ${PRESET_COLUMNS} FROM style_presets WHERE id = ? AND source = 'builtin'`).get(id);
  if (!preset) throw new HttpError(404, '风格预设不存在');
  return preset;
}

function checkRevision(preset, revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new HttpError(400, '缺少有效的预设版本');
  if (preset.revision !== revision) throw new HttpError(409, '风格预设已修改，请重新加载后操作');
}

export function createStylePreset(userId, input, db = getDb()) {
  const category = input?.category;
  const source = input?.source === undefined ? 'custom' : input.source;
  validateStyleCategory(category);
  if (source !== 'custom' && source !== 'imported') throw new HttpError(400, '未知的风格预设来源');
  const { name, instructions } = editableFields(input);
  const id = `style-${newPublicId()}`;
  db.prepare(`INSERT INTO user_style_presets (id, user_id, category, name, instructions, source)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, userId, category, name, instructions, source);
  return id;
}

export function updateStylePreset(userId, id, input, db = getDb()) {
  const { name, instructions } = editableFields(input);
  db.transaction(() => {
    const preset = db.prepare('SELECT name, instructions, revision FROM user_style_presets WHERE user_id = ? AND id = ?').get(userId, id);
    if (!preset) throw new HttpError(404, '个人风格预设不存在');
    checkRevision(preset, input.revision);
    if (preset.name === name && preset.instructions === instructions) return;
    db.prepare(`UPDATE user_style_presets SET name = ?, instructions = ?, revision = revision + 1
      WHERE user_id = ? AND id = ?`).run(name, instructions, userId, id);
  }).immediate();
}

export function setActiveStylePreset(userId, category, id, db = getDb()) {
  validateStyleCategory(category);
  if (id !== null && (typeof id !== 'string' || !id)) throw new HttpError(400, '请选择风格预设或停用该类别');
  if (id === null) {
    db.prepare('DELETE FROM user_style_selections WHERE user_id = ? AND category = ?').run(userId, category);
    return;
  }
  db.transaction(() => {
    const preset = db.prepare(`SELECT category, source FROM (${AVAILABLE_PRESETS}) WHERE id = @id`).get({ userId, id });
    if (!preset) throw new HttpError(404, '风格预设不存在');
    if (preset.category !== category) throw new HttpError(400, '风格预设不属于该类别');
    const builtin = preset.source === 'builtin';
    db.prepare(`INSERT INTO user_style_selections (user_id, category, builtin_style_id, personal_style_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, category) DO UPDATE SET
        builtin_style_id = excluded.builtin_style_id, personal_style_id = excluded.personal_style_id`)
      .run(userId, category, builtin ? id : null, builtin ? null : id);
  }).immediate();
}

export function updateBuiltinStylePreset(id, input, db = getDb()) {
  const { name, instructions } = editableFields(input);
  db.transaction(() => {
    const preset = findBuiltinStylePreset(db, id);
    checkRevision(preset, input.revision);
    if (preset.name === name && preset.instructions === instructions) return;
    db.prepare(`UPDATE style_presets SET name = ?, instructions = ?, revision = revision + 1,
      status = 'pending', active = 0 WHERE id = ?`).run(name, instructions, id);
    db.prepare('DELETE FROM user_style_selections WHERE builtin_style_id = ?').run(id);
  }).immediate();
}

export function approveBuiltinStylePreset(id, input, db = getDb()) {
  db.transaction(() => {
    const preset = findBuiltinStylePreset(db, id);
    checkRevision(preset, input?.revision);
    db.prepare("UPDATE style_presets SET status = 'approved' WHERE id = ?").run(id);
  }).immediate();
}
