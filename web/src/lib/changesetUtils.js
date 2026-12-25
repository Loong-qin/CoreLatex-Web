export const fileReviewKind = file => file?.deletion ? 'delete' : file?.fileReview;
export const fileReviewLabel = kind => ({ add: '新增', replace: '替换', delete: '删除' })[kind] || '文件变更';

// 整文件审核单独处理，即使旧版二进制已写入项目也不进入正文逐条审查。
export function changesetFileApplied(changeset, file) {
  if (fileReviewKind(file)) return false;
  return file?.applied == null ? changeset.applied !== false : !!file.applied;
}

function reviewEntry(cs, file) {
  const kind = fileReviewKind(file);
  return { id: cs.id, filePath: file.filePath, kind, proposalRevision: cs.proposalRevision ?? 0,
    applied: kind !== 'delete' && !!(file.applied ?? cs.applied), binary: !!file.binary,
    beforeBytes: file.beforeBytes, afterBytes: file.afterBytes };
}

export function pendingFileReview(changesets, id, filePath) {
  const cs = changesets.find(cs => String(cs.id) === String(id));
  const file = cs?.files?.find(file => fileReviewKind(file) && file.status === 'pending' && (!filePath || file.filePath === filePath));
  return file && reviewEntry(cs, file);
}

// 审阅列表和项目角标共用文件口径，同一文件多轮修改只算一个待审阅条目。
export function groupPendingChangesetFiles(changesets) {
  const map = new Map();
  for (const cs of changesets || []) {
    for (const f of cs.files || []) {
      if (f.status !== 'pending') continue;
      const g = map.get(f.filePath) || {
        filePath: f.filePath,
        adds: 0,
        dels: 0,
        changesetIds: [],
        appliedIds: [],
        proposalIds: [],
        fileReviews: [],
        applied: false,
        binary: false,
      };
      if (fileReviewKind(f)) {
        g.fileReviews.push(reviewEntry(cs, f));
        map.set(f.filePath, g);
        continue;
      }
      if (!g.changesetIds.length) g.beforeBytes = f.beforeBytes;
      g.binary = g.binary || !!f.binary;
      if (f.afterBytes != null) g.afterBytes = f.afterBytes;
      g.adds += f.adds ?? 0;
      g.dels += f.dels ?? 0;
      g.changesetIds.push(cs.id);
      const applied = changesetFileApplied(cs, f);
      g.applied = applied && !g.proposalIds.length;
      (applied ? g.appliedIds : g.proposalIds).push(cs.id);
      map.set(f.filePath, g);
    }
  }
  return [...map.values()];
}
