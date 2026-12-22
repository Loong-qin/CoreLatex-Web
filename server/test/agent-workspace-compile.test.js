import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { compileWorkspaceTex, workspaceSourceMatches } from '../src/services/agent/workspaceCompile.js';

const mainPath = '_workspace/notes/check.tex';
const sourceText = '\\documentclass{article}\n\\begin{document}Check\\end{document}\n';

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-workspace-compile-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const projectDir = path.join(temp, 'project');
  const source = path.join(projectDir, mainPath);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, sourceText);
  const pdfPath = path.join(temp, 'output.pdf');
  const ctx = { projectDir, project: { id: 3, main_file: 'main.tex' }, user: { id: 2 } };
  return { ctx, source, pdfPath, temp };
}

function compile(value, ctx, previewCompile) {
  return compileWorkspaceTex(value, ctx, { previewCompile, flush() {}, timeoutMs: 1000 });
}

test('workspace proof identifies the exact frozen source and requires a freshly checked PDF', async t => {
  const { ctx, source, pdfPath } = fixture(t);
  const result = await compile('notes/check.tex', ctx, async ({ project, user, staged, afterCompile, fromMainDirectory }) => {
    assert.equal(project.main_file, mainPath);
    assert.equal(project.id, ctx.project.id);
    assert.equal(user, ctx.user);
    assert.equal(fromMainDirectory, true);
    assert.deepEqual(staged, [{ path: mainPath, after: Buffer.from(sourceText).toString('base64'), encoding: 'base64' }]);
    fs.writeFileSync(pdfPath, '%PDF-1.5\n');
    const compiled = { ok: true, pdfPath };
    afterCompile(compiled);
    return compiled;
  });
  assert.match(result.text, /_workspace\/notes\/check\.tex/);
  assert.deepEqual(result.workspaceCompileEvidence, {
    status: 'succeeded', attempted: true, path: mainPath, code: 'WORKSPACE_COMPILE_SUCCEEDED',
    sourceHash: createHash('sha256').update(sourceText).digest('hex'),
  });
  assert.equal(ctx.project.main_file, 'main.tex');
  assert.equal(result.compileEvidence, undefined);
  const hash = result.workspaceCompileEvidence.sourceHash;
  assert.equal(workspaceSourceMatches(ctx.projectDir, mainPath, hash), true);
  assert.equal(workspaceSourceMatches(ctx.projectDir, 'notes/check.tex', hash), false);
  fs.writeFileSync(source, 'Later change');
  assert.equal(workspaceSourceMatches(ctx.projectDir, mainPath, hash), false);
  fs.unlinkSync(source);
  assert.equal(workspaceSourceMatches(ctx.projectDir, mainPath, hash), false);
});

test('workspace proof rejects a failed compilation even when its output says success and a PDF exists', async t => {
  const { ctx, pdfPath } = fixture(t);
  fs.writeFileSync(pdfPath, '%PDF-1.5\n');
  const result = await compile(mainPath, ctx, async ({ afterCompile }) => {
    const compiled = { ok: false, pdfPath, exitCode: 1, stdout: 'Compilation succeeded', errors: [{ message: 'Engine exited with 1' }] };
    afterCompile(compiled);
    return compiled;
  });
  assert.match(result.error, /Engine exited with 1/);
  assert.deepEqual(result.workspaceCompileEvidence, { status: 'failed', attempted: true, path: mainPath, code: 'WORKSPACE_COMPILE_FAILED' });
});

test('workspace proof rejects a missing or invalid PDF and a changed main file', async t => {
  const { ctx, source, pdfPath } = fixture(t);
  for (const pdfContents of [null, 'this is not a PDF']) {
    if (pdfContents) fs.writeFileSync(pdfPath, pdfContents);
    const result = await compile(mainPath, ctx, async ({ afterCompile }) => {
      const compiled = { ok: true, pdfPath };
      afterCompile(compiled);
      return compiled;
    });
    assert.equal(result.workspaceCompileEvidence.code, 'WORKSPACE_PDF_INVALID');
  }
  const changed = await compile(mainPath, ctx, async ({ afterCompile }) => {
    fs.writeFileSync(pdfPath, '%PDF-1.5\n');
    fs.writeFileSync(source, sourceText.replace('Check', 'Revised'));
    const compiled = { ok: true, pdfPath };
    afterCompile(compiled);
    return compiled;
  });
  assert.equal(changed.workspaceCompileEvidence.code, 'WORKSPACE_TEX_CHANGED');
  assert.equal(changed.workspaceCompileEvidence.status, 'failed');
});

test('workspace proof rejects unsafe paths before invoking TeX', async t => {
  const { ctx } = fixture(t);
  const preview = () => assert.fail('Rejected paths must never reach the compiler');
  for (const requested of ['../other.tex', '_workspace/../other.tex', '/absolute.tex', 'C:\\absolute.tex', 'check.txt']) {
    const result = await compile(requested, ctx, preview);
    assert.equal(result.workspaceCompileEvidence.code, 'WORKSPACE_TEX_PATH');
    assert.equal(result.workspaceCompileEvidence.attempted, false);
  }
});

