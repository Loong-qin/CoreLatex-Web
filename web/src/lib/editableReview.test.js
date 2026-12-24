import { expect, it, vi } from 'vitest';
import { EditorState, Transaction } from '@codemirror/state';
import { keymap, runScopeHandlers } from '@codemirror/view';
import { deleteCharBackward, history, historyKeymap, insertNewlineAndIndent, redo, undo } from '@codemirror/commands';
import { reviewHunksFor } from './diffDecorations.js';
import {
  getReviewDrafts, getReviewEditIndex, getReviewHunks, reviewDraftText,
  reviewEditing, reviewField, reviewHunkOffsets, setReviewSnapshot,
} from './editableReview.js';

function editor(base, current, { drafts = {}, ...options } = {}) {
  const hunks = reviewHunksFor(base, current);
  let state = EditorState.create({
    doc: reviewDraftText(current, hunks, drafts),
    extensions: [
      EditorState.lineSeparator.of('\n'), history(), keymap.of(historyKeymap), reviewEditing(options),
    ],
  });
  const dispatch = tr => {
    state = tr.state;
    return getReviewEditIndex({ transactions: [tr] });
  };
  dispatch(state.update({ effects: setReviewSnapshot.of({ current, hunks, drafts }) }));
  return {
    get state() { return state; },
    get hunks() { return getReviewHunks(state); },
    get text() { return state.doc.toString(); },
    get drafts() { return getReviewDrafts(state); },
    dispatch,
    apply: spec => dispatch(state.update(spec)),
    change: (changes, userEvent = 'input.type') => dispatch(state.update({ changes, userEvent })),
    marks() {
      const marks = [];
      state.field(reviewField).decorations.between(0, state.doc.length, (from, to, value) => {
        marks.push([value.spec.widget?.lines ?? value.spec.class, from, to]);
      });
      return marks;
    },
  };
}

it.each([
  ['old\n', 'new\n', 'new', '\n'],
  ['old\r\n', 'new\r\n', 'new', '\r\n'],
  ['old', 'new🖋', 'new🖋', ''],
  ['', '\n', '', '\n'],
  ['', 'one\r\ntwo\n', 'one\r\ntwo', '\n'],
  ['old\n', '', '', ''],
])('keeps exact snapshot offsets for %j -> %j', (before, after, body, ending) => {
  const prefix = '第一行📝\r\n';
  const current = prefix + after;
  const view = editor(prefix + before, current);
  const [hunk] = view.hunks;
  expect(reviewHunkOffsets(current, hunk)).toEqual({ docStart: prefix.length, docEnd: current.length, ending });
  expect(view.text.slice(hunk.from, hunk.to)).toBe(body);
  expect(view.drafts).toEqual({});
});

it('denies the entire transaction across boundaries, on deletions and outside green spans', () => {
  const current = 'head\nnew\nsame\nend';
  const onBlocked = vi.fn();
  const view = editor('head\nold\nsame\ndeleted\nend', current, { onBlocked });
  const [{ from, to }, deletion] = view.hunks;
  const attempts = [
    { from: 0, insert: 'x' },
    { from: from - 1, to: from },
    { from: to, to: to + 1 },
    { from, to: to + 2, insert: 'x' },
    { from: deletion.from, insert: 'x' },
    [{ from, insert: 'x' }, { from: deletion.from, insert: 'y' }],
  ];
  view.apply({ selection: { anchor: from, head: to + 2 } });
  for (const changes of attempts) {
    expect(view.change(changes, 'input.paste')).toBeNull();
    expect(view.text).toBe(current);
    expect(view.drafts).toEqual({});
    expect(view.state.selection.main.head).toBe(to + 2);
  }
  expect(onBlocked).toHaveBeenCalledTimes(attempts.length);
  expect(undo(view)).toBe(false);
});

it('allows both edges, an empty green line, and typing again after deleting a whole draft', () => {
  const view = editor('a\nb', 'a\n\nb');
  expect(view.change({ from: 2, insert: '字' })).toBe(0);
  view.change([{ from: 2, insert: '前' }, { from: 3, insert: '后' }]);
  expect(view.drafts).toEqual({ 0: '前字后\n' });
  view.change({ from: 2, to: 5 }, 'delete.cut');
  expect(view.drafts).toEqual({});
  expect(view.marks()).toEqual([['cm-diff-add', 2, 2]]);
  view.change({ from: 2, insert: '字' }, 'input.type.compose');
  expect(view.text).toBe('a\n字\nb');

  const last = editor('a\n', 'a\nadded');
  last.change({ from: 2, to: 7 }, 'delete.selection');
  expect(last.drafts).toEqual({ 0: '' });
  expect(last.hunks[0]).toMatchObject({ from: 2, to: 2, adds: 1 });
  last.change({ from: 2, insert: '末尾' });
  expect(last.drafts).toEqual({ 0: '末尾' });
});

