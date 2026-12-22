import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import Database from 'better-sqlite3';
import { BUILTIN_STYLE_PRESETS } from '../src/services/builtinStylePresets.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-style-migration-'));
process.env.CORELATEX_DATA_DIR = dataDir;
const defaults = Object.fromEntries(BUILTIN_STYLE_PRESETS.map(({ category, id }) => [category, id]));
const currentText = BUILTIN_STYLE_PRESETS.find(style => style.category === 'text');
const approvedText = { ...currentText, revision: 5, source: 'builtin', status: 'approved' };
const currentTable = BUILTIN_STYLE_PRESETS.find(style => style.category === 'table');
const approvedTable = { ...currentTable, revision: 2, source: 'builtin', status: 'approved' };
const readGuide = filename => fs.readFileSync(new URL(`../src/services/manuscript-guides/${filename}`, import.meta.url), 'utf8')
  .replace(/\r\n?/g, '\n').trim();
let dbPath, getDb, resetDb, getActiveStylePresets, listBuiltinStylePresets, listStylePresets, setActiveStylePreset;

before(async () => {
  ({ DB_PATH: dbPath } = await import('../src/config.js'));
  ({ getDb, resetDb } = await import('../src/db.js'));
  ({ getActiveStylePresets, listBuiltinStylePresets, listStylePresets, setActiveStylePreset } = await import('../src/services/stylePresets.js'));
});

