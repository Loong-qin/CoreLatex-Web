import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { diffLines, createTwoFilesPatch } from 'diff';
import { getDb } from '../../db.js';
import { projectDir } from '../../config.js';
import { touchProject } from '../../access.js';
import { assertStorageQuota } from '../../quotas.js';
import { flushProjectRooms, reloadProjectRooms, reloadProjectPathRooms, replaceProjectRoomContent } from '../../collab.js';
import { checkDeletionTarget, projectAssetTarget, readDeletionTarget } from './deletePolicy.js';
import { fileReviewFields, fileReviewHash, isReviewAssetPath, previewMimeType, rowReviewKind } from './fileReview.js';
import { safeJoin, HttpError, isUtf8Text } from '../../util.js';
import { mergeProposalText } from '../textEdits.js';
import {
  applyReviewEdits, assertReviewSnapshot, matchesReviewSnapshot, pendingTextReviews, planReviewHunk,
  prepareReviewForAi, readReviewCurrent, rebuildRemainingReview, recordAiReviewChange, settleAppliedReviews,
  signReviewSnapshot, synchronizeReviewState, verifyReviewSnapshot, writeReviewState,
} from './reviewState.js';

/**
 * 变更集（changeset）：agent 写文件修改的 before/after 记录。
 * status 语义：pending = 待审查；accepted = 用户保留/应用；reverted = 用户撤销/放弃。
 * changeset_files.applied 记录该文件是否实际写盘；pending 文件据此决定应用还是仅确认。
 * changesets.applied 为聚合值：待审文件均已写盘，或审阅流程已全部了结。
 */

function statDiff(before, after) {
  let adds = 0;
  let dels = 0;
  if (after === null) {
    // A whole-file deletion needs no token arrays or line diff.
    const text = before ?? '';
    for (let i = 0; i < text.length; ++i) if (text.charCodeAt(i) === 10) ++dels;
    if (text && !text.endsWith('\n')) ++dels;
    return { adds, dels };
  }
  for (const part of diffLines(before ?? '', after ?? '')) {
    if (part.added) adds += part.count || 0;
    else if (part.removed) dels += part.count || 0;
  }
  return { adds, dels };
}

function loadChangeset(db, changesetId) {
  const cs = db.prepare('SELECT * FROM changesets WHERE id = ?').get(changesetId);
  if (!cs) throw new HttpError(404, '变更集不存在');
  return cs;
}

function refreshStatus(db, changesetId) {
  const rows = db.prepare('SELECT status, applied FROM changeset_files WHERE changeset_id = ?').all(changesetId);
  const pending = rows.filter((r) => r.status === 'pending');
  const status = rows.length && !pending.length
    ? (rows.some((r) => r.status === 'accepted') ? 'accepted' : 'reverted')
    : 'pending';
  // 已了结变更集保持 applied=true；待审时必须逐文件判断是否实际写盘。
  const applied = pending.every((r) => r.applied) ? 1 : 0;
  db.prepare('UPDATE changesets SET status = ?, applied = ? WHERE id = ?').run(status, applied, changesetId);
}

function currentContent(dir, filePath, encoding = 'utf8') {
  try {
    const bytes = fs.readFileSync(safeJoin(dir, filePath));
    if (encoding === 'utf8' && !isUtf8Text(bytes)) {
      throw new HttpError(422, '无法按 UTF-8 文本合并当前文件：' + filePath);
    }
    return bytes.toString(encoding);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err; // 不把读取错误当成“不存在”再覆盖。
  }
}

function oldestAppliedPending(db, projectId, filePath) {
  return db.prepare(`SELECT cf.id, cf.before_content FROM changeset_files cf
    JOIN changesets c ON c.id = cf.changeset_id
    WHERE c.project_id = ? AND cf.file_path = ? AND cf.status = 'pending' AND cf.applied = 1 AND cf.content_encoding = 'utf8'
    ORDER BY c.id ASC, cf.id ASC LIMIT 1`).get(projectId, filePath);
}

function refreshReviewBase(db, projectId, filePath, previousFirst) {
  rebuildRemainingReview(projectId, filePath);
}

function conflictError(paths) {
  return new HttpError(409, `文件在变更生成后已被修改，请先处理冲突：${paths.join(', ')}`);
}

function isBinary(row) { return row.content_encoding === 'base64'; }
// null is absence, including for an existing zero-byte file. Only an explicit
// per-file deletion decision can move this type of proposal out of pending.
function isDeletion(row) { return row.after_content === null; }
function pendingRows(db, changesetId, filePath, unappliedOnly = false) {
  // Reviewing one figure shouldn't materialize every other binary snapshot.
  return db.prepare(`SELECT * FROM changeset_files WHERE changeset_id=? AND status='pending'
    AND (? IS NULL OR file_path=?) AND (?=0 OR applied=0)`)
    .all(changesetId, filePath || null, filePath || null, Number(unappliedOnly));
}
function diskContent(dir, row) { return currentContent(dir, row.file_path, row.content_encoding || 'utf8'); }

function planProposal(dir, row) {
  const current = diskContent(dir, row);
  const before = row.before_content ?? null;
  const after = row.after_content ?? '';
  if (current === before || current === after) return { row, current, content: after, overlap: false };
  if (isBinary(row) || current === null || before === null) return { row, current, content: after, overlap: true };
  return { row, current, ...mergeProposalText(before, after, current) };
}

function proposalContentHash(plan) {
  // Bind approval to both sides of the displayed diff, including file absence.
  return createHash('sha256').update(JSON.stringify([plan.current, plan.content])).digest('hex');
}

function markProposalApplied(db, plan) {
  const { row, current, content } = plan;
  if (current === row.before_content && content === row.after_content) {
    db.prepare('UPDATE changeset_files SET applied = 1 WHERE id = ?').run(row.id);
  } else {
    const { adds, dels } = isBinary(row) ? { adds: 0, dels: 0 } : statDiff(current, content);
    db.prepare('UPDATE changeset_files SET applied=1, before_content=?, after_content=?, adds=?, dels=? WHERE id=?')
      .run(current, content, adds, dels, row.id);
  }
}

