// Only store the replacement blocks. A server proof binds them to the file,
// generation, revision, baseline and exact document that was reviewed.
const storageKey = projectId => `corelatex.review-drafts.v1.${projectId}`;

export function loadReviewDrafts(projectId) {
  try {
    const entries = JSON.parse(localStorage.getItem(storageKey(projectId)) || '[]');
    return new Map(entries.filter(([path, draft]) =>
      typeof path === 'string' && typeof draft?.reviewProof === 'string' && draft.reviewProof &&
      draft.edits && Object.keys(draft.edits).length && Object.entries(draft.edits).every(
        ([i, text]) => /^(0|[1-9]\d*)$/.test(i) && typeof text === 'string')));
  } catch { return new Map(); }
}

export function saveReviewDrafts(projectId, drafts) {
  if (drafts.size) localStorage.setItem(storageKey(projectId), JSON.stringify([...drafts]));
  else localStorage.removeItem(storageKey(projectId));
}

export function matchesReviewDraft(draft, snapshot) {
  return !!snapshot.reviewProof && draft.reviewProof === snapshot.reviewProof && draft.revision === snapshot.revision
    && Object.keys(draft.edits).every(i => snapshot.hunks[i]?.adds > 0);
}

export function reviewEdits(hunks, drafts) {
  return Object.entries(drafts).map(([index, editedText]) => {
    const { baseFrom, baseTo, docFrom, docTo } = hunks[index];
    return { baseFrom, baseTo, docFrom, docTo, editedText };
  });
}

function lineStart(text, line) {
  let pos = 0;
  for (let i = 1; i < line; i++) {
    const end = text.indexOf('\n', pos);
    if (end < 0) return text.length;
    pos = end + 1;
  }
  return pos;
}

// Carry later drafts across our own decision only if the server performed
// exactly that splice and the diff still identifies the same remaining blocks.
export function remainingReviewDraft(draft, before, index, action, after) {
  const edits = { ...draft.edits };
  delete edits[index];
  if (!Object.keys(edits).length) return null;
  const stale = { ...draft, edits, stale: true };
  if (!after.pending || !after.reviewProof || after.hunks.length !== before.hunks.length - 1) return stale;
  const h = before.hunks[index];
  const a = lineStart(before.base, h.baseFrom), b = lineStart(before.base, h.baseTo + 1);
  const c = lineStart(before.current, h.docFrom), d = lineStart(before.current, h.docTo + 1);
  const text = action === 'revert' ? before.base.slice(a, b) : draft.edits[index] ?? before.current.slice(c, d);
  if (after.base !== before.base.slice(0, a) + text + before.base.slice(b)
    || after.current !== before.current.slice(0, c) + text + before.current.slice(d)) return stale;
  const next = {};
  for (const [i, value] of Object.entries(edits)) {
    const j = i > index ? i - 1 : Number(i);
    const old = before.hunks[i], updated = after.hunks[j];
    const expectedStart = old.from + (i > index ? text.length - (d - c) : 0);
    if (updated.from !== expectedStart || updated.adds !== old.adds || updated.dels !== old.dels
      || updated.oldAll !== old.oldAll || updated.newLines.join('\n') !== old.newLines.join('\n')) return stale;
    next[j] = value;
  }
  return { revision: after.revision, reviewProof: after.reviewProof, edits: next };
}
