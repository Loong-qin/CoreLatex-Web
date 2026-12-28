// Inline review edits live in the editor until a decision is submitted. Keep
// the snapshot coordinates stable even if a draft now matches the old side.
import { historyKeymap } from '@codemirror/commands';
import { EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap } from '@codemirror/view';
import { currentReviewRanges } from './diffDecorations.js';

export const setReviewSnapshot = StateEffect.define();
export const setReviewFocus = StateEffect.define();
const greenLine = Decoration.line({ class: 'cm-diff-add' });

// computeInlineDiff's `to` covers the last line up to (but not including)
// its LF. A missing final LF must not cost the last character of the file.
export function reviewHunkOffsets(current, hunk) {
  const docStart = hunk.docStart ?? hunk.from;
  const docEnd = hunk.docEnd ?? (hunk.adds ? Math.min(hunk.to + 1, current.length) : docStart);
  let ending = '';
  if (docEnd > docStart && current[docEnd - 1] === '\n') {
    ending = current[docEnd - 2] === '\r' ? '\r\n' : '\n';
  }
  return { docStart, docEnd, ending };
}

// A draft is the exact replacement for [docStart, docEnd), including the
// protected separator. The keys are indices in the original snapshot.
export function reviewDraftText(current, hunks, drafts = {}) {
  const parts = [];
  let pos = 0;
  for (const [index, hunk] of hunks.entries()) {
    if (!hunk.adds || typeof drafts[index] !== 'string') continue;
    const { docStart, docEnd } = reviewHunkOffsets(current, hunk);
    parts.push(current.slice(pos, docStart), drafts[index]);
    pos = docEnd;
  }
  return parts.length ? parts.join('') + current.slice(pos) : current;
}

function displayHunk(hunk, from, end, doc) {
  const to = end - hunk.ending.length;
  const lineFrom = doc.lineAt(from).number;
  const lineTo = hunk.adds ? doc.lineAt(to).number : lineFrom - 1;
  return { ...hunk, from, to, lineFrom, lineTo };
}

function decorationsFor(hunk, doc, edited) {
  const { from, docStart, lineFrom, lineTo, sourceRanges } = hunk;
  if (!edited) {
    const shift = from - docStart;
    return shift ? sourceRanges.map(r => r.value.range(r.from + shift, r.to + shift)) : sourceRanges;
  }
  // The deleted side stays a read-only widget. Old word marks on the green
  // side no longer describe the draft. Restore them on undo.
  const ranges = sourceRanges.filter(r => r.value.spec.widget).map(r => r.value.range(from));
  for (let i = lineFrom; i <= lineTo; i++) ranges.push(greenLine.range(doc.line(i).from));
  return ranges;
}

function loadSnapshot(snapshot, doc) {
  if (!snapshot) return null;
  const { current, hunks: original, drafts: saved = {} } = snapshot;
  if (doc.toString() !== reviewDraftText(current, original, saved)) return null;
  const drafts = {};
  const ranges = [];
  const hunks = [];
  let shift = 0;
  for (const [index, { ranges: sourceRanges = [], ...source }] of original.entries()) {
    const offsets = reviewHunkOffsets(current, source);
    const { docStart, docEnd, ending } = offsets;
    const from = docStart + shift;
    const draft = saved[index];
    if (source.adds && typeof draft === 'string' && draft !== current.slice(docStart, docEnd)) {
      if (!draft.endsWith(ending)) return null;
      drafts[index] = draft;
      shift += draft.length - (docEnd - docStart);
    }
    const hunk = displayHunk({ ...source, ...offsets, sourceRanges }, from, docEnd + shift, doc);
    hunks.push(hunk);
    for (const range of decorationsFor(hunk, doc, index in drafts)) ranges.push(range);
  }
  return { current, hunks, drafts, decorations: Decoration.set(ranges, true), editIndex: null, focus: -1 };
}

function replaceHunk(decorations, hunk, doc, edited, focused) {
  const ranges = decorationsFor(hunk, doc, edited);
  return decorations.update({
    filterFrom: hunk.from, filterTo: hunk.to, filter: () => false,
    add: focused ? currentReviewRanges(ranges) : ranges, sort: true,
  });
}

// Navigation changes only the previous/current decorations. In particular
// it must not reinstall the review snapshot, selection or undo history.
function focusReview(review, doc, index) {
  const { hunks, drafts, focus } = review;
  const next = hunks[index] ? index : -1;
  if (focus === next) return review;
  let decorations = review.decorations;
  if (hunks[focus]) decorations = replaceHunk(decorations, hunks[focus], doc, focus in drafts, false);
  if (hunks[next]) decorations = replaceHunk(decorations, hunks[next], doc, next in drafts, true);
  return { ...review, decorations, focus: next };
}

function updateDrafts(review, tr) {
  const { changes, newDoc } = tr;
  const drafts = { ...review.drafts };
  let decorations = review.decorations.map(changes);
  let editIndex = null;
  const hunks = review.hunks.map((old, index) => {
    // Both visual edges accept insertion. Map the full end so the final CRLF
    // remains outside the editable range when CodeMirror edits at line.to.
    const from = changes.mapPos(old.from, -1);
    const end = changes.mapPos(old.to + old.ending.length, 1);
    const hunk = displayHunk(old, from, end, newDoc);
    if (old.adds && changes.touchesRange(old.from, old.to)) {
      editIndex ??= index;
      const text = newDoc.sliceString(from, end);
      if (text === review.current.slice(old.docStart, old.docEnd)) delete drafts[index];
      else drafts[index] = text;
      decorations = replaceHunk(decorations, hunk, newDoc, index in drafts, index === review.focus);
    }
    return hunk;
  });
  return { current: review.current, hunks, drafts, decorations, editIndex, focus: review.focus };
}