/** Prepare all bytes first, then journal same-filesystem renames inside one DB transaction.
 * A write or DB failure restores every original before publishing collaborative updates.
 * If the filesystem also refuses rollback, keep the journal for manual recovery. */
function commitFileBatch(db, cs, writes, commit) {
  const dir = projectDir(cs.project_id);
  let journal;
  const prepared = [];
  let keepJournal = false;
  try {
    if (writes.length) {
      fs.mkdirSync(path.join(dir, '.build'), { recursive: true });
      if (fs.lstatSync(path.join(dir, '.build')).isSymbolicLink()) throw new HttpError(403, '项目事务目录不能是符号链接');
      journal = fs.mkdtempSync(path.join(dir, '.build', '.changeset-'));
      for (const [index, write] of writes.entries()) {
        const abs = safeJoin(dir, write.row.file_path);
        const exists = fs.existsSync(abs);
        if (write.exclusive && exists) throw conflictError([write.row.file_path]);
        const item = { ...write, abs, backup: path.join(journal, index + '.before'), next: path.join(journal, index + '.after'), existed: exists, backed: false, installed: false };
        if (write.content !== null) {
          const bytes = Buffer.from(write.content ?? '', write.row.content_encoding || 'utf8');
          fs.writeFileSync(item.next, bytes, exists ? { mode: fs.statSync(abs).mode } : {});
        }
        prepared.push(item);
      }
    }
    db.transaction(() => {
      for (const item of prepared) {
        fs.mkdirSync(path.dirname(item.abs), { recursive: true });
        if (item.exclusive) {
          // An external editor may have recreated the file since the dialog.
          // Exclusive copy also works on Windows volumes without hard links.
          try { fs.copyFileSync(item.next, item.abs, fs.constants.COPYFILE_EXCL); }
          catch (error) {
            if (error.code === 'EEXIST') throw conflictError([item.row.file_path]);
            throw error;
          }
          item.installed = true;
          continue;
        }
        if (item.existed) { fs.renameSync(item.abs, item.backup); item.backed = true; }
        // An external editor can save while a diff or a batch is being
        // prepared. Check the actual bytes moved into the rollback journal.
        if (item.expectedCurrent !== undefined &&
            (!item.backed || !fs.lstatSync(item.backup).isFile() ||
              !fs.readFileSync(item.backup).equals(Buffer.from(item.expectedCurrent)))) {
          throw conflictError([item.row.file_path]);
        }
        if (item.content !== null) { fs.renameSync(item.next, item.abs); item.installed = true; }
      }
      commit();
      if (writes.length) touchProject(cs.project_id);
    })();
  } catch (error) {
    const failures = [];
    for (const item of [...prepared].reverse()) {
      try {
        if (item.installed) fs.rmSync(item.abs, { force: true });
        if (item.backed) fs.renameSync(item.backup, item.abs);
      } catch (rollbackError) { failures.push(rollbackError); }
    }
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
  // Disk and DB now agree. Never broadcast partial writes.
  for (const { row, content } of writes) {
    try {
      if (content === null) reloadProjectPathRooms(cs.project_id, row.file_path);
      else if (isBinary(row) || isReviewAssetPath(row.file_path)) reloadProjectRooms(cs.project_id, [row.file_path]);
      else replaceProjectRoomContent(cs.project_id, row.file_path, content);
    } catch {
      reloadProjectRooms(cs.project_id, [row.file_path]);
    }
  }
}

/** Only byte-level net changes are reviewable. File absence differs from an
 * existing empty file, so null -> '' remains a meaningful file creation. */
export function filterMeaningfulChanges(files = []) {
  return (Array.isArray(files) ? files : []).filter((file) => {
    if (!file || typeof file.path !== 'string' || !file.path) return false;
    const before = file.before ?? null;
    const after = file.after ?? null;
    if (before === null || after === null) return before !== after;
    const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
    return !Buffer.from(before, encoding).equals(Buffer.from(after, encoding));
  });
}

export function createChangeset({ projectId, chatId, files }) {
  files = filterMeaningfulChanges(files);
  if (!files.length) return { id: null, files: [] };
  const db = getDb();
  return db.transaction(() => {
    const info = db.prepare("INSERT INTO changesets (project_id, chat_id, status, applied) VALUES (?,?,'pending',0)")
      .run(projectId, chatId ?? null);
    const id = Number(info.lastInsertRowid);
    const insert = db.prepare('INSERT INTO changeset_files (changeset_id,file_path,before_content,after_content,content_encoding,adds,dels,status) VALUES (?,?,?,?,?,?,?,?)');
    const out = [];
    for (const file of files) {
      const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
      const { adds, dels } = encoding === 'base64' ? { adds: 0, dels: 0 } : statDiff(file.before, file.after);
      insert.run(id, file.path, file.before, file.after, encoding, adds, dels, 'pending');
      out.push({ filePath: file.path, adds, dels, status: 'pending', binary: false,
        ...fileReviewFields({ file_path: file.path, before_content: file.before, after_content: file.after, content_encoding: encoding }) });
    }
    return { id, files: out };
  })();
}

/** Exact review identity, not a content-deduplication key. It changes on any
 * file decision, application, or proposal revision. */
export function pendingChangesetState(changesetId) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  const rows = db.prepare('SELECT * FROM changeset_files WHERE changeset_id = ? ORDER BY id').all(changesetId);
  return { cs, rows, fingerprint: createHash('sha256').update(JSON.stringify([cs, rows])).digest('hex') };
}

