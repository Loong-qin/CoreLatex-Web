import { expect, it } from 'vitest';
import { buildToolDisplay } from '../../../server/src/services/agent/toolDisplay.js';
import { buildTimeline, toolIcon, toolPhrase } from './agentUtils.js';
import { toolKind, toolLabel, toolDescription } from './toolMetadata.js';

const name = 'delete_file', input = { path: 'figures/old.pdf' };
const result = { ...input, scope: 'project', operation: 'delete', changed: true, staged: true, applied: false, binary: true, bytes: 42 };
const row = call => buildTimeline({ steps: [{ type: 'tool', name, input, status: 'end', ...call }] }).rows[0];

it('shows a pending deletion in both live and historical timelines without exposing file content', () => {
  const display = buildToolDisplay(name, input, result, { meta: { edit: { before: 'private', after: null } } });
  expect(toolKind(name)).toBe('edit');
  expect(toolLabel(name)).toBe(display.title);
  expect(toolDescription(name)).toContain('审核');
  expect(toolIcon(name)).toBe('Delete');
  expect(toolPhrase(name)).not.toContain('已删除');
  expect(row({ display, detail: JSON.stringify(result) })).toMatchObject({
    state: 'ok', summary: input.path, label: '提请删除文件',
    display: { outcome: 'staged', summary: '已暂存删除提案，等待审核' },
  });
  expect(display.fields).toContainEqual({ label: '大小', value: '42 字节' });
  expect(JSON.stringify(display)).not.toMatch(/private|已复制|已删除/);
  expect(buildTimeline({ toolCalls: [{ name, input, result }] }).rows[0].label).toContain('等待审核');
});

it('does not report a new deletion on a retry, failure or cancellation', () => {
  const again = { ...result, changed: false };
  expect(buildToolDisplay(name, input, again)).toMatchObject({ outcome: 'no-change', summary: '已有待审删除提案，未重复提交' });
  expect(row({ result: again }).label).toContain('已有待审');
  expect(row({ status: 'start' }).label).toBe('正在提请删除文件');
  expect(row({ result: { error: '主文件受保护' } }).label).toBe('提请删除文件失败');
  expect(row({ status: 'cancelled' }).label).toBe('已取消提请删除文件');
});

it('distinguishes applied workspace cleanup from formal deletion in live and saved rows', () => {
  const input = { path: '_workspace/temp.png' };
  const result = { ...input, scope: 'workspace', operation: 'delete', changed: true, applied: true, staged: false };
  const display = buildToolDisplay(name, input, result);
  expect(row({ input, display, detail: JSON.stringify(result) })).toMatchObject({
    state: 'ok', label: '删除工作区文件', display: { outcome: 'applied', summary: '已删除工作区文件' },
  });
  expect(row({ input, result })).toMatchObject({
    label: '已删除工作区文件', display: { outcome: 'applied', summary: '已删除工作区文件' },
  });
  expect(row({ input, status: 'start' }).label).toBe('正在删除工作区文件');
  expect(row({ input, status: 'error', result: { error: '文件不存在' } }).label).toBe('删除工作区文件失败');
  expect(row({ input, result: { ...result, applied: false } }).label).not.toContain('已删除');
  const cancelled = row({ input, status: 'cancelled', result });
  expect(cancelled.label).toBe('已取消删除工作区文件');
  expect(cancelled.display.summary).toBe('操作已取消');
});

it.each([
  ['write_file', 'figures/new.svg', 'add', '新增'],
  ['copy_to_project', 'figures/chart.pdf', 'replace', '替换'],
  ['edit_file', 'figures/chart.svg', 'replace', '替换'],
])('identifies pending resource reviews for %s without exposing raw bytes', (name, path, fileReview, action) => {
  const input = { path }, result = { path, scope: 'project', changed: true, staged: true, applied: false, fileReview };
  const display = buildToolDisplay(name, input, result, { meta: { edit: { before: 'private-v1', after: 'private-v2' } } });
  const summary = `已暂存资源${action}提案，等待审核`;
  expect(display).toMatchObject({ outcome: 'staged', summary });
  expect(display.notice).toContain(fileReview === 'replace' ? '替换前后' : '新增文件');
  expect(JSON.stringify(display)).not.toMatch(/private|已复制|已写入/);
  expect(row({ name, input, result })).toMatchObject({ label: summary, display: { outcome: 'staged', summary } });
  expect(row({ name, input, result, display }).display.summary).toBe(summary);
});
