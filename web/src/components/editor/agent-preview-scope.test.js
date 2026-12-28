// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { buildToolDisplay } from '../../../../server/src/services/agent/toolDisplay.js';
import { buildTimeline } from '../../lib/agentUtils.js';
import AgentTimeline from './AgentTimeline.vue';

const name = 'compile_and_preview';
function step(compile, input = {}) {
  return { type: 'tool', name, status: 'end', input,
    display: buildToolDisplay(name, input, {}, { meta: { compile } }) };
}
const scope = call => buildTimeline({ toolCalls: [call] }).rows[0].display.previewScope;

describe('PDF preview ranges', () => {
  it('shows returned pages in the timeline, preserving original notices and compile details', async () => {
    const local = step({ totalPages: 21, pages: [3, 7], droppedPages: [8] }, { pages: '3,7,8' });
    const notice = '第 12–21 页尚未包含在本次拼图中。';
    const batch = step({ totalPages: 21, reused: true, warnings: [{ message: 'Overfull box' }],
      overview: { firstPage: 1, lastPage: 11, sheets: 1, nextPage: 12, sparsePages: [4], notice } });
    const { rows } = buildTimeline({ steps: [local, batch] });
    expect(rows.map(r => r.display.previewScope)).toEqual([scope(local), scope(batch)]);
    const host = document.createElement('div');
    const app = createApp(AgentTimeline, { rows, live: true });
    app.component('el-icon', { render() { return h('span', this.$slots.default?.()); } });
    app.mount(host);
    try {
      const [detail, overview] = host.querySelectorAll('.tl-row');
      expect(detail.textContent).toContain('局部核验 · 第 3、7 页（共 21 页）');
      expect(detail.textContent).not.toContain('8');
      expect(overview.textContent).toContain('全文布局拼图 · 本批第 1–11 页（共 21 页） · 后续页需另查');
      expect(overview.textContent).toContain('1 页疑似有大面积留白');
      overview.click(); await nextTick();
      expect(host.querySelector('.tool-result-summary').textContent).toContain('未重新编译');
      expect(host.querySelector('.tool-result-items').textContent).toContain('Overfull box');
      expect(host.querySelector('.tool-result-fields').textContent).toContain('疑似大留白页4');
      expect(host.querySelector('.tool-notice').textContent).toContain(notice);
    } finally { app.unmount(); }
  });

  it('distinguishes complete sheets, the last batch, and full resolution pages', () => {
    const sheet = firstPage => step({ totalPages: 21, overview: { firstPage, lastPage: 21, sheets: 2, complete: firstPage === 1 } });
    expect(scope(sheet(1))).toBe('全文布局拼图 · 全部 21 页');
    expect(scope(sheet(12))).toBe('全文布局拼图 · 本批第 12–21 页（共 21 页）');
    expect(scope(sheet(21))).toBe('全文布局拼图 · 本批第 21 页（共 21 页）');
    expect(scope(step({ totalPages: 1, pages: [1] }))).toBe('全文预览 · 共 1 页');
    expect(scope(step({ pages: [3] }))).toBe('局部核验 · 第 3 页');
  });

  it('never infers preview coverage from the request, missing sheets or unsuccessful calls', () => {
    const call = step({ totalPages: 21, pages: [1] }, { pages: 'all' });
    for (const status of ['start', 'error', 'cancelled']) expect(scope({ ...call, status })).toBeFalsy();
    expect(scope({ ...call, display: undefined })).toBeFalsy();
    expect(scope(step({ totalPages: 21, overview: { sheets: 0 } }))).toBeFalsy();
    expect(scope(step({ totalPages: 21, pages: [22] }))).toBeFalsy();
  });
});