/** Continue one identified draft. Reviewed/applied history is never rewritten. */
export function revisePendingChangeset({ id, projectId, chatId, files, fingerprint }) {
  const db = getDb();
  return db.transaction(() => {
    const state = pendingChangesetState(id);
    if (state.cs.project_id !== projectId || state.cs.chat_id !== chatId ||
        state.fingerprint !== fingerprint || state.cs.status !== 'pending' || state.cs.applied ||
        state.rows.some(row => row.status !== 'pending' || row.applied)) {
      throw new HttpError(409, '草稿的审核状态已变化，不能覆盖已应用、保留或撤销的提案；请先完成当前审核再继续。');
    }
    files = filterMeaningfulChanges(files);
    const byPath = new Map(state.rows.map(row => [row.file_path, row]));
    const kept = new Set(files.map(file => file.path));
    for (const row of state.rows) if (!kept.has(row.file_path))
      db.prepare('DELETE FROM changeset_files WHERE id = ?').run(row.id);
    for (const file of files) {
      const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
      const { adds, dels } = encoding === 'base64' ? { adds: 0, dels: 0 } : statDiff(file.before, file.after);
      const row = byPath.get(file.path);
      if (row) db.prepare('UPDATE changeset_files SET before_content=?,after_content=?,content_encoding=?,adds=?,dels=? WHERE id=?')
        .run(file.before, file.after, encoding, adds, dels, row.id);
      else db.prepare("INSERT INTO changeset_files(changeset_id,file_path,before_content,after_content,content_encoding,adds,dels,status,applied) VALUES(?,?,?,?,?,?,?,'pending',0)")
        .run(id, file.path, file.before, file.after, encoding, adds, dels);
    }
    db.prepare('UPDATE changesets SET proposal_revision=proposal_revision+1 WHERE id=?').run(id);
    if (!files.length) db.prepare("UPDATE changesets SET status='reverted',applied=1 WHERE id=?").run(id);
    return { id };
  })();
}

/** 自动应用前先同步协作正文并合并独立修改，重叠提案保留待审。
 * @returns {{applied: number, skipped: string[], rebased?: string[]}} */
export function applyChangeset(changesetId, { allOrNothing = false, filePath = undefined, expectedRevision = undefined, manual = false } = {}) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  if (expectedRevision !== undefined) assertProposalRevision(cs, expectedRevision);
  flushProjectRooms(cs.project_id, { strict: true });
  const dir = projectDir(cs.project_id);
  let rows = pendingRows(db, changesetId, filePath, true);
  // The /apply endpoint, default delivery and restart recovery all share this
  // gate. File operations must be reviewed against immutable snapshots.
  if (rows.some(rowReviewKind)) {
    if (manual || filePath) throw new HttpError(409, '请在文件审核中逐个确认新增、替换或删除');
    rows = rows.filter(row => !rowReviewKind(row));
    if (!rows.length) return { applied: 0, skipped: [] };
  }
  const plans = rows.map(row => planProposal(dir, row));
  const ready = plans.filter(plan => !plan.overlap);
  const skipped = plans.filter(plan => plan.overlap).map(plan => plan.row.file_path);
  // Automatic agent delivery must not apply a subset and then claim that the
  // entire draft was delivered when any edited file conflicts with the user.
  if (allOrNothing && skipped.length) return { applied: 0, skipped };
  for (const { row, current } of ready) if (!isBinary(row)) prepareReviewForAi(cs.project_id, row.file_path, current);
  commitFileBatch(db, cs, ready.filter(plan => plan.current !== plan.content), () => {
    for (const plan of ready) {
      markProposalApplied(db, plan);
      if (plan.current === plan.content) {
        // The edits are already present. A second owner for identical bytes
        // would expose an empty review or allow undoing the author's work.
        db.prepare("UPDATE changeset_files SET status='accepted' WHERE id=?").run(plan.row.id);
      } else if (!isBinary(plan.row)) {
        recordAiReviewChange(cs.project_id, plan.row.file_path, plan.current, plan.content);
      }
    }
    refreshStatus(db, changesetId);
  });
  if (skipped.length) console.log(`[changeset] #${changesetId} 运行期间被人工修改,转人工审查:${skipped.join(', ')}`);
  const rebased = ready.filter(plan => plan.current !== plan.row.before_content).map(plan => plan.row.file_path);
  return { applied: ready.length, skipped, ...(rebased.length && { rebased }) };
}

// ---------- 审阅基线（滚动基线模型） ----------
// 每个 (项目, 文件) 维护一份「上次确认时的内容」快照；审阅 = diff(基线, 当前文档)。
// agent 新一轮修改不产生新条目，自然并入同一份滚动 diff；
// 用户逐块「保存」即把基线对应区域更新为文档内容；全部处理完毕后删除基线行。

export function ensureReviewBase(projectId, filePath, fallbackContent = '') {
  const db = getDb();
  const row = db
    .prepare('SELECT base_content FROM review_bases WHERE project_id = ? AND file_path = ?')
    .get(projectId, filePath);
  if (row) return row.base_content ?? '';
  db.prepare('INSERT INTO review_bases (project_id, file_path, base_content) VALUES (?,?,?)')
    .run(projectId, filePath, fallbackContent);
  return fallbackContent;
}

export function getReviewBase(projectId, filePath) {
  const db = getDb();
  const row = db
    .prepare('SELECT base_content FROM review_bases WHERE project_id = ? AND file_path = ?')
    .get(projectId, filePath);
  return row ? (row.base_content ?? '') : null;
}

export function setReviewBase(projectId, filePath, content) {
  writeReviewState(projectId, filePath, content, readReviewCurrent(projectId, filePath) ?? '');
}

/** Read one synchronized snapshot; callers must not fetch base and current separately. */
export function getReviewSnapshot(projectId, filePath) {
  flushProjectRooms(projectId, { strict: true });
  const current = currentContent(projectDir(projectId), filePath);
  return withReviewProof(projectId, filePath, synchronizeReviewState(projectId, filePath, current));
}

function withReviewProof(projectId, filePath, snapshot) {
  if (!snapshot.pending) return snapshot;
  // Hunk decisions leave applied rows intact. A newly applied row changes the
  // generation even if it restores the same text while another hunk stays pending.
  const { first, last, applied } = getDb().prepare(`SELECT
      MIN(CASE WHEN cf.status = 'pending' AND cf.content_encoding = 'utf8' THEN cf.id END) AS first,
      MAX(cf.id) AS last, COUNT(*) AS applied
    FROM changeset_files cf JOIN changesets c ON c.id = cf.changeset_id
    WHERE c.project_id = ? AND cf.file_path = ? AND cf.applied = 1`).get(projectId, filePath);
  return first ? { ...snapshot, reviewProof: signReviewSnapshot(projectId, filePath, `${first}:${last}:${applied}`, snapshot) } : snapshot;
}

