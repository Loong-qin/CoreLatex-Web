import { api } from '../api.js';
import { fileReviewKind, groupPendingChangesetFiles, matchesProposal, reviewBatchKey } from './changesetUtils.js';

// One selection for the bar and dialog. Text rounds share a rolling baseline,
// while unapplied proposals retain their original identity and revision.
export function planReview(changesets, { filePath, appliedOnly } = {}) {
  const revisions = new Map(changesets.map(cs => [cs.id, cs.proposalRevision ?? 0]));
  const text = [], items = [], proposals = [];
  for (const group of groupPendingChangesetFiles(changesets)) {
    if (filePath && filePath !== group.filePath) continue;
    if (!filePath && !appliedOnly) items.push(...group.fileReviews);
    if (group.appliedIds.length && !group.binary) text.push(group.filePath);
    const ids = appliedOnly ? [] : group.proposalIds;
    for (const id of group.binary ? [...group.appliedIds, ...ids] : ids) {
      proposals.push({ id, filePath: group.filePath, expectedRevision: revisions.get(id) });
    }
  }
  return { text, items, proposals, key: reviewBatchKey(changesets) };
}

export function changesProjectFile(action, item) {
  return action === 'accept' || item.applied;
}

// Single-row approvals and batch approvals must verify exactly the same snapshot.
export async function readFileApproval(store, item, current) {
  const [diff] = await store.loadProposalDiffs([item.id], item.filePath);
  if (!current()) return null;
  if (!matchesProposal(item, diff) || diff.conflict || !diff.reviewedContentHash) {
    const reason = diff?.conflictReason || '文件或提案已变化';
    throw Object.assign(new Error(`${item.filePath}：${reason}，请重新核对。`), { status: 409 });
  }
  return diff.reviewedContentHash;
}

async function fileDecision(store, action, item, current) {
  const { id, filePath, kind, applied, proposalRevision: expectedRevision } = item;
  const decision = { id, filePath, kind, applied, expectedRevision };
  if (!changesProjectFile(action, item)) return decision;
  const reviewedContentHash = await readFileApproval(store, item, current);
  if (!reviewedContentHash) return null;
  return { ...decision, reviewedContentHash, ...(kind === 'delete' ? { confirmDeletion: true } : { confirmFile: true }) };
}

function guardDrafts(store, items) {
  const draft = items.find(item => store.reviewDrafts.has(item.filePath));
  if (draft) throw new Error(`${draft.filePath} 还有手改草稿，请先处理草稿。`);
}

export async function prepareReviewBatch(store, plan, action, current, pendingEdits) {
  const { text, items, proposals, key } = plan;
  const changing = [...items, ...proposals].filter(item => changesProjectFile(action, item));
  guardDrafts(store, changing);
  if (action === 'accept' && proposals.length) {
    await Promise.all(proposals.map(item => pendingEdits(store.projectId, item.filePath)));
  }
  // Bound parallel reads without downloading attachment previews.
  const fileReviews = [];
  for (let i = 0; i < items.length; i += 4) {
    if (!current()) return null;
    const chunk = await Promise.all(items.slice(i, i + 4).map(item => fileDecision(store, action, item, current)));
    if (chunk.includes(null)) return null;
    fileReviews.push(...chunk);
  }
  if (!current()) return null;
  const snapshots = await Promise.all(text.map(path => store._reviewTextDecision(path, action, current)));
  if (!current()) return null;
  if (key !== reviewBatchKey(store.pendingChangesets)) throw new Error('待审列表已变化，请重新核对。');
  guardDrafts(store, changing);
  // A save started after we read the snapshot must invalidate the decision.
  for (const path of [...text, ...changing.map(item => item.filePath)]) {
    const saving = pendingEdits(store.projectId, path);
    if (saving) {
      await saving;
      throw new Error(`${path} 有新的编辑，请重新核对后再处理。`);
    }
  }
  const files = snapshots.filter(Boolean);
  if (!files.length && !fileReviews.length && !proposals.length) return null;
  return { action, files, reconcile: true, ...(fileReviews.length && { fileReviews }), ...(proposals.length && { proposals }) };
}

function verifyDecisions(items = [], results = [], status) {
  const byPath = new Map(results.map(item => [item.filePath, item]));
  if (results.length !== items.length || items.some(item => {
    const r = byPath.get(item.filePath);
    return !r || r.id !== item.id || r.kind !== item.kind || r.expectedRevision !== item.expectedRevision || r.status !== status;
  })) throw new Error('无法确认批量处理结果，请刷新并核对文件。');
}

// Read once per changeset after an ambiguous network failure. Never retry a write.
async function readBack(url, request, current, error) {
  const changesets = new Map();
  for (const { id } of [...request.fileReviews, ...(request.proposals || [])]) {
    if (changesets.has(id)) continue;
    const record = await api.get(`${url}/changesets/${id}`, { cache: 'no-store' }).catch(() => null);
    if (!current() || record?.changeset?.id !== id) throw error;
    changesets.set(id, record.changeset);
  }
  const decision = ({ id, filePath }) => {
    const cs = changesets.get(id);
    const f = cs.files.find(file => file.filePath === filePath);
    return { id, filePath, expectedRevision: cs.proposalRevision, status: f?.status, kind: fileReviewKind(f) };
  };
  return { fileResults: request.fileReviews.map(decision), proposalResults: request.proposals?.map(decision),
    textUnverified: request.files.length > 0 };
}

export async function submitReviewBatch(projectId, request, current) {
  const url = `/api/projects/${projectId}`;
  let result;
  try {
    result = await api.post(url + '/review/resolve-batch', request);
  } catch (error) {
    if (!current()) return null;
    if (error.status === 409 && request.proposals?.length === 1 && !request.fileReviews) error.reviewProposal = request.proposals[0];
    if (!request.fileReviews || error.status < 500) throw error;
    result = await readBack(url, request, current, error);
  }
  if (!current()) return null;
  if (!result.synchronized) {
    const status = request.action === 'accept' ? 'accepted' : 'reverted';
    verifyDecisions(request.fileReviews, result.fileResults, status);
    verifyDecisions(request.proposals, result.proposalResults, status);
  }
  return result;
}
