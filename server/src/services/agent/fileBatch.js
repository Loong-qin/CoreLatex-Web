import fs from 'node:fs';
import path from 'node:path';
import { touchProject } from '../../access.js';
import { reloadProjectPathRooms, reloadProjectRooms, replaceProjectRoomContent } from '../../collab.js';
import { projectDir } from '../../config.js';
import { HttpError, safeJoin } from '../../util.js';
import { isReviewAssetPath } from './fileReview.js';

export function conflictError(paths) {
  return new HttpError(409, `文件在变更生成后已被修改，请先处理冲突：${paths.join(', ')}`);
}

// safeJoin checks the spelling. Recheck the actual path before reading,
// installing or rolling back, including every existing parent directory.
export function reviewFileTarget(dir, filePath) {
  const abs = safeJoin(dir, filePath);
  let current = path.resolve(dir);
  for (const part of ['', ...path.relative(dir, abs).split(path.sep)]) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { abs };
    if (stat.isSymbolicLink()) throw new HttpError(403, '不能通过符号链接审阅文件');
    if (current === abs && stat.isFile()) return { abs, stat };
    if (current === abs || !stat.isDirectory()) throw conflictError([filePath]);
  }
}

function createJournal(dir) {
  const build = path.join(dir, '.build');
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new HttpError(403, '项目目录不能是符号链接');
  fs.mkdirSync(build, { recursive: true });
  if (fs.lstatSync(build).isSymbolicLink()) throw new HttpError(403, '项目事务目录不能是符号链接');
  return fs.mkdtempSync(path.join(build, '.changeset-'));
}

// null means absence on either side. An empty string is a real file.
// expectedCurrent holds raw bytes or UTF-8, content uses the row's encoding.
function writeBytes({ row, content }) {
  return Buffer.from(content, row.content_encoding || 'utf8');
}

function stageWrite(dir, journal, write, index) {
  const { abs, stat } = reviewFileTarget(dir, write.row.file_path);
  if (write.expectedCurrent === undefined || !!stat !== (write.expectedCurrent !== null))
    throw conflictError([write.row.file_path]);
  const prefix = path.join(journal, String(index));
  const next = prefix + '.after';
  if (write.content !== null) fs.writeFileSync(next, writeBytes(write), stat ? { mode: stat.mode } : {});
  return { ...write, abs, next, backup: prefix + '.before', backed: false, installed: false };
}

function createParents(parent, createdDirs) {
  let created = fs.mkdirSync(parent, { recursive: true });
  if (!created) return;
  createdDirs.push(created);
  for (const part of path.relative(created, parent).split(path.sep).filter(Boolean)) {
    created = path.join(created, part);
    createdDirs.push(created);
  }
}

// Both installation and rollback must fail if an editor recreated the path.
// A link publishes the complete file without extra disk space. Volumes that
// lack hard links still support an exclusive copy.
function publishFile(source, target) {
  const stat = fs.lstatSync(source, { bigint: true });
  if (!stat.isFile()) throw new Error('事务文件已变化，无法自动恢复');
  try { fs.linkSync(source, target); }
  catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error;
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    return fs.lstatSync(target, { bigint: true });
  }
  return stat;
}

function installWrite(dir, item, createdDirs) {
  const file = item.row.file_path;
  const { stat } = reviewFileTarget(dir, file);
  if (item.expectedCurrent === null) {
    if (stat) throw conflictError([file]);
    createParents(path.dirname(item.abs), createdDirs);
  } else {
    if (!stat) throw conflictError([file]);
    fs.renameSync(item.abs, item.backup);
    item.backed = true;
    // Compare the bytes actually taken off disk, including saves during staging.
    if (!fs.lstatSync(item.backup).isFile() || !fs.readFileSync(item.backup).equals(Buffer.from(item.expectedCurrent)))
      throw conflictError([file]);
  }
  if (item.content === null) return;
  try { item.installed = publishFile(item.next, item.abs); }
  catch (error) {
    if (error.code === 'EEXIST') throw conflictError([file]);
    throw error;
  }
}

function unchanged(file, installed) {
  const stat = fs.lstatSync(file, { bigint: true });
  return stat.isFile() && stat.dev === installed.dev && stat.ino === installed.ino
    && stat.size === installed.size && stat.mtimeNs === installed.mtimeNs;
}

function rollbackWrite(dir, item) {
  if (!item.installed && !item.backed) return;
  const file = item.row.file_path;
  reviewFileTarget(dir, file);
  if (item.installed) {
    if (!unchanged(item.abs, item.installed)) throw conflictError([file]);
    // Verify the moved file too. If a save won the race, return that save
    // exclusively and keep the original backup for manual recovery.
    const held = item.next + '.rollback';
    fs.renameSync(item.abs, held);
    try {
      if (!unchanged(held, item.installed) || !fs.readFileSync(held).equals(writeBytes(item))) throw conflictError([file]);
    } catch (error) {
      publishFile(held, item.abs);
      throw error;
    }
  }
  if (item.backed) publishFile(item.backup, item.abs);
}

function rollback(dir, prepared, createdDirs) {
  const failures = [];
  for (const item of prepared.reverse()) {
    try { rollbackWrite(dir, item); }
    catch (error) { failures.push(error); }
  }
  // Never remove a directory that now contains another editor's work.
  for (const folder of createdDirs.reverse()) {
    try { fs.rmdirSync(folder); }
    catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) failures.push(error);
    }
  }
  return failures;
}

function updateRooms(projectId, writes) {
  for (const { row, content } of writes) {
    try {
      if (content === null) reloadProjectPathRooms(projectId, row.file_path);
      else if (row.content_encoding === 'base64' || isReviewAssetPath(row.file_path)) reloadProjectRooms(projectId, [row.file_path]);
      else replaceProjectRoomContent(projectId, row.file_path, content);
    } catch {
      reloadProjectRooms(projectId, [row.file_path]);
    }
  }
}

/** Plan inside the transaction so review baselines roll back with decisions.
 * Stage all files before installing any, then publish only committed changes. */
export function commitFileBatch(db, { project_id: projectId }, plan, commit) {
  const dir = projectDir(projectId);
  const createdDirs = [];
  let writes, journal, prepared = [];
  let keepJournal = false;
  try {
    db.transaction(() => {
      writes = typeof plan === 'function' ? plan() : plan;
      if (writes.length) {
        journal = createJournal(dir);
        prepared = writes.map((write, index) => stageWrite(dir, journal, write, index));
        for (const item of prepared) installWrite(dir, item, createdDirs);
      }
      commit(writes);
      if (writes.length) touchProject(projectId);
    })();
  } catch (error) {
    const failures = rollback(dir, prepared, createdDirs);
    if (failures.length) {
      keepJournal = true;
      throw new AggregateError([error, ...failures], '文件回滚失败，请保留并恢复事务目录：' + journal);
    }
    throw error;
  } finally {
    if (journal && !keepJournal) {
      try { fs.rmSync(journal, { recursive: true, force: true }); }
      catch (error) { console.warn('[changeset] 无法清理事务临时目录 ' + journal + ': ' + error.message); }
    }
  }
  updateRooms(projectId, writes);
}