export function updateReviewBase(projectId, filePath, { content, revision, current }) {
  const snapshot = getReviewSnapshot(projectId, filePath);
  assertReviewSnapshot(snapshot, revision, current);
  if (typeof content !== 'string') throw new HttpError(400, '缺少 content 参数');
  if (!snapshot.pending) throw new HttpError(409, '该文件已无待审AI修改');
  writeReviewState(projectId, filePath, content, snapshot.current);
  return withReviewProof(projectId, filePath, synchronizeReviewState(projectId, filePath, snapshot.current));
}

// Edited reviews can grow a shared project. Charge only the net growth of
// the proposed writes, against the account that owns the project's files.
function checkReviewGrowth(db, projectId, writes) {
  const growth = writes.reduce((sum, write) => sum + Buffer.byteLength(write.content) - Buffer.byteLength(write.expectedCurrent), 0);
  if (growth <= 0) return;
  const owner = db.prepare('SELECT u.* FROM users u JOIN projects p ON p.owner_id = u.id WHERE p.id = ?').get(projectId);
  assertStorageQuota(owner, growth);
}

export function resolveReviewHunk(projectId, filePath, request) {
  const snapshot = getReviewSnapshot(projectId, filePath);
  const edited = request.editedText !== undefined;
  const observed = !edited && !matchesReviewSnapshot(snapshot, request.revision, request.current, request.reviewProof)
    ? verifyReviewSnapshot(projectId, filePath, request, snapshot) : null;
  const next = planReviewHunk(snapshot, request, observed);
  if (!next) return { ...snapshot, resolved: false, changesets: listChangesets(projectId, 'pending') };
  const db = getDb();
  const writes = next.current === snapshot.current ? [] : [{
    row: { file_path: filePath, content_encoding: 'utf8' }, content: next.current,
    expectedCurrent: edited ? snapshot.current : undefined,
  }];
  if (edited) checkReviewGrowth(db, projectId, writes);
  let result;
  commitFileBatch(db, { project_id: projectId }, writes, () => {
    writeReviewState(projectId, filePath, next.base, next.current);
    result = synchronizeReviewState(projectId, filePath, next.current);
  });
  // Return the authoritative pending list from this same synchronous decision.
  // A successful hunk review must not require a second request to clear its UI.
  return { ...withReviewProof(projectId, filePath, result), resolved: true, changesets: listChangesets(projectId, 'pending') };
}

/** Resolve the current, provenance-aware text delta once per file. Every
 * snapshot is checked before any file or review decision is committed. */
export function resolveReviewFiles(projectId, request = {}) {
  const { action, files, reconcile } = request;
  if (!['accept', 'revert'].includes(action)) throw new HttpError(400, '不支持的审阅操作');
  if (!Array.isArray(files) || files.length > 500) throw new HttpError(400, '非法审阅文件列表');
  if (request.edits !== undefined || request.editedText !== undefined) throw new HttpError(400, '请按文件提交修改块');
  const db = getDb();
  const dir = projectDir(projectId);
  const seen = new Set();
  const inputs = files.map((file) => {
    if (typeof file?.filePath !== 'string' || !file.filePath) throw new HttpError(400, '缺少 filePath 参数');
    if (file.editedText !== undefined || (file.edits !== undefined && (action !== 'accept' || !Array.isArray(file.edits)))) {
      throw new HttpError(400, '只能在保留文件时提交修改块列表');
    }
    const filePath = path.relative(dir, safeJoin(dir, file.filePath)).split(path.sep).join('/');
    if (seen.has(filePath)) throw new HttpError(400, '审阅文件列表包含重复路径');
    seen.add(filePath);
    return { ...file, filePath };
  });
  const hasEdits = inputs.some((input) => input.edits?.length);
  flushProjectRooms(projectId, { strict: true });
  const plans = inputs.map((input) => {
    const filePath = input.filePath;
    const binary = db.prepare(`SELECT 1 FROM changeset_files cf JOIN changesets c ON c.id = cf.changeset_id
      WHERE c.project_id = ? AND cf.file_path = ? AND cf.status = 'pending' AND cf.content_encoding != 'utf8' LIMIT 1`).get(projectId, filePath);
    if (binary || isReviewAssetPath(filePath)) throw new HttpError(400, '二进制文件需使用变更集审阅：' + filePath);
    const snapshot = synchronizeReviewState(projectId, filePath, currentContent(dir, filePath));
    // Already-settled requests are harmless only if the caller still has the
    // exact current bytes. A stale body must never be used to restore content.
    const stale = snapshot.pending ? !matchesReviewSnapshot(snapshot, input.revision, input.current) : input.current !== snapshot.current;
    if (stale && (reconcile !== true || hasEdits)) throw new HttpError(409, '审阅内容已变化，请刷新后重试');
    if (input.edits?.length) {
      const nextCurrent = applyReviewEdits(withReviewProof(projectId, filePath, snapshot), input);
      return { filePath, snapshot, stale, nextCurrent };
    }
    const rows = pendingTextReviews(projectId, filePath);
    const removeCreation = action === 'revert' && snapshot.pending && snapshot.base === '' && rows[0]?.before_content === null;
    return { filePath, snapshot, stale, nextCurrent: !snapshot.pending ? (snapshot.deleted ? null : snapshot.current)
      : action === 'revert' ? (removeCreation ? null : snapshot.base) : snapshot.current };
  });
  if (plans.some((plan) => plan.stale)) {
    const results = plans.map(({ filePath, snapshot, stale }) => ({
      filePath, ...withReviewProof(projectId, filePath, snapshot), stale, resolved: false,
    }));
    return { ok: true, synchronized: true, results, changesets: listChangesets(projectId, 'pending') };
  }
  const writes = plans.filter((plan) => plan.snapshot.pending && plan.nextCurrent !== plan.snapshot.current)
    .map((plan) => ({
      row: { file_path: plan.filePath, content_encoding: 'utf8' }, content: plan.nextCurrent,
      expectedCurrent: hasEdits ? plan.snapshot.current : undefined,
    }));
  if (hasEdits) checkReviewGrowth(db, projectId, writes);
  const results = [];
  commitFileBatch(db, { project_id: projectId }, writes, () => {
    for (const plan of plans) {
      if (plan.snapshot.pending) {
        writeReviewState(projectId, plan.filePath, action === 'accept' ? plan.nextCurrent : plan.snapshot.base, plan.nextCurrent ?? '');
        settleAppliedReviews(projectId, plan.filePath, action === 'accept' ? 'accepted' : 'reverted');
      }
      results.push({ filePath: plan.filePath,
        ...synchronizeReviewState(projectId, plan.filePath, plan.nextCurrent), resolved: plan.snapshot.pending });
    }
  });
  return { ok: true, results, changesets: listChangesets(projectId, 'pending') };
}