afterEach(() => {
  resetDb();
  fs.rmSync(dbPath, { force: true });
});

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function previousDatabase(configure) {
  const legacy = new Database(dbPath);
  try {
    legacy.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
        role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active'
      );
      INSERT INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'unused', 'admin'), (2, 'member', 'unused', 'user');
      CREATE TABLE style_presets (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK(category IN ('text', 'image', 'table')),
        name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('builtin', 'custom', 'imported')),
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved') AND (source = 'builtin' OR status = 'approved')),
        active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0, 1) AND (active = 0 OR status = 'approved')),
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE UNIQUE INDEX idx_style_presets_active ON style_presets(category) WHERE active = 1;
    `);
    const insert = legacy.prepare(`INSERT INTO style_presets (id, category, name, instructions, source, status)
      VALUES (@id, @category, @name, @instructions, 'builtin', 'pending')`);
    const originalText = readGuide('academic-prose-original.md');
    const originalTable = readGuide('compact-tables-v1.md');
    for (const preset of BUILTIN_STYLE_PRESETS) {
      const instructions = preset.category === 'text' ? originalText
        : preset.category === 'table' ? originalTable : preset.instructions;
      insert.run({ ...preset, instructions });
    }
    configure(legacy);
  } finally {
    legacy.close();
  }
}

test('migration approves untouched drafts, preserves existing approval and archives ownerless custom styles', () => {
  previousDatabase(legacy => {
    legacy.exec(`INSERT INTO style_presets VALUES
        ('old-custom', 'image', '旧自定义', '区分图例。', 'custom', 'approved', 1, 3),
        ('old-imported', 'table', '旧导入', '统一列宽。', 'imported', 'approved', 0, 2);`);
    legacy.prepare("UPDATE style_presets SET status = 'approved', active = 1, revision = 2, instructions = ? WHERE id = ?")
      .run('已审批的旧版风格指南。', defaults.text);
    legacy.prepare('UPDATE style_presets SET instructions = ? WHERE id = ?').run('不同于本次获批原稿的表格指南。', defaults.table);
  });

  const db = getDb();
  const { styles: builtin } = listBuiltinStylePresets(db);
  const styles = Object.fromEntries(builtin.map(style => [style.category, style]));
  assert.deepEqual(builtin.map(style => [style.category, style.status]), [['text', 'approved'], ['image', 'approved'], ['table', 'pending']]);
  assert.equal(styles.text.revision, 2);
  assert.equal(styles.text.instructions, '已审批的旧版风格指南。');
  assert.equal(styles.table.instructions, '不同于本次获批原稿的表格指南。');
  assert.deepEqual(db.prepare("SELECT id, active, revision FROM style_presets WHERE source != 'builtin' ORDER BY id").all(), [
    { id: 'old-custom', active: 0, revision: 3 },
    { id: 'old-imported', active: 0, revision: 2 },
  ]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM style_presets WHERE active = 1').get().count, 0);
  for (const userId of [1, 2]) {
    assert.deepEqual(listStylePresets(userId, db), { styles: [styles.text, styles.image], active: { ...defaults, table: null } });
    assert.deepEqual(new Set(getActiveStylePresets(userId, db)), new Set([styles.text, styles.image]));
    assert.throws(() => setActiveStylePreset(userId, 'image', 'old-custom', db), { status: 404 });
  }
  resetDb();
  assert.equal(listBuiltinStylePresets().styles.find(style => style.id === defaults.table)?.status, 'pending');
  assert.deepEqual(listStylePresets(2).active, { ...defaults, table: null });
});

function createStyleSelectionTables(legacy) {
  legacy.exec(`
      CREATE UNIQUE INDEX idx_style_presets_category_id ON style_presets(category, id);
      CREATE TABLE user_style_presets (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK(category IN ('text', 'image', 'table')),
        name TEXT NOT NULL,
        instructions TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('custom', 'imported')),
        revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE (user_id, category, id)
      );
      CREATE TABLE user_style_selections (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        builtin_style_id TEXT,
        personal_style_id TEXT,
        PRIMARY KEY (user_id, category),
        CHECK ((builtin_style_id IS NULL) <> (personal_style_id IS NULL)),
        FOREIGN KEY (category, builtin_style_id) REFERENCES style_presets(category, id) ON DELETE CASCADE,
        FOREIGN KEY (user_id, category, personal_style_id) REFERENCES user_style_presets(user_id, category, id) ON DELETE CASCADE
      );
    `);
}

function initializePriorStyleDefaults(legacy) {
  createStyleSelectionTables(legacy);
  legacy.exec(`
    CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO system_settings VALUES ('style_defaults_v1_initialized', '1');
    UPDATE style_presets SET status = 'approved';
    INSERT INTO user_style_selections (user_id, category, builtin_style_id)
      SELECT users.id, preset.category, preset.id FROM users CROSS JOIN style_presets AS preset;
  `);
}

test('upgrade of personalized settings only backfills unselected categories once', () => {
  previousDatabase(legacy => {
    createStyleSelectionTables(legacy);
    legacy.exec(`
      INSERT INTO user_style_presets VALUES ('private-image', 2, 'image', '个人制图', '使用虚线区分。', 'custom', 4);
      INSERT INTO user_style_selections (user_id, category, personal_style_id) VALUES (2, 'image', 'private-image');
    `);
  });

  assert.deepEqual(listStylePresets(1).active, defaults);
  assert.deepEqual(getActiveStylePresets(1).find(style => style.category === 'text'), approvedText);
  assert.deepEqual(listStylePresets(2).active, { ...defaults, image: 'private-image' });
  const image = getActiveStylePresets(2).find(style => style.category === 'image');
  assert.deepEqual([image.id, image.instructions, image.revision], ['private-image', '使用虚线区分。', 4]);
  setActiveStylePreset(2, 'table', null);

  resetDb();
  assert.deepEqual(listStylePresets(1).active, defaults);
  assert.deepEqual(listStylePresets(2).active, { ...defaults, image: 'private-image', table: null });
});

test('approved production r4 upgrades in place and preserves the original archive and user selections', () => {
  const v4 = readGuide('academic-prose-v4.md');
  assert.equal(createHash('sha256').update(v4).digest('hex'), '71d23a67ddc8fe7a094cb264b9cde2cc50cf1fd7e4fd013b7d119af08de52e5c');
  const archive = { id: 'builtin-academic-prose-original-r1', category: 'text', name: '简洁学术写作（原版）',
    instructions: readGuide('academic-prose-original.md'), source: 'builtin', status: 'approved', active: 0, revision: 1 };
  previousDatabase(legacy => {
    legacy.exec("INSERT INTO users (id, username, password_hash, role) VALUES (3, 'opt-out', 'unused', 'user')");
    initializePriorStyleDefaults(legacy);
    legacy.prepare('UPDATE style_presets SET revision = 4, instructions = ? WHERE id = ?')
      .run(v4.replace(/\n/g, '\r\n'), defaults.text);
    legacy.prepare(`INSERT INTO style_presets (id, category, name, instructions, source, status, active, revision)
      VALUES (@id, @category, @name, @instructions, @source, @status, @active, @revision)`).run(archive);
    legacy.exec(`
      INSERT INTO user_style_presets VALUES ('private-text', 2, 'text', '个人写作', '保留个人术语表。', 'custom', 4);
      UPDATE user_style_selections SET builtin_style_id = NULL, personal_style_id = 'private-text'
        WHERE user_id = 2 AND category = 'text';
      DELETE FROM user_style_selections WHERE user_id = 3 AND category = 'text';
    `);
  });

  for (let boot = 0; boot < 2; boot++) {
    const db = getDb();
    assert.deepEqual(db.prepare('SELECT * FROM style_presets WHERE id = ?').get(archive.id), archive);
    assert.deepEqual(getActiveStylePresets(1, db).find(style => style.category === 'text'), approvedText);
    assert.deepEqual(listStylePresets(1, db).active, defaults);
    assert.deepEqual(listStylePresets(2, db).active, { ...defaults, text: 'private-text' });
    assert.deepEqual(listStylePresets(3, db).active, { ...defaults, text: null });
    resetDb();
  }
  const db = getDb();
  const { lastInsertRowid } = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('new-user', 'unused', 'user')").run();
  assert.deepEqual(listStylePresets(Number(lastInsertRowid), db).active, defaults);
});

test('approved factory r1 advances to r5 (text) and r2 (table) on an initialized database', () => {
  previousDatabase(initializePriorStyleDefaults);
  const db = getDb();
  assert.deepEqual(listStylePresets(1, db).active, defaults);
  assert.deepEqual(getActiveStylePresets(1, db).find(style => style.category === 'text'), approvedText);
  assert.deepEqual(getActiveStylePresets(1, db).find(style => style.category === 'table'), approvedTable);
  assert.match(approvedTable.instructions, /不得增加表的脚注/);
  assert.match(approvedTable.instructions, /不得擅自在表中增加标注性质的符号/);
});

test('approved compact-tables r1 upgrades in place to r2 while preserving custom table presets and opt-outs', () => {
  const tableV1 = readGuide('compact-tables-v1.md');
  assert.equal(createHash('sha256').update(tableV1).digest('hex'), 'b90cd8e5c6333bbbc2fa95353d0daa88aa122849c258a85540b155a011c97c87');
  previousDatabase(legacy => {
    legacy.exec("INSERT INTO users (id, username, password_hash, role) VALUES (3, 'table-opt-out', 'unused', 'user')");
    initializePriorStyleDefaults(legacy);
    legacy.exec(`
      INSERT INTO user_style_presets VALUES ('private-table', 2, 'table', '个人表格', '自定义表格规则。', 'custom', 2);
      UPDATE user_style_selections SET builtin_style_id = NULL, personal_style_id = 'private-table'
        WHERE user_id = 2 AND category = 'table';
      DELETE FROM user_style_selections WHERE user_id = 3 AND category = 'table';
    `);
  });

  const db = getDb();
  assert.deepEqual(getActiveStylePresets(1, db).find(style => style.category === 'table'), approvedTable);
  assert.equal(listStylePresets(2, db).active.table, 'private-table');
  assert.equal(listStylePresets(3, db).active.table, null);
});

test('migration preserves admin-edited compact-tables r1 guide', () => {
  previousDatabase(legacy => {
    initializePriorStyleDefaults(legacy);
    legacy.prepare('UPDATE style_presets SET instructions = ? WHERE id = ?').run('管理员定制表格规范。', defaults.table);
  });
  const preserved = listBuiltinStylePresets().styles.find(style => style.id === defaults.table);
  assert.equal(preserved.revision, 1);
  assert.equal(preserved.instructions, '管理员定制表格规范。');
});

for (const fixture of [
  { label: 'approved r4 with edited instructions', status: 'approved', revision: 4, instructions: '管理员修改的正文。' },
  { label: 'approved r4 with an edited name', status: 'approved', revision: 4, name: '管理员命名的风格' },
  { label: 'r4 awaiting approval', status: 'pending', revision: 4 },
  { label: 'r1 awaiting approval after initialization', status: 'pending', revision: 1 },
]) test(`migration preserves ${fixture.label}`, () => {
  const oldGuide = fixture.revision === 4 ? 'academic-prose-v4.md' : 'academic-prose-original.md';
  const saved = { ...currentText, revision: fixture.revision, status: fixture.status, source: 'builtin',
    name: fixture.name || currentText.name, instructions: fixture.instructions || readGuide(oldGuide) };
  previousDatabase(legacy => {
    initializePriorStyleDefaults(legacy);
    legacy.prepare(`UPDATE style_presets SET revision = @revision, status = @status, name = @name, instructions = @instructions
      WHERE id = @id`).run(saved);
  });
  assert.deepEqual(listBuiltinStylePresets().styles.find(style => style.id === defaults.text), saved);
});