test('workspace proof rejects symlinked ancestors before invoking TeX', async t => {
  const { ctx, temp } = fixture(t);
  const other = path.join(temp, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'check.tex'), sourceText);
  try {
    fs.symlinkSync(other, path.join(ctx.projectDir, '_workspace', 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.skip('This Windows runner cannot create directory junctions');
    return;
  }
  const linked = await compile('linked/check.tex', ctx, () => assert.fail('Compiler called with a symlinked path'));
  assert.equal(linked.workspaceCompileEvidence.code, 'WORKSPACE_TEX_INPUT');
  assert.equal(linked.workspaceCompileEvidence.attempted, false);
});

test('the workspace compile tool invokes the queued engine from the nested preview source directory', { skip: process.platform === 'win32' }, async t => {
  const { temp } = fixture(t);
  const oldPath = process.env.PATH;
  const oldDataDir = process.env.CORELATEX_DATA_DIR;
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pdflatex'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert.ok(args.includes('-no-shell-escape'));
assert.ok(args.includes('-output-directory=.build'));
assert.equal(args.at(-1), './check.tex');
assert.match(fs.readFileSync(args.at(-1), 'utf8'), /input\\{peer\\}/);
const peer = fs.readFileSync('peer.tex', 'utf8');
fs.writeFileSync('.build/check.pdf', '%PDF-1.5\\n');
console.log('Compilation succeeded');
process.exitCode = peer === 'fail' ? 7 : 0;
`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + oldPath;
  process.env.CORELATEX_DATA_DIR = path.join(temp, 'data');
  let resetDb;
  t.after(() => {
    resetDb?.();
    process.env.PATH = oldPath;
    if (oldDataDir === undefined) delete process.env.CORELATEX_DATA_DIR;
    else process.env.CORELATEX_DATA_DIR = oldDataDir;
  });
  const database = await import('../src/db.js');
  resetDb = database.resetDb;
  const db = database.getDb();
  const { getPiTools } = await import('../src/services/agent/tools.js');
  const { projectDir: storedProjectDir } = await import('../src/config.js');
  const userId = db.prepare("INSERT INTO users(username,password_hash) VALUES ('workspace-proof','unused')").run().lastInsertRowid;
  const projectId = db.prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES ('Workspace proof',?,'workspace-proof','system')").run(userId).lastInsertRowid;
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  const projectDir = storedProjectDir(project.id);
  const workspaceDir = path.join(projectDir, '_workspace');
  const texDir = path.join(workspaceDir, 'notes');
  fs.mkdirSync(texDir, { recursive: true });
  const nestedSource = sourceText.replace('Check', '\\input{peer}');
  fs.writeFileSync(path.join(texDir, 'check.tex'), nestedSource);
  fs.writeFileSync(path.join(texDir, 'peer.tex'), 'pass');
  const ctx = { project, user, projectDir, workspaceDir, changesetBuffer: [], reads: new Map() };
  const tool = getPiTools(ctx).find(candidate => candidate.name === 'run_in_workspace');
  const result = await tool.execute('nested', { workspaceTex: mainPath });
  assert.equal(result.details.workspaceCompileEvidence.status, 'succeeded');
  assert.equal(result.details.workspaceCompileEvidence.path, mainPath);
  assert.equal(ctx.toolEvidence.has('nested'), false);

  fs.writeFileSync(path.join(texDir, 'peer.tex'), 'fail');
  await assert.rejects(tool.execute('nonzero', { workspaceTex: mainPath }), /7/);
  assert.equal(ctx.workspaceCompileEvidence.get('nonzero').status, 'failed');
  assert.equal(fs.existsSync(path.join(projectDir, '.preview', '_workspace', 'notes', '.build', 'check.pdf')), true);
  assert.equal(db.prepare('SELECT count(*) as count FROM compile_jobs WHERE project_id=?').get(project.id).count, 0);
});

test('the Pi adapter records server-owned workspace evidence only, separately from project compilation', async t => {
  const { ctx, pdfPath } = fixture(t);
  const { makePiTool, executeTool } = await import('../src/services/agent/tools.js');
  assert.match((await executeTool('run_in_workspace', { workspaceTex: mainPath, command: 'example' }, ctx)).error, /只能提供一个/);
  for (const agentConfig of [{ confirmBeforeApply: true }, { allowRunScripts: false }]) {
    const blocked = await executeTool('run_in_workspace', { workspaceTex: mainPath }, { ...ctx, agentConfig });
    assert.ok(blocked.error);
    assert.equal(blocked.workspaceCompileEvidence, undefined);
  }
  const simulated = { status: 'succeeded', attempted: true, path: mainPath, code: 'WORKSPACE_COMPILE_SUCCEEDED' };
  const shell = makePiTool({ name: 'run_in_workspace', run: async () => ({ exitCode: 0, stdout: JSON.stringify({ workspaceCompileEvidence: simulated }) }) }, ctx);
  const shellResult = await shell.execute('shell', { command: 'example' });
  assert.equal(shellResult.details.workspaceCompileEvidence, undefined);
  assert.equal(ctx.workspaceCompileEvidence?.has('shell') ?? false, false);

  const trusted = makePiTool({ name: 'run_in_workspace', run: async (params, signal, meta) => {
    const out = await compile(params.workspaceTex, { ...ctx, signal }, async ({ afterCompile }) => {
      fs.writeFileSync(pdfPath, '%PDF-1.5\n');
      const compiled = { ok: true, pdfPath };
      afterCompile(compiled);
      return compiled;
    });
    meta.workspaceCompileEvidence = out.workspaceCompileEvidence;
    return out;
  } }, ctx);
  const verified = await trusted.execute('preview', { workspaceTex: mainPath });
  assert.deepEqual(verified.details.workspaceCompileEvidence, ctx.workspaceCompileEvidence.get('preview'));
  assert.equal(verified.details.workspaceCompileEvidence.status, 'succeeded');
  assert.equal(verified.details.compileEvidence, undefined);
  assert.equal(ctx.toolEvidence?.has('preview'), undefined);
});