export function deleteReviewBase(projectId, filePath) {
  getDb().prepare('DELETE FROM review_bases WHERE project_id = ? AND file_path = ?').run(projectId, filePath);
}

/** 基线缺失时优先取最早的已应用待审变更的 before（滚动审阅基线），
 * 否则取磁盘当前内容。绝不能回落到空串——否则审阅会把整个文件标成新增。 */
export function reviewBaseFallback(projectId, filePath) {
  const db = getDb();
  const row = db
    .prepare(`SELECT cf.before_content FROM changeset_files cf
              JOIN changesets c ON c.id = cf.changeset_id
              WHERE c.project_id = ? AND cf.file_path = ? AND cf.status = 'pending' AND cf.applied = 1 AND cf.content_encoding = 'utf8'
              ORDER BY cf.changeset_id ASC LIMIT 1`)
    .get(projectId, filePath);
  if (row) return row.before_content ?? '';
  return readReviewCurrent(projectId, filePath) ?? '';
}

/** 启动只恢复审阅簿记，不重放历史 after，避免覆盖人工编辑或静默确认 AI 改动。 */
export function migratePendingReviews() {
  const db = getDb();
  const projects = db.prepare(`SELECT DISTINCT c.project_id FROM changesets c
    JOIN changeset_files cf ON cf.changeset_id = c.id
    WHERE cf.status = 'pending' AND cf.applied = 1`).all();
  for (const { project_id: projectId } of projects) {
    reconcileMissingOnDisk(projectId);
    const files = db.prepare(`SELECT DISTINCT cf.file_path FROM changeset_files cf
      JOIN changesets c ON c.id = cf.changeset_id
      WHERE c.project_id = ? AND cf.status = 'pending' AND cf.applied = 1`).all(projectId);
    for (const { file_path: filePath } of files) {
      const first = oldestAppliedPending(db, projectId, filePath);
      if (first) ensureReviewBase(projectId, filePath, first.before_content ?? '');
    }
  }
}

function assertProposalRevision(cs, expectedRevision) {
  const actual = cs.proposal_revision;
  // Existing never-revised proposals remain compatible with old clients. Once
  // their identity has been continued, only the version actually shown can be
  // accepted or discarded, including whole-proposal and binary decisions.
  if (expectedRevision === undefined && actual === 0) return;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision !== actual)
    throw new HttpError(409, '待审提案版本已变化，请重新打开当前差异后再应用或放弃。');
}

function deletionProject(db, projectId) {
  const project = db.prepare('SELECT id, main_file, owner_id FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  return project;
}

// The approval covers one exact, still-pending snapshot. Never merge changed
// content into a deletion, even if it would be mergeable as a text diff.
function checkedDeletion(db, cs, row) {
  if (row.status !== 'pending' || row.applied || row.before_content == null || cs.externalAgent)
    throw new HttpError(409, '删除提案已失效，请刷新审核列表');
  const file = row.file_path;
  const bytes = readDeletionTarget(deletionProject(db, cs.project_id), file, projectDir(cs.project_id));
  if (!bytes.equals(Buffer.from(row.before_content, row.content_encoding))) throw conflictError([file]);
  const other = db.prepare(`SELECT 1 FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
    WHERE c.project_id=? AND f.file_path=? AND f.status='pending' AND f.after_content IS NOT NULL LIMIT 1`)
    .get(cs.project_id, file);
  if (other) throw new HttpError(409, '此文件还有未决修改，请先完成修改审阅');
  return { bytes, hash: fileReviewHash(cs, row) };
}

function acceptDeletion(db, cs, row, expectedRevision, reviewedContentHash) {
  const { bytes, hash } = checkedDeletion(db, cs, row);
  if (expectedRevision !== cs.proposal_revision || reviewedContentHash !== hash)
    throw new HttpError(409, '删除审核已过期，请重新核对文件');
  commitFileBatch(db, cs, [{ row, content: null, expectedCurrent: bytes }], () => {
    assertProposalRevision(loadChangeset(db, cs.id), expectedRevision);
    const updated = db.prepare("UPDATE changeset_files SET status='accepted', applied=1 WHERE id=? AND status='pending' AND applied=0")
      .run(row.id);
    if (!updated.changes) throw conflictError([row.file_path]);
    // An independent proposal to delete this same path must never be able to
    // delete a subsequently restored or recreated file.
    // Exact equality matters on case-sensitive volumes: the directory-oriented
    // LIKE prefix used by manual removal would match "FIG/..." for "fig".
    const duplicates = db.prepare(`UPDATE changeset_files SET status='reverted'
      WHERE file_path=? AND status='pending' AND after_content IS NULL
      AND changeset_id IN (SELECT id FROM changesets WHERE project_id=?)
      RETURNING changeset_id`).all(row.file_path, cs.project_id);
    for (const other of duplicates) refreshStatus(db, other.changeset_id);
    deleteReviewBase(cs.project_id, row.file_path);
    refreshStatus(db, cs.id);
  });
  return getChangeset(cs.id);
}

export function restoreDeletedFile(changesetId, filePath, expectedRevision) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  if (!filePath || expectedRevision !== cs.proposal_revision)
    throw new HttpError(409, '请选择已审核删除的文件并核对提案版本');
  const row = db.prepare(`SELECT * FROM changeset_files WHERE changeset_id=? AND file_path=?
    AND status='accepted' AND applied=1 AND after_content IS NULL AND before_content IS NOT NULL`)
    .get(changesetId, filePath);
  if (!row || cs.externalAgent) throw new HttpError(409, '该文件已恢复或没有可撤销的删除记录');
  flushProjectRooms(cs.project_id, { strict: true });
  const project = deletionProject(db, cs.project_id);
  checkDeletionTarget(project, filePath, projectDir(cs.project_id), { restore: true });
  // A reverted edit retains applied=1 as a historical fact. It no longer
  // owns this path and must not block restoring the subsequently deleted file.
  const newer = db.prepare(`SELECT 1 FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
    WHERE c.project_id=? AND f.file_path=? AND f.id>? AND f.status IN ('pending','accepted') LIMIT 1`)
    .get(cs.project_id, filePath, row.id);
  if (newer) throw new HttpError(409, '该路径有后续变更，无法直接恢复');
  const owner = db.prepare('SELECT * FROM users WHERE id=?').get(project.owner_id);
  assertStorageQuota(owner, fileReviewFields(row).beforeBytes);
  commitFileBatch(db, cs, [{ row, content: row.before_content, exclusive: true }], () => {
    const result = db.prepare("UPDATE changeset_files SET status='reverted' WHERE id=? AND status='accepted'").run(row.id);
    if (!result.changes) throw conflictError([filePath]);
    refreshStatus(db, cs.id);
  });
  return getChangeset(cs.id);
}