it('maps multiline drafts, their red widgets and later identical hunks without rediffing', () => {
  const base = 'head\nold\nsame\nold\nend\n';
  const current = 'head\nnew\nsame\nnew\nend\n';
  const view = editor(base, current);
  const [{ from, to }, other] = view.hunks;
  expect(view.change({ from, to, insert: 'one\ntwo' }, 'input.paste')).toBe(0);
  expect(view.hunks[1]).toMatchObject({ from: other.from + 4, docFrom: 4, docTo: 4, lineFrom: 5, lineTo: 5 });
  const second = view.hunks[1];
  expect(view.change({ from: second.from, to: second.to, insert: 'old' })).toBe(1);
  expect(view.drafts).toEqual({ 0: 'one\ntwo\n', 1: 'old\n' });
  expect(view.hunks).toHaveLength(2);
  expect(view.marks()).toEqual(expect.arrayContaining([
    [['old'], from, from], ['cm-diff-add', from, from], ['cm-diff-add', from + 4, from + 4],
    [['old'], second.from, second.from], ['cm-diff-add', second.from, second.from],
  ]));
  const loaded = editor(base, current, { drafts: view.drafts });
  expect(loaded.text).toBe(view.text);
  expect(loaded.marks()).toEqual(view.marks());
  expect(loaded.hunks[1].from).toBe(second.from);
  expect(undo(loaded)).toBe(false);
});

it('keeps line endings and the caret intact for Enter, paste, and typing at CRLF line ends', () => {
  const current = 'head\nnew\r\nend\n';
  const view = editor('head\nold\r\nend\n', current);
  const end = view.state.doc.line(2).to;
  view.apply({ selection: { anchor: end } });
  expect(view.apply({ ...view.state.replaceSelection('!'), userEvent: 'input.type.compose' })).toBe(0);
  expect(view.drafts).toEqual({ 0: 'new!\r\n' });
  expect(view.state.selection.main.head).toBe(view.hunks[0].to);
  expect(insertNewlineAndIndent(view)).toBe(true);
  expect(view.text).toBe('head\nnew!\r\n\r\nend\n');
  expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from);
  expect(view.hunks[0].lineTo).toBe(3);
  expect(deleteCharBackward(view)).toBe(true);
  expect(view.text).toBe('head\nnew!\r\nend\n');
  const { from, to } = view.hunks[0];
  view.change({ from, to, insert: 'A\nB\r\nC' }, 'input.paste');
  expect(view.drafts).toEqual({ 0: 'A\r\nB\r\nC\r\n' });
  const draft = view.text;
  expect(undo(view)).toBe(true);
  expect(redo(view)).toBe(true);
  expect(view.text).toBe(draft);
  expect(view.drafts).toEqual({ 0: 'A\r\nB\r\nC\r\n' });
});

it('updates two green selections in a single transaction with one undo step', () => {
  const current = 'first\ncontext\nsecond';
  const view = editor('old\ncontext\nold', current);
  const [first, second] = view.hunks;
  expect(view.change([
    { from: first.from, to: first.to, insert: 'first\nline' },
    { from: second.from, to: second.to, insert: 'final' },
  ], 'input.paste')).toBe(0);
  expect(view.drafts).toEqual({ 0: 'first\nline\n', 1: 'final' });
  expect(view.text).toBe('first\nline\ncontext\nfinal');
  expect(undo(view)).toBe(true);
  expect(view.text).toBe(current);
  expect(view.drafts).toEqual({});
});

it('preserves the identity and highlights of the original snapshot across undo and redo', () => {
  const view = editor('some text in red\n', 'some text in blue\n');
  const initial = view.marks();
  expect(initial.some(([name]) => name === 'cm-diff-add-mark')).toBe(true);
  view.change({ from: 0, to: view.hunks[0].to, insert: 'replacement' });
  expect(undo(view)).toBe(true);
  expect(view.drafts).toEqual({});
  expect(view.marks()).toEqual(initial);
  expect(redo(view)).toBe(true);
  expect(view.drafts).toEqual({ 0: 'replacement\n' });
});

it('blocks edits and keyboard undo during a save but permits a trusted snapshot replacement', () => {
  let busy = false;
  const view = editor('old\n', 'new\n', { canEdit: () => !busy });
  view.change({ from: 0, insert: 'word ' });
  busy = true;
  view.change({ from: 0, insert: 'x' });
  const undoKey = { key: 'z', keyCode: 90, ctrlKey: true };
  expect(runScopeHandlers(view, undoKey, 'editor')).toBe(true);
  expect(view.text).toBe('word new\n');
  busy = false;
  expect(runScopeHandlers(view, undoKey, 'editor')).toBe(true);
  expect(view.text).toBe('new\n');
  busy = true;
  const current = 'refreshed\n';
  const hunks = reviewHunksFor('old\n', current);
  expect(view.apply({
    changes: { from: 0, to: view.text.length, insert: current },
    effects: setReviewSnapshot.of({ current, hunks }), annotations: Transaction.addToHistory.of(false),
  })).toBeNull();
  expect(view.text).toBe(current);
  expect(view.drafts).toEqual({});
  busy = false;
  view.apply({ effects: setReviewSnapshot.of(null) });
  view.change({ from: 0, insert: 'x' });
  expect(view.text).toBe(current);
  expect(view.hunks).toEqual([]);
});
