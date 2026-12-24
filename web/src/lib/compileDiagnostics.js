import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, hoverTooltip } from '@codemirror/view';
import { locateCompileIssue } from './compileIssueRange.js';

export const setDiagnostics = StateEffect.define();

// Keep the tooltip, underline and overview anchored to the same document range.
// Editing a marked token invalidates it. Edits elsewhere just move the mark.
export const diagnosticMarks = StateField.define({
  create: () => Decoration.none,
  update(marks, tr) {
    for (const effect of tr.effects) if (effect.is(setDiagnostics)) return effect.value;
    if (!tr.docChanged || !marks.size) return marks;
    return marks.update({ filter(from, to) {
      if (!tr.changes.touchesRange(from, to)) return true;
      // A new line inserted exactly at the start/end of a marked line is harmless.
      const start = tr.changes.mapPos(from, 1), end = tr.changes.mapPos(to, -1);
      return end - start === to - from && tr.newDoc.sliceString(start, end) === tr.startState.sliceDoc(from, to)
        && (!tr.changes.touchesRange(from) || tr.newDoc.lineAt(start).from === start)
        && (!tr.changes.touchesRange(to) || tr.newDoc.lineAt(end).to === end);
    } }).map(tr.changes);
  },
  provide: field => EditorView.decorations.from(field),
});

const normalized = path => String(path || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

function locationAt(doc, from, to, approximate) {
  const line = doc.lineAt(from);
  return {
    line: line.number, column: approximate ? undefined : from - line.from + 1, approximate,
    snippet: doc.sliceString(from, Math.min(to, from + 240)),
  };
}

export function buildDiagnostics(doc, issues, file, mainFile, locations = new Map(), stale = false) {
  const ranges = [], unplaced = [], seen = new Map();
  const path = normalized(file);
  for (const issue of issues) {
    if (issue.source === 'request' || issue.source === 'compiler') continue;
    const source = normalized(issue.file);
    if (!path || (source || normalized(mainFile)) !== path) continue;
    if (stale) locations.set(issue, null);
    const previous = locations.get(issue);
    if (previous === null) continue;
    // An unqualified build message belongs in the file menu, never on an
    // arbitrary line in whichever tab happens to be visible.
    const span = source && locateCompileIssue(doc, previous ? { ...issue, line: previous.line } : issue);
    if (previous && (!span || doc.sliceString(span.from, Math.min(span.to, span.from + 240)) !== previous.snippet)) {
      locations.set(issue, null);
      continue;
    }
    const key = JSON.stringify([issue.kind, span?.from, span?.to, issue.message, issue.packageName, issue.className]);
    if (span) locations.set(issue, locationAt(doc, span.from, span.to, !!span.approximate));
    if (seen.has(key)) {
      seen.get(key).push(issue);
      continue;
    }
    const aliases = [issue];
    seen.set(key, aliases);
    if (!span) {
      unplaced.push({ issue });
      continue;
    }
    const { from, to, approximate } = span;
    ranges.push(Decoration.mark({
      class: 'cm-diag-' + issue.kind + '-mark', issue, aliases, approximate: !!approximate,
    }).range(from, to));
  }
  return { marks: Decoration.set(ranges, true), unplaced };
}

// Reuse the ranges mapped by CodeMirror. Typing on a single line can only
// change columns on that line. Adding/removing lines also shifts later marks.
export function updateDiagnosticLocations(update, locations) {
  const { startState, state, changes } = update;
  const before = startState.field(diagnosticMarks), after = state.field(diagnosticMarks);
  if (!update.docChanged || !before.size) return;
  let first = startState.doc.length, last = 0;
  changes.iterChangedRanges((from, to) => {
    first = Math.min(first, from);
    last = Math.max(last, to);
  });
  const removed = new Set();
  if (after.size < before.size) before.between(first, last, (from, to, mark) => { removed.add(mark); });
  const end = state.doc.lines === startState.doc.lines ? state.doc.lineAt(changes.mapPos(last, 1)).to : state.doc.length;
  after.between(first, end, (from, to, mark) => {
    removed.delete(mark);
    const location = locationAt(state.doc, from, to, mark.spec.approximate);
    for (const issue of mark.spec.aliases) locations.set(issue, location);
  });
  for (const mark of removed) for (const issue of mark.spec.aliases) locations.set(issue, null);
}

export function diagnosticHover(create) {
  return hoverTooltip((view, pos, side) => {
    const { state } = view;
    const items = [];
    let left = 0, right = state.doc.length;
    state.field(diagnosticMarks).between(pos, pos, (from, to, mark) => {
      if ((pos === from && side < 0) || (pos === to && side > 0)) return;
      const { issue, approximate } = mark.spec;
      items.push({ issue, location: locationAt(state.doc, from, to, approximate) });
      left = Math.max(left, from);
      right = Math.min(right, to);
    });
    if (!items.length) return null;
    // A line-only warning can cover a narrower error. Moving into that error
    // must open its own tooltip even when the outer tooltip is already visible.
    state.field(diagnosticMarks).between(left, right, (from, to) => {
      if (to < pos || (to === pos && side > 0)) left = Math.max(left, to);
      if (from > pos || (from === pos && side < 0)) right = Math.min(right, from);
    });
    items.sort((a, b) => Number(a.issue.kind === 'warning') - Number(b.issue.kind === 'warning'));
    return {
      pos: left, end: right, above: true,
      // Keep the card beside the pointer on long, wrapped paragraphs.
      create: () => ({ ...create(items, view), getCoords: () => view.coordsAtPos(pos, side) }),
    };
  }, {
    hoverTime: 260, hideOnChange: true,
    hideOn: tr => tr.effects.some(effect => effect.is(setDiagnostics)),
  });
}