function checkedAsset(db, cs, row) {
  if (row.status !== 'pending' || !rowReviewKind(row) || isDeletion(row) || cs.externalAgent)
    throw new HttpError(409, '文件提案已失效，请刷新审核列表');
  const project = deletionProject(db, cs.project_id);
  const { abs, stat } = projectAssetTarget(project, row.file_path, projectDir(cs.project_id));
  // Older clients applied assets before review. Such proposals must still
  // match their *after* snapshot, and keeping one must not write it twice.
  const current = row.applied ? row.after_content : row.before_content;
  const bytes = current === null ? null : Buffer.from(current, row.content_encoding);
  if (bytes === null ? !!stat : stat?.size !== bytes.length || !fs.readFileSync(abs).equals(bytes))
    throw new HttpError(409, '文件已变化或同名文件已存在，请保留当前文件并重新提交提案');
  if (!row.applied && db.prepare(`SELECT 1 FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
    WHERE c.project_id=? AND f.file_path=? AND f.applied=1 AND f.status='pending' LIMIT 1`)
    .get(cs.project_id, row.file_path)) throw new HttpError(409, '当前文件还有已应用的修改，请先处理原审阅');
  return { project, bytes, hash: fileReviewHash(cs, row) };
}

function acceptAsset(db, cs, row, expectedRevision, reviewedContentHash) {
  const { project, bytes, hash } = checkedAsset(db, cs, row);
  if (expectedRevision !== cs.proposal_revision || reviewedContentHash !== hash)
    throw new HttpError(409, '文件审核已过期，请重新核对预览');
  if (!row.applied) {
    const growth = fileReviewFields(row).afterBytes - (bytes?.length ?? 0);
    if (growth > 0) assertStorageQuota(db.prepare('SELECT * FROM users WHERE id=?').get(project.owner_id), growth);
  }
  const writes = row.applied ? [] : [{ row, content: row.after_content,
    ...(bytes === null ? { exclusive: true } : { expectedCurrent: bytes }) }];
  commitFileBatch(db, cs, writes, () => {
    assertProposalRevision(loadChangeset(db, cs.id), expectedRevision);
    const result = db.prepare("UPDATE changeset_files SET status='accepted',applied=1 WHERE id=? AND status='pending' AND applied=?")
      .run(row.id, row.applied);
    if (!result.changes) throw conflictError([row.file_path]);
    if (row.applied) {
      // Older versions could install A → B → C before either review. Keeping
      // C supersedes the earlier installed snapshots, which no longer match
      // disk. Undoing C instead must leave B available for separate review.
      const superseded = db.prepare(`UPDATE changeset_files SET status='reverted'
        WHERE file_path=? AND id<? AND status='pending' AND applied=1 AND after_content IS NOT NULL
          AND (content_encoding='base64' OR ?=1)
          AND changeset_id IN (SELECT id FROM changesets WHERE project_id=?)
        RETURNING changeset_id`).all(row.file_path, row.id, Number(isReviewAssetPath(row.file_path)), cs.project_id);
      for (const older of superseded) refreshStatus(db, older.changeset_id);
    }
    refreshStatus(db, cs.id);
  });
  return getChangeset(cs.id);
}

