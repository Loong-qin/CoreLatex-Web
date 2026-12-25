import fs from 'node:fs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { diffLines } from 'diff';
import { getDb } from '../../db.js';
import { getJwtSecret, projectDir } from '../../config.js';
import { safeJoin, HttpError, isUtf8Text } from '../../util.js';
import { transportManualChanges, reconstructLegacyReviewBase } from './reviewProvenance.js';
import { isReviewAssetPath } from './fileReview.js';

export function pendingTextReviews(projectId, filePath) {
  if (isReviewAssetPath(filePath)) return [];
  return getDb().prepare(`SELECT cf.id,cf.changeset_id,cf.before_content,cf.after_content FROM changeset_files cf
    JOIN changesets c ON c.id = cf.changeset_id
    WHERE c.project_id = ? AND cf.file_path = ? AND cf.status = 'pending' AND cf.applied = 1 AND cf.content_encoding = 'utf8'
    ORDER BY c.id, cf.id`).all(projectId, filePath);
}
export function reviewRow(projectId, filePath) {
  return getDb().prepare('SELECT * FROM review_bases WHERE project_id = ? AND file_path = ?').get(projectId, filePath);
}
export function readReviewCurrent(projectId, filePath) {
  try {
    const bytes = fs.readFileSync(safeJoin(projectDir(projectId), filePath));
    if (!isUtf8Text(bytes)) throw new HttpError(422, '无法按 UTF-8 文本审阅当前文件：' + filePath);
    return bytes.toString('utf8');
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export function writeReviewState(projectId, filePath, base, head) {
  const db = getDb();
  return db.transaction(() => {
    const old = reviewRow(projectId, filePath);
    if (old && old.base_content === base && old.head_content === head) return old;
    const { value: revision } = db.prepare(`UPDATE review_revision_clock
      SET value = value + 1 WHERE singleton = 1 RETURNING value`).get();
    if (!Number.isSafeInteger(revision)) throw new Error('Review revision clock exhausted');
    db.prepare(`INSERT INTO review_bases(project_id,file_path,base_content,head_content,revision)
      VALUES(?,?,?,?,?) ON CONFLICT(project_id,file_path) DO UPDATE SET
      base_content = excluded.base_content, head_content = excluded.head_content,
      revision = excluded.revision, updated_at = datetime('now')`).run(projectId, filePath, base, head, revision);
    return reviewRow(projectId, filePath);
  }).immediate();
}
function removeReviewState(projectId, filePath) {
  getDb().prepare('DELETE FROM review_bases WHERE project_id = ? AND file_path = ?').run(projectId, filePath);
}
function refreshParent(changesetId) {
  const rows = getDb().prepare('SELECT status,applied FROM changeset_files WHERE changeset_id = ?').all(changesetId);
  const pending = rows.filter((r) => r.status === 'pending');
  const status = rows.length && !pending.length ? (rows.some((r) => r.status === 'accepted') ? 'accepted' : 'reverted') : 'pending';
  getDb().prepare('UPDATE changesets SET status = ?, applied = ? WHERE id = ?').run(status, pending.every((r) => r.applied) ? 1 : 0, changesetId);
}
export function settleAppliedReviews(projectId, filePath, status = 'accepted') {
  const rows = pendingTextReviews(projectId, filePath);
  getDb().transaction(() => {
    for (const row of rows) getDb().prepare('UPDATE changeset_files SET status = ? WHERE id = ?').run(status, row.id);
    for (const id of new Set(rows.map((r) => r.changeset_id))) refreshParent(id);
    removeReviewState(projectId, filePath);
  })();
}
function sequence(rows) { return rows.map((r) => ({ before: r.before_content ?? '', after: r.after_content ?? '' })); }

// The shadow contains all human text and accepted AI text. Only the remaining
// AI-owned delta between shadow and head belongs in the review interface.
export function synchronizeReviewState(projectId, filePath, current = readReviewCurrent(projectId, filePath)) {
  const rows = pendingTextReviews(projectId, filePath);
  let state = reviewRow(projectId, filePath);
  if (current === null) {
    if (rows.length) settleAppliedReviews(projectId, filePath, 'reverted');
    else if (state) removeReviewState(projectId, filePath);
    return { base: '', current: '', revision: Number(state?.revision || 0), pending: false, deleted: true };
  }
  if (!rows.length) {
    if (state) removeReviewState(projectId, filePath);
    return { base: current, current, revision: Number(state?.revision || 0), pending: false };
  }
  let base;
  if (!state || state.head_content === null) {
    // Legacy rows never recorded provenance. Rebuild only provable, still
    // unreviewed AI regions; never mutate document bytes during this repair.
    base = reconstructLegacyReviewBase(state?.base_content ?? rows[0].before_content ?? '', current, sequence(rows));
  } else {
    base = transportManualChanges(state.base_content ?? '', state.head_content, current);
  }
  state = writeReviewState(projectId, filePath, base, current);
  const snapshot = { base, current, revision: state.revision, pending: base !== current };
  if (!snapshot.pending) settleAppliedReviews(projectId, filePath);
  return snapshot;
}

export function recordManualReviewChange(projectId, filePath, previous, current) {
  if (previous === current || !pendingTextReviews(projectId, filePath).length) return;
  const snapshot = synchronizeReviewState(projectId, filePath, previous);
  if (!snapshot.pending) return;
  const base = transportManualChanges(snapshot.base, previous, current);
  writeReviewState(projectId, filePath, base, current);
  if (base === current) settleAppliedReviews(projectId, filePath);
}

// Call before an AI disk transaction to absorb any intervening manual edits,
// then after marking the new change applied to advance head without accepting AI.
export function prepareReviewForAi(projectId, filePath, before) {
  synchronizeReviewState(projectId, filePath, before);
}
export function recordAiReviewChange(projectId, filePath, before, after) {
  const state = reviewRow(projectId, filePath);
  writeReviewState(projectId, filePath, state?.base_content ?? before ?? '', after ?? '');
}
export function rebuildRemainingReview(projectId, filePath) {
  const rows = pendingTextReviews(projectId, filePath);
  if (!rows.length) { removeReviewState(projectId, filePath); return; }
  const current = readReviewCurrent(projectId, filePath);
  if (current === null) { settleAppliedReviews(projectId, filePath, 'reverted'); return; }
  const state = reviewRow(projectId, filePath);
  const base = reconstructLegacyReviewBase(state?.base_content ?? rows[0].before_content ?? '', current, sequence(rows));
  writeReviewState(projectId, filePath, base, current);
  if (base === current) settleAppliedReviews(projectId, filePath);
}

export function matchesReviewSnapshot(snapshot, revision, current, proof) {
  return Number.isSafeInteger(revision) && typeof current === 'string' && revision === snapshot.revision
    && current === snapshot.current && (proof === undefined || proof === snapshot.reviewProof);
}
export function assertReviewSnapshot(snapshot, revision, current, proof) {
  if (!matchesReviewSnapshot(snapshot, revision, current, proof)) {
    throw new HttpError(409, '审阅内容已变化，请刷新后重试');
  }
}

function baseDigest(base) {
  return createHash('sha256').update(base, 'utf16le').digest('hex');
}
function reviewDigest(projectId, filePath, generation, baseHash, { revision, current }) {
  const identity = JSON.stringify(['review-snapshot-v2', projectId, filePath, generation, revision, baseHash, current.length]);
  return createHmac('sha256', getJwtSecret()).update(identity).update(current, 'utf16le').digest();
}
export function signReviewSnapshot(projectId, filePath, generation, snapshot) {
  const baseHash = baseDigest(snapshot.base);
  return `${generation}.${baseHash}.${reviewDigest(projectId, filePath, generation, baseHash, snapshot).toString('hex')}`;
}

export function verifyReviewSnapshot(projectId, filePath, request, snapshot) {
  const proof = typeof request.reviewProof === 'string'
    && /^([1-9]\d{0,15}:[1-9]\d{0,15}:[1-9]\d{0,15})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(request.reviewProof);
  if (!proof || !Number.isSafeInteger(request.revision) || typeof request.current !== 'string') return null;
  const [, generation, baseHash, signature] = proof;
  if (!timingSafeEqual(reviewDigest(projectId, filePath, generation, baseHash, request), Buffer.from(signature, 'hex'))) return null;
  if (request.base !== undefined && (typeof request.base !== 'string' || baseDigest(request.base) !== baseHash)) return null;
  // The proof still authenticates a large snapshot when the client omits its
  // old baseline. Returning the latest state is safe, but remapping needs both sides.
  const canRemap = typeof request.base === 'string' && snapshot.reviewProof?.startsWith(`${generation}.`) === true;
  return { base: request.base, current: request.current, canRemap };
}

export function reviewHunks(base, current, options) {
  const parts = diffLines(base, current, options);
  if (!parts) return null;
  const hunks = [];
  let oldOffset = 0, newOffset = 0, oldLine = 1, newLine = 1, hunk = null;
  const close = () => {
    if (!hunk) return;
    hunks.push({ ...hunk, baseTo: oldLine - 1, docTo: newLine - 1, baseEnd: oldOffset, docEnd: newOffset });
    hunk = null;
  };
  for (const part of parts) {
    if (!part.added && !part.removed) {
      close(); oldOffset += part.value.length; newOffset += part.value.length;
      oldLine += part.count; newLine += part.count;
      continue;
    }
    if (!hunk) hunk = { baseFrom: oldLine, docFrom: newLine, baseStart: oldOffset, docStart: newOffset };
    if (part.removed) { oldOffset += part.value.length; oldLine += part.count; }
    if (part.added) { newOffset += part.value.length; newLine += part.count; }
  }
  close(); return hunks;
}

// A zero-length span sits between lines. Map the gap only when the context
// on both sides is unchanged, including the start and end of a file.
function unchangedStart(before, after, start, end, options) {
  if (before === after) return start;
  let oldOffset = 0, newOffset = 0;
  for (const part of diffLines(before, after, options) ?? []) {
    const length = part.value.length;
    if (!part.added && !part.removed) {
      const oldEnd = oldOffset + length;
      const anchored = oldOffset < start && start < oldEnd
        || start === 0 && oldOffset === 0 && newOffset === 0
        || start === before.length && oldEnd === before.length && newOffset + length === after.length;
      if (oldOffset <= start && end <= oldEnd && (start !== end || anchored)) return newOffset + start - oldOffset;
    }
    if (!part.added) oldOffset += length;
    if (!part.removed) newOffset += length;
  }
  return null;
}

function remapReviewHunk(snapshot, observed, matchesCoordinates) {
  if (snapshot.base.length + snapshot.current.length + observed.base.length + observed.current.length > 2 * 1024 * 1024) return null;
  const options = { timeout: 25, maxEditLength: 2048 };
  const observedHunks = reviewHunks(observed.base, observed.current, options);
  const selected = observedHunks?.find(matchesCoordinates);
  if (!selected) return null;
  const baseStart = unchangedStart(observed.base, snapshot.base, selected.baseStart, selected.baseEnd, options);
  const docStart = unchangedStart(observed.current, snapshot.current, selected.docStart, selected.docEnd, options);
  if (baseStart === null || docStart === null) return null;
  const before = observed.base.slice(selected.baseStart, selected.baseEnd);
  const after = observed.current.slice(selected.docStart, selected.docEnd);
  const sameText = (state, hunk) => state.base.slice(hunk.baseStart, hunk.baseEnd) === before
    && state.current.slice(hunk.docStart, hunk.docEnd) === after;
  // Repeated identical hunks admit multiple alignments. Let the user select
  // again from the current snapshot instead of choosing one by proximity.
  if (observedHunks.some((hunk) => hunk !== selected && sameText(observed, hunk))) return null;
  const candidates = reviewHunks(snapshot.base, snapshot.current, options)?.filter((hunk) => sameText(snapshot, hunk));
  if (candidates?.length !== 1) return null;
  const [hunk] = candidates;
  return hunk.baseStart === baseStart && hunk.docStart === docStart ? hunk : null;
}

const hunkCoordinates = ['baseFrom', 'baseTo', 'docFrom', 'docTo'];

function checkCoordinates(input) {
  if (hunkCoordinates.some((key) => !Number.isSafeInteger(input?.[key]))) throw new HttpError(400, '非法修改块坐标');
}

function sameCoordinates(hunk, input) {
  return hunkCoordinates.every((key) => hunk[key] === input[key]);
}

// A local draft belongs to one signed diff. Never remap it, even when an
// unedited decision could safely follow the same lines to a newer snapshot.
function assertEditableSnapshot(snapshot, input) {
  if (!snapshot.pending || typeof input.reviewProof !== 'string' || (input.base !== undefined && input.base !== snapshot.base)) {
    throw new HttpError(409, '审阅内容已变化，请刷新后重试');
  }
  assertReviewSnapshot(snapshot, input.revision, input.current, input.reviewProof);
}

function checkedEdit(snapshot, hunk, text) {
  if (hunk.docStart === hunk.docEnd) throw new HttpError(400, '无法编辑纯删除的修改块');
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) throw new HttpError(400, '请输入有效的 UTF-8 文本');
  // Empty text removes the block. Otherwise preserve the separator before
  // the next unchanged line, including its original line-ending convention.
  if (text && hunk.docEnd < snapshot.current.length) {
    const separator = snapshot.current.endsWith('\r\n', hunk.docEnd) ? '\r\n' : '\n';
    if (!text.endsWith(separator) || (separator === '\n' && text.endsWith('\r\n'))) {
      throw new HttpError(400, '请保留修改块末尾的换行符');
    }
  }
  return text;
}

export function applyReviewEdits(snapshot, input) {
  assertEditableSnapshot(snapshot, input);
  const edits = new Map();
  for (const edit of input.edits) {
    checkCoordinates(edit);
    if (edits.has(edit.docFrom)) throw new HttpError(400, '修改块重复');
    edits.set(edit.docFrom, edit);
  }
  // All offsets refer to the original diff. Walk that diff once in document
  // order so earlier replacements can change length without shifting others.
  const parts = [];
  let start = 0;
  for (const hunk of reviewHunks(snapshot.base, snapshot.current)) {
    const edit = edits.get(hunk.docFrom);
    if (!edit || !sameCoordinates(hunk, edit)) continue;
    parts.push(snapshot.current.slice(start, hunk.docStart), checkedEdit(snapshot, hunk, edit.editedText));
    start = hunk.docEnd;
    edits.delete(hunk.docFrom);
  }
  if (edits.size) throw new HttpError(409, '修改块已变化，请刷新后重试');
  return parts.join('') + snapshot.current.slice(start);
}

export function planReviewHunk(snapshot, request, observed = null) {
  const edited = request.editedText !== undefined;
  if (request.edits !== undefined || (edited && request.action !== 'accept')) throw new HttpError(400, '只能在保留修改块时提交编辑');
  if (edited) assertEditableSnapshot(snapshot, request);
  const matchesSnapshot = matchesReviewSnapshot(snapshot, request.revision, request.current, request.reviewProof);
  if (!matchesSnapshot && !observed) assertReviewSnapshot(snapshot, request.revision, request.current, request.reviewProof);
  if (!['accept', 'revert'].includes(request.action)) throw new HttpError(400, '不支持的审阅操作');
  checkCoordinates(request);
  if (!snapshot.pending || (!matchesSnapshot && !observed.canRemap)) {
    if (observed) return null;
    throw new HttpError(409, '该文件已无待审AI修改');
  }
  const matchesCoordinates = (hunk) => sameCoordinates(hunk, request);
  const hunk = matchesSnapshot ? reviewHunks(snapshot.base, snapshot.current).find(matchesCoordinates)
    : remapReviewHunk(snapshot, observed, matchesCoordinates);
  if (!hunk && observed) return null;
  if (!hunk) throw new HttpError(409, '修改块已变化，请刷新后重试');
  if (request.action === 'revert') {
    return { base: snapshot.base, current: snapshot.current.slice(0, hunk.docStart) + snapshot.base.slice(hunk.baseStart, hunk.baseEnd) + snapshot.current.slice(hunk.docEnd) };
  }
  const text = edited ? checkedEdit(snapshot, hunk, request.editedText) : snapshot.current.slice(hunk.docStart, hunk.docEnd);
  return {
    base: snapshot.base.slice(0, hunk.baseStart) + text + snapshot.base.slice(hunk.baseEnd),
    current: edited ? snapshot.current.slice(0, hunk.docStart) + text + snapshot.current.slice(hunk.docEnd) : snapshot.current,
  };
}
