import { expect, it } from 'vitest';
import { editorPanelLayout, sidePanesFromDrag } from './editorUtils.js';

it.each([320, 390, 920, 979, 980, 1024, 1179, 1180, 1200, 1440, 2560])(
  'keeps the active editor and drawers in bounds at %ipx with oversized saved panels',
  (width) => {
    const layout = editorPanelLayout(width, {
      sideOpen: true, rightOpen: true, rightTab: 'pdf', sideRatio: 0.5, rightRatio: 0.5,
    });
    const usable = width - layout.railWidth;
    const left = layout.sideOverlay ? 0 : layout.sideWidth + 5;
    const right = layout.rightOverlay ? 0 : layout.rightWidth;
    expect(usable - left - right).toBeGreaterThanOrEqual(Math.min(420, usable));
    if (layout.sideOverlay) expect(layout.sideWidth + 16).toBeLessThanOrEqual(usable);
    if (layout.rightOverlay) expect(layout.rightWidth + 16).toBeLessThanOrEqual(usable);
  },
);

it.each(['top', 'mid'])('clamps saved proportions after reducing height before dragging %s', (divider) => {
  const previous = { top: 85, mid: 5 };
  const mins = { top: 15, mid: 15, outline: 15 };
  for (const position of [-1, 50, 98]) {
    const panes = sidePanesFromDrag(divider, position, previous, mins);
    expect(Math.min(...Object.values(panes))).toBeGreaterThanOrEqual(15);
    expect(panes.top + panes.mid + panes.outline).toBe(100);
  }
});