export const reviewField = StateField.define({
  create: () => null,
  update(review, tr) {
    const snapshot = tr.effects.find(effect => effect.is(setReviewSnapshot));
    if (snapshot) review = loadSnapshot(snapshot.value, tr.newDoc);
    else if (review && tr.docChanged) review = updateDrafts(review, tr);
    const focus = tr.effects.find(effect => effect.is(setReviewFocus));
    return review && focus ? focusReview(review, tr.newDoc, focus.value) : review;
  },
  provide: field => EditorView.decorations.from(field, review => review?.decorations ?? Decoration.none),
});

export function syncReviewFocus(view, index) {
  const review = view.state.field(reviewField, false);
  if (review && review.focus !== index) view.dispatch({ effects: setReviewFocus.of(index) });
}

export function getReviewDrafts(state) {
  return state.field(reviewField, false)?.drafts ?? {};
}

export function getReviewHunks(state) {
  return state.field(reviewField, false)?.hunks ?? [];
}

// Deletions are read-only widgets. They have no text range or selection
// event, and may sit at the start of an otherwise unchanged line.
export function clickedReviewHunk(view, target, fallback) {
  const row = target?.closest?.('.cm-diff-del-widget, .cm-line.cm-diff-add');
  if (!row || !view.contentDOM.contains(row)) return -1;
  const deleted = row.classList.contains('cm-diff-del-widget');
  const pos = view.posAtDOM(row, 0);
  const hunks = view.state.field(reviewField, false)?.hunks ?? fallback;
  const index = hunks.findIndex(h => deleted
    ? h.dels > 0 && h.from === pos
    : h.adds > 0 && h.from <= pos && pos <= h.to);
  // A widget ignores native selection. Otherwise the next keystroke
  // would still edit the previously focused change. At a pure deletion
  // this position belongs to read-only context, never to an editable row.
  if (deleted && index >= 0 && !view.state.readOnly) {
    view.dispatch({ selection: { anchor: pos } });
  }
  return index;
}

export function getReviewEditIndex(update) {
  for (const tr of update.transactions) {
    if (!tr.docChanged) continue;
    const index = tr.state.field(reviewField, false)?.editIndex;
    if (index != null) return index;
  }
  return null;
}

function insideCRLF(doc, pos) {
  return pos > 0 && pos < doc.length && doc.sliceString(pos - 1, pos + 1) === '\r\n';
}

// The main editor uses LF as its separator and retains any CR in the line.
// Treat the cursor between CR and LF (End key) as the visible end of line.
// Corrections run sequentially so CM maps selections and keeps IME metadata.
function checkedChanges(tr, hunks) {
  const doc = tr.startState.doc;
  const fixes = [];
  let index = 0;
  let valid = true;
  tr.changes.iterChanges((from, to, start, end, inserted) => {
    if (!valid) return;
    const startInCRLF = insideCRLF(doc, from);
    const endInCRLF = insideCRLF(doc, to);
    if (startInCRLF) from--;
    if (endInCRLF) to--;
    while (index < hunks.length && hunks[index].to < from) index++;
    const hunk = hunks[index];
    if (!hunk?.adds || from < hunk.from || to > hunk.to) {
      valid = false;
      return;
    }
    if (startInCRLF) fixes.push({ from: start - 1, to: start });
    if (inserted.lines > 1) {
      const line = doc.lineAt(from);
      const crlf = insideCRLF(doc, line.to) || (line.to === doc.length && insideCRLF(doc, line.from - 1));
      for (const match of inserted.toString().matchAll(/\r?\n/g)) {
        const pos = start + match.index;
        if (crlf && match[0] === '\n') fixes.push({ from: pos, insert: '\r' });
        if (!crlf && match[0] === '\r\n') fixes.push({ from: pos, to: pos + 1 });
      }
    }
    if (endInCRLF) fixes.push({ from: end, insert: '\r' });
  });
  if (!valid) return null;
  return fixes.length ? [tr, { changes: fixes, sequential: true }] : tr;
}

export function reviewEditing({ canEdit = () => true, onBlocked } = {}) {
  const locked = state => state.readOnly || !state.field(reviewField) || !canEdit();
  const blockHistory = ({ state }) => {
    if (!locked(state)) return false;
    onBlocked?.();
    return true;
  };
  return [
    reviewField,
    Prec.highest(EditorState.transactionFilter.of(tr => {
      if (!tr.docChanged || tr.effects.some(effect => effect.is(setReviewSnapshot))) return tr;
      if (!locked(tr.startState)) {
        const allowed = checkedChanges(tr, tr.startState.field(reviewField).hunks);
        if (allowed) return allowed;
      }
      onBlocked?.();
      return [];
    })),
    // CM's own history replay skips filters. The host installs a fresh history
    // for each snapshot. Guard keyboard and native undo while a save is pending.
    Prec.highest(keymap.of(historyKeymap.map(binding => ({ ...binding, run: blockHistory })))),
    Prec.highest(EditorView.domEventHandlers({
      beforeinput(event, view) {
        return (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') && blockHistory(view);
      },
    })),
  ];
}
