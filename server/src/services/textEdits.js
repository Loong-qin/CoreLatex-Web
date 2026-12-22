import { diffLines, diffWordsWithSpace } from 'diff';

// All offsets refer to the same original string, including its line endings.
export function textChanges(before, after) {
  return editRanges(diffLines(before, after));
}

export function editRanges(parts) {
  let offset = 0, pending = null;
  const changes = [];
  for (const part of parts) {
    if (!part.added && !part.removed) {
      if (pending) { changes.push(pending); pending = null; }
      offset += part.value.length;
    } else {
      pending ||= { start: offset, end: offset, text: '' };
      if (part.removed) { offset += part.value.length; pending.end = offset; }
      else pending.text += part.value;
    }
  }
  if (pending) changes.push(pending);
  return changes;
}

function precedes(a, b) {
  return a.end < b.start || (a.end === b.start && a.start < b.end);
}

function mergeEdits(base, proposal, manual) {
  // Two insertions at the same gap require a decision about order. An edit
  // ending immediately before another edit can be composed without guessing.
  let i = 0, j = 0, pos = 0, overlap = false;
  const chunks = [];
  const append = edit => {
    chunks.push(base.slice(pos, edit.start), edit.text);
    pos = edit.end;
  };
  while (i < proposal.length || j < manual.length) {
    const a = proposal[i], b = manual[j];
    if (!b || (a && precedes(a, b))) { append(a); i++; }
    else if (!a || precedes(b, a)) { append(b); j++; }
    else {
      // The explicit-review candidate keeps the proposed side of overlaps.
      // The caller may only install it after the current diff was displayed.
      if (a.start !== b.start || a.end !== b.end || a.text !== b.text) overlap = true;
      j++;
    }
  }
  chunks.push(base.slice(pos));
  return { content: chunks.join(''), overlap };
}

function repeatedWordTarget(base, edit) {
  if (edit.start === edit.end) return false;
  const target = base.slice(edit.start, edit.end);
  const lineStart = edit.start ? base.lastIndexOf('\n', edit.start - 1) + 1 : 0;
  const nextBreak = base.indexOf('\n', edit.end);
  const context = base.slice(lineStart, nextBreak < 0 ? base.length : nextBreak);
  return context.indexOf(target) !== context.lastIndexOf(target);
}

export function mergeProposalText(base, proposed, current) {
  const lines = mergeEdits(base, textChanges(base, proposed), textChanges(base, current));
  if (!lines.overlap) return lines;
  // Paragraphs in LaTeX often occupy one long line. Preserve edits to
  // separate words there too. Bound the finer comparison for major rewrites.
  if (base.length + proposed.length + current.length > 500_000) return lines;
  const options = { maxEditLength: 512 };
  const ai = diffWordsWithSpace(base, proposed, options);
  const human = diffWordsWithSpace(base, current, options);
  if (!ai || !human) return lines;
  const aiRanges = editRanges(ai), humanRanges = editRanges(human);
  // A word diff can align one occurrence with a different occurrence in
  // the same paragraph. Keep the line-level preview if placement is uncertain.
  if ([...aiRanges, ...humanRanges].some(edit => repeatedWordTarget(base, edit))) return lines;
  return mergeEdits(base, aiRanges, humanRanges);
}