/** 已应用文件只确认当前内容；重叠的文本修改须核对最新差异再应用。 */
export function acceptChangeset(changesetId, filePath, expectedRevision, reviewedContentHash, confirmDeletion = false, confirmFile = false) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  assertProposalRevision(cs, expectedRevision);
  flushProjectRooms(cs.project_id, { strict: true });
  const rows = pendingRows(db, changesetId, filePath);
  if (confirmDeletion || confirmFile || rows.some(rowReviewKind)) {
    const kind = rows.length === 1 && rowReviewKind(rows[0]);
    if (!filePath || !kind || confirmDeletion !== (kind === 'delete') || confirmFile !== (kind !== 'delete'))
      throw new HttpError(409, '请在文件审核中单独确认当前文件');
    return kind === 'delete' ? acceptDeletion(db, cs, rows[0], expectedRevision, reviewedContentHash)
      : acceptAsset(db, cs, rows[0], expectedRevision, reviewedContentHash);
  }
  const dir = projectDir(cs.project_id);
  const plans = rows.filter(row => !row.applied).map(row => planProposal(dir, row));
  const conflicts = plans.filter(plan => {
    if (!plan.overlap && reviewedContentHash === undefined) return false;
    return !filePath || isBinary(plan.row) || reviewedContentHash !== proposalContentHash(plan);
  });
  // 先检查全部选中文件，冲突不能导致同批其他文件被部分应用或确认。
  if (conflicts.length) throw conflictError(conflicts.map(plan => plan.row.file_path));
  for (const file of new Set(rows.filter((r) => !isBinary(r)).map((r) => r.file_path))) synchronizeReviewState(cs.project_id, file);
  const previous = new Map(rows.map((r) => [r.file_path, oldestAppliedPending(db, cs.project_id, r.file_path)]));
  commitFileBatch(db, cs, plans.filter(plan => plan.current !== plan.content), () => {
    assertProposalRevision(loadChangeset(db, changesetId), expectedRevision);
    for (const plan of plans) markProposalApplied(db, plan);
    for (const row of rows) db.prepare("UPDATE changeset_files SET status = 'accepted' WHERE id = ?").run(row.id);
    for (const [file, first] of previous) refreshReviewBase(db, cs.project_id, file, first);
    refreshStatus(db, changesetId);
  });
  return getChangeset(changesetId);
}

/** 撤销只恢复仍匹配 after 的已应用文件；有后续编辑则拒绝，未应用提案仅放弃。 */
export function revertChangeset(changesetId, filePath, expectedRevision) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  assertProposalRevision(cs, expectedRevision);
  flushProjectRooms(cs.project_id, { strict: true });
  const dir = projectDir(cs.project_id);
  const rows = pendingRows(db, changesetId, filePath);
  // Rejecting an unapplied proposal never reads, removes or restores a file.
  // A legacy already-applied asset can be undone only against its exact bytes.
  if (rows.some(rowReviewKind) && (!filePath || rows.length !== 1))
    throw new HttpError(409, '请在文件审核中逐个处理提案');
  const legacy = rows.find(row => rowReviewKind(row) && row.applied);
  const undo = [];
  if (legacy) {
    const { bytes } = checkedAsset(db, cs, legacy);
    undo.push({ row: legacy, content: legacy.before_content, expectedCurrent: bytes });
  }
  const ordinary = rows.filter(r => !rowReviewKind(r));
  const applied = ordinary.filter((r) => r.applied);
  const conflicts = applied.filter((r) => {
    const current = diskContent(dir, r);
    return current !== (r.after_content ?? '') && current !== (r.before_content ?? null);
  });
  if (conflicts.length) throw conflictError(conflicts.map((r) => r.file_path));
  for (const file of new Set(ordinary.filter((r) => !isBinary(r)).map((r) => r.file_path))) {
    const snapshot = synchronizeReviewState(cs.project_id, file);
    const earliest = pendingTextReviews(cs.project_id, file)[0];
    if (applied.some((row) => row.file_path === file) && snapshot.pending && earliest && snapshot.base !== (earliest.before_content ?? '')) {
      throw new HttpError(409, '审阅基线已推进，请刷新并按当前文件审阅：' + file);
    }
  }
  const previous = new Map(ordinary.map((r) => [r.file_path, oldestAppliedPending(db, cs.project_id, r.file_path)]));
  commitFileBatch(db, cs, undo.concat(applied.map((row) => ({ row, content: row.before_content ?? null }))), () => {
    assertProposalRevision(loadChangeset(db, changesetId), expectedRevision);
    for (const row of rows) db.prepare("UPDATE changeset_files SET status = 'reverted' WHERE id = ?").run(row.id);
    for (const [file, first] of previous) refreshReviewBase(db, cs.project_id, file, first);
    refreshStatus(db, changesetId);
  });
  return getChangeset(changesetId);
}

export function getChangeset(changesetId) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  const files = db
    .prepare('SELECT file_path, adds, dels, status, applied, content_encoding, before_content, after_content FROM changeset_files WHERE changeset_id = ? ORDER BY id')
    .iterate(changesetId);
  return {
    id: cs.id,
    proposalRevision: cs.proposal_revision,
    status: cs.status,
    applied: !!cs.applied,
    createdAt: cs.created_at,
    files: Array.from(files, (f) => ({ filePath: f.file_path, adds: f.adds, dels: f.dels, status: f.status,
      applied: !!f.applied, binary: false, ...fileReviewFields(f) })),
  };
}

export function listChangesets(projectId, status = 'pending') {
  const db = getDb();
  // 懒对账:pending 列表返回前先与磁盘核对,人工删过的文件就地作废残留条目(自愈历史脏数据)
  if (status === 'pending') reconcileMissingOnDisk(projectId);
  const rows = db
    .prepare('SELECT id FROM changesets WHERE project_id = ? AND status = ? ORDER BY id DESC')
    .all(projectId, status);
  return rows.map((r) => getChangeset(r.id));
}

// ---------- 人工操作对账 ----------
// 项目文件有两个写入口:AI 走变更集管线(维护审查簿记),人工走文件路由(直接改磁盘)。
// 人工删除/重命名/覆盖后必须对账,否则残留的 pending 条目与审查基线会把已消失的文件
// 当成待审变更，或把人工内容误标成 AI 修改。

/** 把某路径(或其目录前缀下所有路径)的 pending 条目标 reverted 并清理审查基线 */
function invalidatePendingForPaths(db, projectId, pathPrefixes) {
  const affected = [];
  for (const prefix of pathPrefixes) {
    const rows = db
      .prepare(`SELECT cf.id, cf.changeset_id, cf.file_path FROM changeset_files cf
                JOIN changesets c ON c.id = cf.changeset_id
                WHERE c.project_id = ? AND cf.status = 'pending' AND c.status = 'pending'
                  AND (cf.file_path = ? OR cf.file_path LIKE ? ESCAPE '\\')`)
      .all(projectId, prefix, prefix.replace(/[%_\\]/g, '\\$&') + '/%');
    for (const r of rows) {
      db.prepare("UPDATE changeset_files SET status = 'reverted' WHERE id = ?").run(r.id);
      deleteReviewBase(projectId, r.file_path);
      affected.push(r.file_path);
    }
    // 条目全部了结的变更集刷新整体状态
    const csIds = [...new Set(rows.map((r) => r.changeset_id))];
    for (const cid of csIds) refreshStatus(db, cid);
  }
  return affected;
}

