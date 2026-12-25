import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError, isTextFile, isUtf8Text, safeJoin, toPosix } from '../../util.js';
import { projectDir as configuredProjectDir } from '../../config.js';
import { requireProjectAccess } from '../../access.js';
import { getDb } from '../../db.js';
import { flushProjectRooms } from '../../collab.js';
import { readDeletionTarget, isWorkspaceDeletionPath, workspaceFileTarget } from './deletePolicy.js';

export const fileHash = value => value == null ? null : createHash('sha256').update(String(value)).digest('hex');

export function stagedEntry(ctx, rel) {
  return ctx.changesetBuffer?.find(file => file.path === rel ||
    (process.platform === 'win32' && file.path.toLowerCase() === rel.toLowerCase()));
}

// A direct workspace operation has no later draft checkpoint to reauthorize
// it. Recheck the live user, project and main file in a connected session.
function workspaceProject(ctx) {
  let project = ctx.project || {};
  if (ctx.db || project.public_id) {
    const user = (ctx.db || getDb()).prepare('SELECT id,status FROM users WHERE id=?').get(ctx.user?.id);
    if (user?.status !== 'active') throw new HttpError(403, '账号已被禁用或删除');
    const live = requireProjectAccess(user, project.public_id, { write: true }).project;
    if (live.id !== project.id || path.resolve(ctx.projectDir) !== path.resolve(configuredProjectDir(live.id))) {
      throw new HttpError(403, '工作区不属于当前项目');
    }
    project = live;
  }
  return project;
}

export function workspaceWriteTarget(ctx, rel) {
  return workspaceFileTarget(workspaceProject(ctx), rel, ctx.projectDir,
    ctx.workspaceDir ?? path.join(ctx.projectDir, '_workspace'), { write: true });
}

function workspaceDeletionState(ctx, rel) {
  const project = workspaceProject(ctx);
  if (project.id != null) flushProjectRooms(project.id, { strict: true });
  const observed = ctx.fileObservations?.get(rel) ?? ctx.reads?.get(rel) ??
    ctx.fileReads?.get(`project:${rel}`)?.projectHash ?? ctx.workspaceReadVersions?.get(rel);
  const { abs, stat, hash } = workspaceFileTarget(project, rel, ctx.projectDir, ctx.workspaceDir, { observed });
  return { rel, abs, workspace: true, draft: stagedEntry(ctx, rel), observed, projectHash: hash, projectBytes: stat.size };
}

// Content, not mtime, defines identity. Flush Yjs before observing the project.
export function fileState(ctx, relative, { forDeletion = false, forWrite = false } = {}) {
  if (forDeletion && isWorkspaceDeletionPath(relative)) return workspaceDeletionState(ctx, relative);
  if (ctx.project?.id != null) flushProjectRooms(ctx.project.id, { strict: true });
  const abs = safeJoin(ctx.projectDir, forDeletion ? relative : String(relative || ''));
  const rel = toPosix(path.relative(ctx.projectDir, abs));
  if (forWrite && (rel === '_workspace' || isWorkspaceDeletionPath(rel))) workspaceWriteTarget(ctx, rel);
  const draft = stagedEntry(ctx, rel);
  // Check the original spelling before reading, including recovery probes. A
  // pending deletion must never follow a link substituted after staging.
  const bytes = forDeletion || draft?.after === null
    ? readDeletionTarget(ctx.project, forDeletion ? relative : draft.path, ctx.projectDir)
    : fs.existsSync(abs) ? fs.readFileSync(abs) : null;
  const projectText = bytes !== null && isUtf8Text(bytes);
  const encoding = draft?.encoding || (forDeletion && (!projectText || !isTextFile(abs)) ? 'base64' : 'utf8');
  const project = bytes == null ? null : bytes.toString(projectText ? encoding : 'base64');
  // The same physical bytes must keep the same identity when a binary draft
  // introduces base64 as its storage format.
  const projectHash = bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
  const effective = draft ? draft.after : project;
  const baseline = ctx.fileBaselines?.has(rel) ? ctx.fileBaselines.get(rel) : draft?.before;
  return { rel, abs, draft, project, effective, projectText, encoding, projectBytes: bytes?.length,
    projectHash, effectiveHash: draft ? fileHash(effective) : projectHash,
    conflict: !!draft && (project !== baseline || (bytes !== null && !projectText && encoding !== 'base64')) };
}

