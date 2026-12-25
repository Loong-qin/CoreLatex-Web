import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-delete-tool-'));
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
const { getPiTools, executeTool, createCompilationCache, projectEvidenceHash } = await import('../src/services/agent/tools.js');
const { fileState, scanFileChanges } = await import('../src/services/agent/fileState.js');
const { createExecutionRecovery } = await import('../src/services/agent/executionRecovery.js');
const { createParallelEditSession, createEditorDraft, validateEditorChanges } = await import('../src/services/agent/parallelEdits.js');
after(() => {
  resetDb();
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function fixture(files = {}) {
  const projectDir = fs.mkdtempSync(path.join(root, 'project-'));
  const workspaceDir = path.join(projectDir, '_workspace');
  fs.mkdirSync(workspaceDir);
  for (const [relative, bytes] of Object.entries({ 'main.tex': 'main', ...files })) {
    const file = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return { project: { main_file: 'main.tex' }, projectDir, workspaceDir, changesetBuffer: [],
    reads: new Map(), fileReads: new Map(), readEvidence: new Map(), executionRecovery: createExecutionRecovery() };
}
const propose = (ctx, path) => executeTool('delete_file', { path }, ctx);
const read = (ctx, path, extra) => executeTool('read_file', { path, ...extra }, ctx);

test('plain-text image formats still request attachment approval when written as text', async () => {
  const ctx = fixture();
  for (const path of ['diagram.pbm', 'chart.PPM', 'plot.pgm', 'image.xpm']) {
    const result = await executeTool('write_file', { path, content: 'P1\n1 1\n1\n' }, ctx);
    assert.equal(result.fileReview, 'add');
    assert.equal(result.applied, false);
    assert.equal(fs.existsSync(ctx.projectDir + '/' + path), false);
  }
});

test('Pi checkpoints the exact checked bytes once, without returning the contents or removing files', async () => {
  const files = {
    'chapters/旧稿.tex': '论文原稿\r\n', 'empty.txt': '', 'figure.pdf': '%PDF-1.5\nASCII',
    'image.png': Buffer.from([0x89, 0, 255, 10]), 'legacy.tex': Buffer.from([0x61, 0xff, 0x62]),
  };
  const ctx = fixture(files), saved = [];
  ctx.checkpointDraft = () => saved.push(structuredClone(ctx.changesetBuffer));
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  assert.deepEqual(tool.parameters.required, ['path']);
  for (const [relative, value] of Object.entries(files)) {
    const raw = Buffer.from(value);
    const encoding = relative === 'empty.txt' || relative.startsWith('chapters/') ? 'utf8' : 'base64';
    const result = await tool.execute(relative, { path: relative });
    const out = JSON.parse(result.content[0].text);
    assert.equal(out.applied, false);
    assert.equal(out.changed, true);
    assert.equal(out.staged, true);
    assert.equal(out.operation, 'delete');
    assert.equal(out.fileReview, 'delete');
    assert.equal(out.bytes, raw.length);
    assert.equal(out.binary, encoding === 'base64');
    assert.match(out.text, /待人工审核/);
    assert.equal(result.content.length, 1);
    if (raw.length) assert.ok(!JSON.stringify(result).includes(raw.toString(encoding)));
    assert.deepEqual(saved.at(-1).at(-1), { path: relative, before: raw.toString(encoding), after: null, encoding });
    assert.equal(fileState(ctx, relative).effective, null);
    assert.equal(projectEvidenceHash(ctx, relative), null);
    assert.deepEqual(fs.readFileSync(path.join(ctx.projectDir, relative)), raw);
    const again = await tool.execute('again', { path: relative });
    assert.equal(JSON.parse(again.content[0].text).changed, false);
  }
  assert.equal(saved.length, Object.keys(files).length);
  assert.equal(ctx.changesetBuffer.length, saved.length);
  assert.deepEqual(scanFileChanges(ctx), []);
});

test('a failed checkpoint restores the prior draft and all effective read permissions and evidence', async () => {
  const ctx = fixture({ 'old.tex': 'original' });
  ctx.changesetBuffer.push({ path: 'new.tex', before: null, after: '', encoding: 'utf8' });
  await read(ctx, 'old.tex');
  const state = () => [ctx.changesetBuffer, ctx.reads, ctx.fileReads, ctx.fileObservations, ctx.readEvidence];
  const before = structuredClone(state());
  ctx.checkpointDraft = () => { throw new Error('checkpoint failed'); };
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  await assert.rejects(tool.execute('failed', { path: 'old.tex' }), /checkpoint failed/);
  assert.deepEqual(state(), before);
  assert.equal(fs.readFileSync(path.join(ctx.projectDir, 'old.tex'), 'utf8'), 'original');
});

test('pending deletion hides effective reads, searches and images and cannot be overwritten or rebased', async () => {
  const ctx = fixture({ 'old.tex': 'original', 'old.png': Buffer.from([0, 255]), '_workspace/new.png': 'new' });
  await read(ctx, 'old.tex');
  await propose(ctx, 'old.tex');
  await propose(ctx, 'old.png');
  await executeTool('write_file', { path: 'created.tex', content: '' }, ctx);
  assert.ok(!ctx.reads.has('old.tex') && !ctx.fileReads.has('effective:old.tex') && !ctx.readEvidence.has('old.tex'));
  const listing = await executeTool('list_files', {}, ctx);
  assert.doesNotMatch(listing, /old\.(tex|png)/);
  assert.match(listing, /created\.tex/);
  const before = structuredClone(ctx.changesetBuffer);
  for (const [name, input] of [
    ['read_file', { path: './old.tex' }], ['read_file', { path: 'old.tex', find: 'original' }],
    ['read_file', { path: 'old.png' }], ['view_image', { path: 'old.png' }],
    ['write_file', { path: 'old.tex', content: 'edited' }],
    ['write_file', { path: 'old.tex', content: '', rebase: {} }],
    ['edit_file', { path: 'old.tex', search: 'original', replace: 'edited' }],
    ['copy_to_project', { workspacePath: 'new.png', targetPath: 'old.png' }],
  ]) assert.equal((await executeTool(name, input, ctx)).code, 'FILE_DELETION_PENDING', name);
  if (process.platform === 'win32') assert.equal((await read(ctx, 'OLD.TEX')).code, 'FILE_DELETION_PENDING');
  const formal = await read(ctx, 'old.tex', { view: 'project', find: 'original' });
  assert.equal(formal.text, 'original');
  assert.equal(formal.deletionPending, true);
  assert.deepEqual(formal.matchLines, [1]);
  assert.deepEqual(ctx.changesetBuffer, before);
});

test('reject stale observations, an existing edit and a replacement on disk after deletion was proposed', async () => {
  const ctx = fixture({ 'old.tex': 'first', 'plot.png': 'first' });
  await read(ctx, 'old.tex', { find: 'absent' });
  await executeTool('view_image', { path: 'plot.png' }, ctx);
  for (const name of ['old.tex', 'plot.png']) {
    fs.writeFileSync(path.join(ctx.projectDir, name), 'other');
    assert.equal((await propose(ctx, name)).code, 'FILE_CHANGED');
  }
  assert.deepEqual(ctx.changesetBuffer, []);
  await read(ctx, 'old.tex');
  await executeTool('write_file', { path: 'old.tex', content: 'pending edit' }, ctx);
  assert.equal((await propose(ctx, 'old.tex')).code, 'DRAFT_EDIT_PENDING');
  assert.equal(ctx.changesetBuffer[0].after, 'pending edit');
  await executeTool('view_image', { path: 'plot.png' }, ctx);
  assert.equal((await propose(ctx, 'plot.png')).changed, true);
  assert.deepEqual(scanFileChanges(ctx), []);
  fs.writeFileSync(path.join(ctx.projectDir, 'plot.png'), 'human');
  assert.equal((await propose(ctx, 'plot.png')).code, 'DRAFT_BASE_CHANGED');
  const result = await executeTool('compile_and_preview', {}, ctx);
  assert.equal(result.compileEvidence.attempted, false);
  assert.equal(result.compileEvidence.code, 'DRAFT_BASE_CHANGED');
  assert.deepEqual(scanFileChanges(ctx).map(file => file.path), ['plot.png']);
  assert.equal(fs.readFileSync(path.join(ctx.projectDir, 'plot.png'), 'utf8'), 'human');
});

test('reject invalid paths, aliases, directories, main file and oversized files before staging', async () => {
  const ctx = fixture({ 'docs/chapter.tex': 'old', '_workspace/note.tex': 'work',
    '.build/note.tex': 'build', 'docs/.versions/note.tex': 'v', 'large.bin': '' });
  fs.truncateSync(path.join(ctx.projectDir, 'large.bin'), 20 * 1024 * 1024 + 1);
  const invalid = [undefined, false, '', '..', 'missing.txt', 'main.tex', './main.tex', 'docs',
    'docs/../docs/chapter.tex', 'docs\\chapter.tex', path.join(ctx.projectDir, 'docs/chapter.tex'),
    '_workspace', '_workspace/', '_workspace/../docs/chapter.tex', 'docs/../_workspace/note.tex',
    '_workspace//note.tex', '_workspace/./note.tex', '_workspace\\note.tex', '_WORKSPACE/note.tex',
    '.build/note.tex', 'docs/.versions/note.tex', 'large.bin'];
  if (process.platform === 'win32') invalid.push('DOCS/CHAPTER.TEX');
  let checkpoints = 0;
  ctx.checkpointDraft = () => { checkpoints++; };
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  for (const relative of invalid) await assert.rejects(tool.execute('invalid', { path: relative }));
  ctx.project.main_file = 'docs/chapter.tex';
  await assert.rejects(tool.execute('main', { path: ctx.project.main_file }), /主文件/);
  assert.equal(checkpoints, 0);
  assert.deepEqual(ctx.changesetBuffer, []);
  assert.equal(fs.readFileSync(path.join(ctx.projectDir, 'docs/chapter.tex'), 'utf8'), 'old');
});

test('links cannot redirect deletions or any direct workspace write into the project', async t => {
  const ctx = fixture({ 'docs/chapter.tex': 'old', '_workspace/new.txt': 'new' });
  ctx.user = { role: 'admin' };
  try {
    fs.symlinkSync(path.join(ctx.projectDir, 'docs'), path.join(ctx.projectDir, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('The test environment cannot create filesystem links.');
    throw error;
  }
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  await assert.rejects(tool.execute('link', { path: 'alias/chapter.tex' }), /符号链接/);
  fs.symlinkSync(path.join(ctx.projectDir, 'docs'), path.join(ctx.workspaceDir, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(tool.execute('link', { path: '_workspace/linked/chapter.tex' }), /符号链接/);
  fs.linkSync(path.join(ctx.projectDir, 'docs/chapter.tex'), path.join(ctx.workspaceDir, 'shared.tex'));
  await assert.rejects(tool.execute('link', { path: '_workspace/shared.tex' }), /硬链接/);
  for (const [name, input] of [
    ['write_file', { path: '_workspace/linked/chapter.tex', content: 'new' }],
    ['write_file', { path: '_workspace/linked/created.tex', content: 'new' }],
    ['edit_file', { path: '_workspace/linked/chapter.tex', search: 'old', replace: 'new' }],
    ['copy_to_project', { workspacePath: 'new.txt', targetPath: '_workspace/linked/chapter.tex' }],
    ['write_file', { path: '_workspace/shared.tex', content: 'new' }],
  ]) assert.match((await executeTool(name, input, ctx)).error, /链接/);
  assert.equal(fs.existsSync(path.join(ctx.projectDir, 'docs/created.tex')), false);
  const projectDir = fs.mkdtempSync(path.join(root, 'aliased-')), workspaceDir = path.join(projectDir, '_workspace');
  fs.symlinkSync(path.join(ctx.projectDir, 'docs'), workspaceDir, process.platform === 'win32' ? 'junction' : 'dir');
  const redirected = { ...ctx, projectDir, workspaceDir };
  assert.match((await propose(redirected, '_workspace/chapter.tex')).error, /符号链接/);
  assert.match((await executeTool('write_file', { path: '_workspace/chapter.tex', content: 'new' }, redirected)).error, /符号链接/);
  if (process.platform !== 'win32') {
    fs.symlinkSync('docs/chapter.tex', path.join(ctx.projectDir, 'linked.tex'));
    await assert.rejects(tool.execute('link', { path: 'linked.tex' }), /符号链接/);
    fs.symlinkSync('../main.tex', path.join(ctx.workspaceDir, 'link.tex'));
    await assert.rejects(tool.execute('link', { path: '_workspace/link.tex' }), /符号链接/);
  }
  assert.equal(fs.readFileSync(path.join(ctx.projectDir, 'docs/chapter.tex'), 'utf8'), 'old');
  assert.deepEqual(ctx.changesetBuffer, []);
});

test('ordinary workspace edits and copies remain immediate and can be followed by a deletion', async () => {
  const ctx = fixture({ '_workspace/source.txt': 'copy' });
  ctx.user = { role: 'admin' };
  const rel = '_workspace/nested/output.txt';
  for (const [name, input, expected] of [
    ['write_file', { path: rel, content: 'temporary' }, 'temporary'],
    ['edit_file', { path: rel, search: 'temporary', replace: 'edited' }, 'edited'],
    ['copy_to_project', { workspacePath: 'source.txt', targetPath: rel }, 'copy'],
  ]) {
    const out = await executeTool(name, input, ctx);
    assert.equal(out.applied, true, out.error);
    assert.equal(fs.readFileSync(path.join(ctx.projectDir, rel), 'utf8'), expected);
  }
  assert.equal((await propose(ctx, rel)).applied, true);
  assert.deepEqual(ctx.changesetBuffer, []);
});

test('workspace deletion is immediate even in confirmation mode, clears read evidence and leaves formal drafts intact', async () => {
  const rel = '_workspace/figures/临时.txt';
  const ctx = fixture({ [rel]: '临时说明'.repeat(12000), 'pending.tex': 'old', '_workspace/large.bin': '' });
  ctx.agentConfig = { confirmBeforeApply: true, allowRunScripts: false };
  fs.truncateSync(path.join(ctx.workspaceDir, 'large.bin'), 21 * 1024 * 1024);
  await propose(ctx, 'pending.tex');
  const original = structuredClone(ctx.changesetBuffer);
  ctx.checkpointDraft = () => assert.fail('workspace deletion must not checkpoint');
  const tools = getPiTools(ctx);
  const run = (name, relative) => tools.find(tool => tool.name === name).execute(name, { path: relative });
  await run('read_file', rel);
  ctx.workspaceReadVersions.set(rel, ctx.reads.get(rel));
  const result = JSON.parse((await run('delete_file', rel)).content[0].text);
  assert.equal(result.scope, 'workspace');
  assert.equal(result.operation, 'delete');
  assert.equal(result.applied, true);
  assert.equal(result.staged, false);
  assert.equal(result.fileReview, undefined);
  assert.match(result.text, /已删除工作区文件/);
  assert.equal(fs.existsSync(path.join(ctx.projectDir, rel)), false);
  assert.ok(!ctx.reads.has(rel) && !ctx.fileReads.has('effective:' + rel) && !ctx.readEvidence.has(rel));
  assert.ok(!ctx.fileObservations.has(rel) && !ctx.workspaceReadVersions.has(rel));
  await assert.rejects(run('delete_file', rel), /不存在/);
  await run('delete_file', '_workspace/large.bin');
  assert.deepEqual(ctx.changesetBuffer, original);
  assert.deepEqual(scanFileChanges(ctx), []);
  assert.equal(fs.readFileSync(path.join(ctx.projectDir, 'pending.tex'), 'utf8'), 'old');
  assert.match((await executeTool('run_in_workspace', { command: 'unused' }, ctx)).error, /确认/);
});

test('workspace deletion refuses stale reads, cancellation, another workspace, special paths, directories and the main file', async () => {
  const rel = '_workspace/file.tex';
  const ctx = fixture({ [rel]: 'before', '_workspace/sub/.git/test': 'git', '_workspace/.build/x': 'x' });
  const other = fixture({ [rel]: 'other' });
  const abs = path.join(ctx.projectDir, rel);
  for (const target of ['_workspace/sub', '_workspace/sub/.git/test', '_workspace/.build/x',
    '_workspace/CON.txt', '_workspace/*', '_workspace/file.tex:stream']) {
    assert.ok((await propose(ctx, target)).error, target);
  }
  assert.ok((await propose({ ...ctx, workspaceDir: other.workspaceDir }, rel)).error);
  assert.ok((await propose({ ...ctx, project: { main_file: rel } }, rel)).error);
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  await assert.rejects(tool.execute('cancelled', { path: rel }, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(await read(ctx, rel), 'before');
  fs.writeFileSync(abs, 'after!');
  await assert.rejects(tool.execute('changed', { path: rel }), /变化/);
  assert.equal(fs.readFileSync(abs, 'utf8'), 'after!');
  assert.equal(await read(ctx, rel), 'after!');
  await tool.execute('current', { path: rel });
  assert.equal(fs.existsSync(abs), false);
  assert.equal(fs.readFileSync(path.join(other.projectDir, rel), 'utf8'), 'other');
  assert.deepEqual(ctx.changesetBuffer, []);
});

test('a connected workspace rechecks project identity, write access and the live main file before unlinking', async () => {
  const db = getDb();
  const uid = db.prepare("INSERT INTO users(username,password_hash) VALUES ('workspace-delete','unused')").run().lastInsertRowid;
  const pid = db.prepare("INSERT INTO projects(name,owner_id,public_id) VALUES ('workspace',?,'workspace-delete')").run(uid).lastInsertRowid;
  const projectDir = path.join(root, 'projects', String(pid)), workspaceDir = path.join(projectDir, '_workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const rel = '_workspace/chapter.tex', abs = path.join(projectDir, rel);
  fs.writeFileSync(abs, 'workspace');
  const ctx = { db, projectDir, workspaceDir, user: { id: uid }, changesetBuffer: [],
    project: db.prepare('SELECT * FROM projects WHERE id=?').get(pid) };
  const other = fixture({ [rel]: 'other' });
  assert.ok((await propose({ ...ctx, projectDir: other.projectDir, workspaceDir: other.workspaceDir }, rel)).error);
  db.prepare('UPDATE projects SET archived=1 WHERE id=?').run(pid);
  assert.match((await propose(ctx, rel)).error, /归档/);
  db.prepare('UPDATE projects SET archived=0,main_file=? WHERE id=?').run(rel, pid);
  assert.match((await propose(ctx, rel)).error, /主文件/);
  assert.equal(fs.readFileSync(abs, 'utf8'), 'workspace');
  db.prepare("UPDATE projects SET main_file='main.tex' WHERE id=?").run(pid);
  assert.equal((await propose(ctx, rel)).applied, true);
  assert.equal(fs.existsSync(abs), false);
});

test('copy classifies by destination extension and keeps original asset bytes for add and replacement review', async () => {
  const old = Buffer.from([0, 255, 13, 10]), svg = '<svg>新图</svg>\r\n';
  const ctx = fixture({ 'figure.svg': old, '_workspace/draft.txt': svg });
  ctx.user = { role: 'admin' };
  const copy = targetPath => executeTool('copy_to_project', { workspacePath: 'draft.txt', targetPath }, ctx);
  assert.equal((await copy('figure.svg')).fileReview, 'replace');
  assert.equal((await copy('new.PDF')).fileReview, 'add');
  assert.deepEqual(ctx.changesetBuffer[0], { path: 'figure.svg', before: old.toString('base64'),
    after: Buffer.from(svg).toString('base64'), encoding: 'base64' });
  assert.deepEqual(fs.readFileSync(path.join(ctx.projectDir, 'figure.svg')), old);
  assert.equal(fs.existsSync(path.join(ctx.projectDir, 'new.PDF')), false);
  assert.equal((await executeTool('write_file', { path: 'new.svg', content: svg }, ctx)).fileReview, 'add');
  assert.equal((await executeTool('edit_file', { path: 'new.svg', search: '新图', replace: '更新图' }, ctx)).fileReview, 'add');
  assert.equal((await executeTool('write_file', { path: 'text.tex', content: svg }, ctx)).fileReview, null);
  assert.equal((await copy('_workspace/figure.svg')).applied, true);
});

test('a short read in a recovery probe cannot become a partial or silently retried baseline', async t => {
  const ctx = fixture({ 'old.tex': 'original' });
  const tool = getPiTools(ctx).find(tool => tool.name === 'delete_file');
  t.mock.method(fs, 'readSync', () => 0, { times: 1 });
  await assert.rejects(tool.execute('short', { path: 'old.tex' }), /变化/);
  assert.deepEqual(ctx.changesetBuffer, []);
});

test('a fresh search with no matches clears a stale deletion attempt in the Pi recovery guard', async () => {
  const ctx = fixture({ 'old.tex': 'before' });
  const tools = getPiTools(ctx);
  const run = (name, params) => tools.find(tool => tool.name === name).execute(name, { path: 'old.tex', ...params });
  await run('read_file', { find: 'absent' });
  fs.writeFileSync(path.join(ctx.projectDir, 'old.tex'), 'after');
  await assert.rejects(run('delete_file'), /变化/);
  await assert.rejects(run('delete_file'), /重复失败/);
  await run('read_file', { find: 'absent' });
  await run('delete_file');
  assert.equal(ctx.changesetBuffer[0].before, 'after');
});

test('parallel editors keep a parent deletion read-only and cannot claim it in their edit scope', async () => {
  const ctx = fixture({ 'old.tex': 'original' });
  await propose(ctx, 'old.tex');
  const tasks = path => [{ id: 'editor', task: 'Edit text', scope: [{ path }] }];
  assert.throws(() => createParallelEditSession({ ctx, tasks: tasks('old.tex') }), /删除提案/);
  const session = createParallelEditSession({ ctx, tasks: tasks('main.tex') });
  const changesetBuffer = createEditorDraft(session, 'editor');
  assert.equal((await read({ ...ctx, changesetBuffer }, 'old.tex')).code, 'FILE_DELETION_PENDING');
  assert.deepEqual(validateEditorChanges({ session, taskId: 'editor', changesetBuffer }), []);
  changesetBuffer.find(file => file.path === 'old.tex').after = 'resurrected';
  assert.throws(() => validateEditorChanges({ session, taskId: 'editor', changesetBuffer }), /范围外/);
});

test('preview and compilation cache distinguish removing the file from writing zero bytes',
  { skip: process.env.CORELATEX_DESKTOP === '1' }, async t => {
    // Exercise real preview staging and cached diagnostics without requiring a TeX installation.
    const db = getDb();
    const uid = db.prepare("INSERT INTO users(username,password_hash,role) VALUES ('deletion','unused','admin')").run().lastInsertRowid;
    const pid = db.prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES ('Preview',?,'delete-preview','system')").run(uid).lastInsertRowid;
    const projectDir = path.join(root, 'projects', String(pid));
    const ctx = { projectDir, changesetBuffer: [], compilationCache: createCompilationCache(),
      user: db.prepare('SELECT * FROM users WHERE id=?').get(uid),
      project: db.prepare('SELECT * FROM projects WHERE id=?').get(pid) };
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'main.tex'), 'main');
    fs.writeFileSync(path.join(projectDir, 'old.tex'), 'original');
    for (const key of ['PATH', 'TEXINPUTS', 'BIBINPUTS', 'BSTINPUTS', 'TEXMFHOME', 'TEXMFLOCAL']) {
      const old = process.env[key];
      process.env[key] = key === 'PATH' ? root : '';
      t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    t.after(() => ctx.compilationCache.cleanup());
    const preview = async () => {
      const presentation = {};
      const out = await executeTool('compile_and_preview', {}, { ...ctx, presentation });
      assert.equal(presentation.compile?.previewMode, true, out.error);
      return presentation.compileEvidence;
    };
    const copy = path.join(projectDir, '.preview', 'old.tex');
    await propose(ctx, 'old.tex');
    const deletion = await preview();
    assert.ok(deletion.inputKey);
    assert.equal(fs.existsSync(copy), false);
    assert.equal((await preview()).reused, true);
    ctx.changesetBuffer[0].after = '';
    const empty = await preview();
    assert.equal(empty.reused, false);
    assert.notEqual(deletion.inputKey, empty.inputKey);
    assert.equal(fs.statSync(copy).size, 0);
    assert.equal(fs.readFileSync(path.join(projectDir, 'old.tex'), 'utf8'), 'original');
  });