/** 人工删除文件/目录后调用:作废相关 pending 条目、删基线、销毁协同房间防旧内容反写复活 */
export function reconcilePathRemoved(projectId, path) {
  const db = getDb();
  const affected = invalidatePendingForPaths(db, projectId, [path]);
  if (affected.length) {
    touchProject(projectId);
    reloadProjectRooms(projectId, affected);
  }
  return affected;
}

/** 人工重命名后调用:旧路径上的待审条目作废(不迁移到新路径) */
export function reconcilePathRenamed(projectId, oldPath) {
  return reconcilePathRemoved(projectId, oldPath);
}

/** Manual replacement takes ownership of its text delta. Independent applied
 * AI regions remain reviewable; stale unapplied proposals and binary entries
 * are invalidated because they cannot safely be merged into replacement bytes. */
export function reconcileContentReplaced(projectId, paths) {
  const db = getDb();
  const affected = [];
  db.transaction(() => {
    for (const p of paths) {
      const rows = db.prepare(`SELECT cf.id,cf.changeset_id,cf.applied,cf.content_encoding FROM changeset_files cf
        JOIN changesets c ON c.id = cf.changeset_id
        WHERE c.project_id = ? AND cf.status = 'pending' AND cf.file_path = ?`).all(projectId, p);
      if (!rows.length) continue;
      // The upload already replaced these bytes. Only a text replacement can
      // carry independent text hunks forward into the review.
      let text;
      try { text = readReviewCurrent(projectId, p); }
      catch (error) { if (error.status !== 422) throw error; }
      if (text === undefined) settleAppliedReviews(projectId, p, 'reverted');
      else synchronizeReviewState(projectId, p, text);
      for (const row of rows) {
        if (!row.applied || row.content_encoding !== 'utf8') {
          db.prepare("UPDATE changeset_files SET status = 'reverted' WHERE id = ?").run(row.id);
        }
      }
      for (const id of new Set(rows.map((row) => row.changeset_id))) refreshStatus(db, id);
      affected.push(p);
    }
    if (affected.length) touchProject(projectId);
  })();
  // Explicit file replacement supersedes any older debounced room text.
  reloadProjectRooms(projectId, paths);
  return affected;
}

/** 懒对账:列出 pending 变更集时与磁盘核对,已消失的文件就地作废(自愈历史脏数据)。
 * @returns {{invalidated: string[]}} 本次被作废的路径 */
export function reconcileMissingOnDisk(projectId) {
  const db = getDb();
  const rows = db
    .prepare(`SELECT DISTINCT cf.file_path FROM changeset_files cf
              JOIN changesets c ON c.id = cf.changeset_id
              WHERE c.project_id = ? AND cf.status = 'pending' AND cf.applied = 1 AND c.status = 'pending'`)
    .all(projectId);
  if (!rows.length) return { invalidated: [] };
  const dir = projectDir(projectId);
  const missing = [];
  for (const r of rows) {
    try {
      if (!fs.existsSync(safeJoin(dir, r.file_path))) missing.push(r.file_path);
    } catch { /* 无法判定时保守不动 */ }
  }
  if (!missing.length) return { invalidated: [] };
  const affected = invalidatePendingForPaths(db, projectId, missing);
  if (affected.length) {
    touchProject(projectId);
    reloadProjectRooms(projectId, affected);
  }
  return { invalidated: affected };
}

export function getFilePreview(changesetId, filePath, side, revision, hash) {
  if (!['before', 'after'].includes(side)) throw new HttpError(400, '请指定预览的文件版本');
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  const [row] = pendingRows(db, cs.id, filePath);
  if (!row || !fileReviewFields(row).binary || String(cs.proposal_revision) !== revision || fileReviewHash(cs, row) !== hash)
    throw new HttpError(409, '文件审核已变化，请重新打开预览');
  const content = side === 'before' ? row.before_content : row.after_content;
  if (content === null) throw new HttpError(404, '此侧没有可预览的文件');
  return { bytes: Buffer.from(content, row.content_encoding), type: previewMimeType(filePath) };
}

export function getFileDiff(changesetId, filePath) {
  const db = getDb();
  const cs = loadChangeset(db, changesetId);
  const r = db
    .prepare('SELECT f.*,c.proposal_revision FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id WHERE f.changeset_id = ? AND f.file_path = ?')
    .get(changesetId, filePath);
  if (!r) throw new HttpError(404, '文件不在该变更集中');
  if (rowReviewKind(r)) {
    const fields = fileReviewFields(r);
    const diff = {
      ...fields, applied: !!r.applied, proposalRevision: r.proposal_revision,
      before: fields.binary ? null : r.before_content, after: fields.binary ? null : '', patch: '',
    };
    if (r.status === 'pending') {
      flushProjectRooms(cs.project_id, { strict: true });
      try { diff.reviewedContentHash = (isDeletion(r) ? checkedDeletion : checkedAsset)(db, cs, r).hash; }
      catch (error) {
        if (!(error instanceof HttpError) && !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
        diff.conflict = true;
        diff.conflictReason = error instanceof HttpError ? error.message : '文件已变化，请重新核对';
      }
    }
    return diff;
  }
  let before = r.before_content ?? '', after = r.after_content ?? '';
  let reviewedContentHash;
  if (!r.applied && r.status === 'pending') {
    flushProjectRooms(cs.project_id, { strict: true });
    const plan = planProposal(projectDir(cs.project_id), r);
    before = plan.current ?? '';
    after = plan.content;
    if (plan.overlap) reviewedContentHash = proposalContentHash(plan);
  }
  return {
    proposalRevision: r.proposal_revision,
    ...(reviewedContentHash && { reviewedContentHash }),
    before,
    after,
    patch: createTwoFilesPatch(`a/${filePath}`, `b/${filePath}`, before, after),
  };
}
