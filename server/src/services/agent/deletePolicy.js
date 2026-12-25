import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, isReservedName, safeJoin } from '../../util.js';

// A deletion carries the complete original bytes in the review journal.
// Bound the snapshot before reading the file, including binary figures.
export const MAX_DELETION_BYTES = 20 * 1024 * 1024;

// Classification only. A direct deletion still has to validate the workspace
// root, every component and the current project entry point.
export function isWorkspaceDeletionPath(rel) {
  return typeof rel === 'string' && rel.startsWith('_workspace/');
}

export function checkDeletionTarget(project, rel, root, { restore = false } = {}) {
  return checkTarget(project, rel, root, { restore });
}

// Additions may create a new subdirectory. Existing components have to be
// ordinary project entries, subject to the same checks as file removals.
export function projectAssetTarget(project, rel, root) {
  return checkTarget(project, rel, root, { write: true });
}

function checkTarget(project, rel, root, { restore = false, workspace = false, write = false }) {
  const abs = safeJoin(root, rel);
  const parts = rel.split('/');
  if (/[\\:\x00-\x1f]/.test(rel) || parts.some(p => !p || p === '.' || p === '..')) {
    throw new HttpError(400, '请指定单个项目文件的完整相对路径');
  }
  const names = workspace ? parts.slice(1) : parts;
  if (names.some(p => isReservedName(p.toLowerCase()) || p.toLowerCase() === '_workspace')) {
    throw new HttpError(403, '禁止操作系统目录中的文件或使用非规范工作区路径');
  }
  if ((workspace || (write && process.platform === 'win32')) && names.some(p => /[<>|?*\x7f]|[. ]$/.test(p) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(p))) {
    throw new HttpError(400, '文件名不能包含特殊名称或通配符');
  }
  const main = path.resolve(root, project.main_file || project.mainFile || 'main.tex');
  const protectedMain = () => new HttpError(403, write ? '不能通过工作区或附件覆写项目主文件' : '不能删除项目主文件');
  if (!restore && path.relative(abs, main) === '') throw protectedMain();
  let current = path.resolve(root);
  if (fs.lstatSync(current).isSymbolicLink()) throw new HttpError(403, '项目根目录不能是符号链接');
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new HttpError(403, '不能通过符号链接操作文件');
    if (write && !stat) return { abs };
    if (write && process.platform === 'win32' && path.basename(fs.realpathSync.native(current)) !== part) {
      throw new HttpError(400, '请使用文件树中显示的原始路径');
    }
    if (current !== abs) {
      if (!stat?.isDirectory()) throw new HttpError(409, '原目录已不存在或已更改');
      continue;
    }
    if (restore) {
      if (stat) throw new HttpError(409, '已有同名文件或目录，无法覆盖恢复');
      return { abs };
    }
    if (!stat) throw new HttpError(404, '项目文件不存在');
    if (!stat.isFile()) throw new HttpError(400, '只能操作普通文件，不能操作目录');
    if (workspace && stat.nlink !== 1) throw new HttpError(403, '工作区不能直接修改或删除硬链接文件');
    if (!workspace && !write && stat.size > MAX_DELETION_BYTES) throw new HttpError(413, '删除审阅支持单个不超过 20 MiB 的文件');
    // Require the project's actual spelling, including on case-insensitive
    // volumes, to avoid Windows short names and duplicate approval identities.
    if ((workspace || process.platform === 'win32') && path.relative(fs.realpathSync.native(root), fs.realpathSync.native(abs)).split(path.sep).join('/') !== rel) {
      throw new HttpError(400, '请使用文件树中显示的原始路径');
    }
    if (workspace && fs.existsSync(main) && path.relative(fs.realpathSync.native(main), fs.realpathSync.native(abs)) === '') {
      throw protectedMain();
    }
    return { abs, stat };
  }
}

export function readDeletionTarget(project, rel, root) {
  const check = () => checkDeletionTarget(project, rel, root);
  return readCheckedTarget(check(), check);
}

// Workspace removal does not keep a review snapshot. Hash a previously
// observed file in bounded chunks, and avoid reading untouched large assets.
export function workspaceFileTarget(project, rel, root, workspaceDir, { write = false, observed } = {}) {
  if (!isWorkspaceDeletionPath(rel) || !workspaceDir || path.resolve(workspaceDir) !== path.resolve(root, '_workspace')) {
    throw new HttpError(403, '只能直接操作当前项目 _workspace/ 下的文件');
  }
  const check = () => checkTarget(project, rel, root, { workspace: true, write });
  const target = check();
  const hash = observed === undefined ? undefined : readCheckedTarget(target, check, createHash('sha256'));
  return { ...target, hash };
}

function readCheckedTarget({ abs, stat }, check, hash) {
  const changed = () => new HttpError(409, '项目文件已变化，请重新核对后再提交删除');
  const same = other => other.isFile() && stat.dev === other.dev && stat.ino === other.ino &&
    stat.size === other.size && stat.mtimeMs === other.mtimeMs && stat.ctimeMs === other.ctimeMs;
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!same(fs.fstatSync(fd))) throw changed();
    const bytes = Buffer.alloc(hash ? Math.min(stat.size, 64 * 1024) : stat.size);
    for (let used = 0; used < stat.size;) {
      const count = fs.readSync(fd, bytes, hash ? 0 : used, Math.min(bytes.length, stat.size - used), used);
      if (!count) throw changed();
      if (hash) hash.update(bytes.subarray(0, count));
      used += count;
    }
    if (!same(check().stat)) throw changed();
    return hash ? hash.digest('hex') : bytes;
  } finally {
    fs.closeSync(fd);
  }
}