export function draftConflict(state) {
  if (!state.conflict) return null;
  if (state.draft?.after === null) return { code: 'DRAFT_BASE_CHANGED',
    error: `${state.rel} 的正式文件在提出删除后已变化，请用户核对并处理原删除提案。`,
    projectHash: state.projectHash, draftHash: null };
  return { code: 'DRAFT_BASE_CHANGED', error: `${state.rel} 的正式文件在草稿建立后已被修改或删除；旧草稿不能继续作为当前文件编辑。` +
    '请分别 read_file 默认草稿与 view="project" 的正式版本，保留用户修改后用 write_file 的 rebase 核对两个哈希更新草稿；无法确定合并意图时向用户说明冲突。',
    projectHash: state.projectHash, draftHash: state.effectiveHash };
}

function mergeRanges(ranges) {
  const merged = [];
  for (const range of ranges.sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

export function rememberRead(ctx, state, view, start, end) {
  ctx.fileReads ||= new Map();
  ctx.fileObservations ||= new Map();
  if (view === 'effective') ctx.fileObservations.set(state.rel, state.projectHash);
  const key = `${view}:${state.rel}`, text = view === 'project' ? state.project : state.effective;
  const hash = fileHash(text), old = ctx.fileReads.get(key);
  const ranges = mergeRanges([...(old?.hash === hash ? old.ranges : []), [start, end]]);
  ctx.fileReads.set(key, { hash, projectHash: state.projectHash, ranges, size: text?.length || 0 });
}

export function readCovers(ctx, rel, text, { view = 'effective', start = 0, end = text?.length } = {}) {
  if (text == null) return false;
  const read = ctx.fileReads?.get(`${view}:${rel}`);
  return !!read && read.hash === fileHash(text) && read.ranges.some(([a, b]) => a <= start && b >= end);
}

// Locally authored changes are known bytes, but must not turn an unseen region
// into a full read. Preserve and shift the actually observed windows.
export function advanceRead(ctx, rel, before, after, offset = 0, removed = before.length, inserted = after.length) {
  const read = ctx.fileReads?.get(`effective:${rel}`);
  if (!read || read.hash !== fileHash(before)) return;
  const delta = inserted - removed, boundary = offset + removed;
  const shift = p => p <= offset ? p : p >= boundary ? p + delta : offset + inserted;
  ctx.fileReads.set(`effective:${rel}`, { ...read, hash: fileHash(after), size: after.length,
    ranges: read.ranges.map(([a, b]) => [shift(a), shift(b)]) });
}

export function scanFileChanges(ctx) {
  const paths = new Set([...(ctx.reads?.keys() || []), ...(ctx.fileObservations?.keys() || []), ...(ctx.changesetBuffer || []).map(file => file.path)]);
  const changes = [];
  for (const rel of paths) {
    try {
      const state = fileState(ctx, rel), read = ctx.fileReads?.get(`effective:${rel}`);
      // Private draft changes are authored by this run (including atomic
      // worker merges). They may require a new read before editing, but are not
      // evidence of an external project change.
      const observed = ctx.fileObservations?.has(rel) ? ctx.fileObservations.get(rel) : read?.projectHash;
      if (state.conflict || observed !== undefined && observed !== state.projectHash) {
        ctx.readEvidence?.delete(rel);
        changes.push({ path: rel, conflict: state.conflict, projectHash: state.projectHash, draftHash: state.effectiveHash });
      }
    } catch { changes.push({ path: rel, unavailable: true }); ctx.readEvidence?.delete(rel); }
  }
  return changes;
}
