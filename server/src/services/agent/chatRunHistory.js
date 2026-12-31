import { stripSelectionCaption } from './manuscriptContext.js';
import { estimateContextText, estimateRequestContext } from './tokenEstimation.js';

export function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text').map(part => part.text).join('\n');
}

export function stripContextWrappers(text) {
  return stripSelectionCaption(text)
    .replace(/\[用户上传了\s*\d+\s*个附件\][\s\S]*$/m, '')
    .replace(/\[用户选中的内容[\s\S]*?\[选中内容结束\]/g, '')
    .replace(/\[当前编辑文件[^\]]*\]/g, '')
    .replace(/当时的批注与讨论（节选）[\s\S]*$/m, '')
    .replace(/^(?:原选区文本(?:（来自文件 [^\n]*）)?|片段（来自文件 [^\n]*）)[:：]\r?\n[\s\S]*$/m, '')
    .replace(/^(\[(?:翻译|解释|添加中文注释|精简|扩写|优化)\] [^\n]+?)：[\s\S]*$/, '$1')
    .trim();
}

export function userHistoryBudget(inputBudget = Infinity) {
  return Math.max(0, Math.min(4096, Math.floor(inputBudget / 10)));
}

// Keep whole requests: a truncated condition or exception can reverse the
// meaning of an instruction. Prefer the latest correction and the opening
// request, and emit the selected originals in chronological order.
export function selectUserRequirements(rows, { maxTokens = userHistoryBudget(), maxItems = 16 } = {}) {
  if (!(maxTokens > 0 && maxItems > 0)) return [];
  const recent = new Map();
  let first, index = 0;
  for (const row of rows) {
    if (row.role !== 'user') continue;
    const sourceMessageId = row.id ?? `history-${index}`;
    index++;
    const original = stripContextWrappers(extractTextContent(row.inputText ?? row.content));
    if (!original) continue;
    const text = row.inputKind === 'answer' ? `[回答] ${original}` : original;
    // Charging each record as a one-element array covers the JSON separators.
    const cost = estimateContextText(JSON.stringify([text]));
    if (cost > maxTokens) continue;
    const item = { sourceMessageId, text, cost };
    if (!first || first.text === text) first = item;
    recent.delete(text);
    recent.set(text, item);
    if (recent.size > maxItems) recent.delete(recent.keys().next().value);
  }
  if (!first) return [];
  const ordered = [...recent.values()];
  if (!recent.has(first.text)) ordered.unshift(first);
  const chosen = new Set();
  let remaining = maxTokens;
  for (const item of [ordered.at(-1), ordered[0], ...ordered.slice(1, -1).reverse()]) {
    if (chosen.size >= maxItems) break;
    if (chosen.has(item) || item.cost > remaining) continue;
    chosen.add(item);
    remaining -= item.cost;
  }
  return ordered.filter(item => chosen.has(item)).map(({ sourceMessageId, text }) => ({ sourceMessageId, text }));
}

export function selectUserHistory(rows, options) {
  const selected = selectUserRequirements(rows, options);
  return selected.length ? JSON.stringify(selected.map(item => item.text)) : '';
}

// Read only user text from the compressed prefix. The displayed [回答] row
// contains an assistant question, possibly multiline. Resolve its real answer
// from the journal rather than trying to split that display string.
export function* readEarlierUsers(db, chatId, cutoff) {
  if (!cutoff) return;
  const rows = db.prepare(`SELECT id, role, content FROM chat_messages
    WHERE chat_id=? AND id<=? AND role='user' ORDER BY id`).iterate(chatId, cutoff);
  let answers;
  for (const row of rows) {
    if (row.content?.startsWith('[回答] ')) {
      answers ??= new Map(db.prepare(`SELECT json_extract(e.event,'$.chatMessageId') AS id,
          json_extract(e.event,'$.answer') AS answer
        FROM agent_run_events e JOIN agent_runs r ON r.id=e.run_id
        WHERE r.chat_id=? AND CASE WHEN json_valid(e.event) THEN json_extract(e.event,'$.type') END='answer'`)
        .all(chatId).map(item => [item.id, item.answer]));
      if (!answers.has(row.id)) continue;
      row.content = answers.get(row.id);
      row.inputKind = 'answer';
    }
    yield row;
  }
}

// A run creates its assistant row before accepting answers/steering. Message IDs
// are insertion order, not conversation order. The durable event journal is the
// authority for input ownership (including records written by older versions).
export function readChatRunHistory(db, chatId, { since = 0 } = {}) {
  const rows = db.prepare('SELECT * FROM chat_messages WHERE chat_id = ? AND id > ? ORDER BY id').all(chatId, since);
  const byId = new Map(rows.map(row => [row.id, row]));
  const runs = db.prepare('SELECT id, state, message_id FROM agent_runs WHERE chat_id = ? ORDER BY created_at, id').all(chatId);
  const byRun = new Map(runs.map(run => [run.id, run]));
  for (const run of runs) {
    const assistant = byId.get(run.message_id);
    if (assistant?.role === 'assistant') Object.assign(assistant, { runId: run.id, runState: run.state });
  }
  const consumed = new Set(db.prepare('SELECT i.id FROM agent_run_inputs i JOIN agent_runs r ON r.id=i.run_id WHERE r.chat_id=? AND i.consumed=1').all(chatId).map(row => row.id));
  const events = db.prepare(`SELECT e.run_id, e.event FROM agent_run_events e
    JOIN agent_runs r ON r.id=e.run_id WHERE r.chat_id=?
    AND CASE WHEN json_valid(e.event) THEN json_extract(e.event,'$.type') END IN ('question','answer','input','input_consumed')
    ORDER BY r.created_at,r.id,e.seq`).all(chatId);
  const questions = new Map();
  const inputs = [];
  for (const item of events) {
    let event;
    try { event = JSON.parse(item.event); } catch { continue; }
    if (event.type === 'question') questions.set(`${item.run_id}:${event.questionId}`, event.question);
    if (event.type === 'input_consumed') for (const id of event.inputIds || []) consumed.add(id);
    if (event.type === 'answer' || event.type === 'input') inputs.push({ run: byRun.get(item.run_id), event });
  }
  const preceding = new Map(), following = new Map();
  for (const { run, event } of inputs) {
    const row = byId.get(event.chatMessageId);
    if (!run || row?.role !== 'user') continue;
    const answer = event.type === 'answer';
    const isConsumed = answer || consumed.has(event.inputId);
    Object.assign(row, {
      runId: run.id, runState: run.state, parentMessageId: run.message_id || null,
      inputKind: answer ? 'answer' : 'steering', consumed: isConsumed,
      inputText: String((answer ? event.answer : event.message) ?? ''),
      ...(answer ? { questionId: event.questionId, question: event.question || questions.get(`${run.id}:${event.questionId}`) || '' } : { inputId: event.inputId }),
    });
    // Steering can arrive during history preparation, before the assistant
    // row exists. Always put unconsumed input after that assistant.
    if (byId.get(run.message_id)?.role === 'assistant') {
      const side = isConsumed ? preceding : following;
      if (!side.has(run.message_id)) side.set(run.message_id, new Set());
      side.get(run.message_id).add(row.id);
    }
  }
  const moved = new Set([...preceding.values(), ...following.values()].flatMap(ids => [...ids]));
  const inputsFor = (map, id) => [...(map.get(id) || [])].sort((a, b) => a - b).map(i => byId.get(i));
  return rows.flatMap(row => moved.has(row.id) ? [] : [
    ...inputsFor(preceding, row.id), row, ...inputsFor(following, row.id),
  ]);
}

export function messageRunMetadata(row) {
  const keys = ['runId','runState','parentMessageId','inputKind','consumed','inputText','questionId','question','inputId'];
  return Object.fromEntries(keys.filter(key => row[key] !== undefined).map(key => [key,row[key]]));
}

// Replay only the text and derived metadata. Tool call bodies, timeline steps
// and multimodal payloads must not be carried into subsequent turns.
export function buildHistory(db, chat) {
  const since = chat.summary?.trim() ? chat.summary_msg_id || 0 : 0;
  return readChatRunHistory(db, chat.id, { since }).flatMap(row => {
    if (row.inputKind === 'answer' && row.inputText) {
      return [
        ...(row.question ? [{ id: row.id, role: 'assistant', content: row.question }] : []),
        { id: row.id, role: 'user', content: `[回答] ${row.inputText}`, inputText: row.inputText, inputKind: 'answer', consumed: true,
          parentMessageId: row.parentMessageId },
      ];
    }
    let calls = [];
    try {
      const parsed = JSON.parse(row.tool_calls || '[]');
      if (Array.isArray(parsed)) calls = parsed;
    } catch { /* Legacy tool logs can be incomplete. */ }
    const skillsLoaded = calls.filter(t => t?.name === 'read_skill' && t.input?.name && !t.input.file)
      .map(t => String(t.input.name));
    const incomplete = (row.runState && row.runState !== 'completed') || !String(row.content || '').trim();
    const content = row.role === 'assistant' && row.run_context_summary && incomplete
      ? `【此前未完成轮次的执行步骤摘要，仅供接续，文件状态须重新核对】\n${row.run_context_summary}\n\n${row.content || ''}`.trim()
      : row.content;
    return { id: row.id, role: row.role, content, toolCount: calls.length, skillsLoaded,
      ...(row.inputKind ? { inputKind: row.inputKind, consumed: row.consumed, parentMessageId: row.parentMessageId } : {}) };
  });
}

// A cut must start a full turn and correspond to a contiguous SQLite ID
// prefix. In-run corrections, answers and pending steering can straddle the
// assistant's ID. Leave them with the request they qualify.
export function historyPrefixLength(messages, keepRecentTokens = 0) {
  const prefixMax = [0];
  for (const row of messages) prefixMax.push(Math.max(prefixMax.at(-1), Number(row.id) || 0));
  let firstKept = 0, suffixMin = Infinity, tokens = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    const row = messages[i];
    suffixMin = Math.min(suffixMin, Number(row.id) || Infinity);
    if (keepRecentTokens > 0) {
      const { usedTokens, fixedTokens } = estimateRequestContext({ messages: [{ content: replayedMessageContent(row) }] });
      tokens += usedTokens - fixedTokens;
      if (firstKept && tokens > keepRecentTokens) break;
    }
    if (row.role !== 'user' || row.consumed || messages[i - 1].role !== 'assistant') continue;
    if (prefixMax[i] >= suffixMin) continue;
    if (keepRecentTokens <= 0) return i;
    firstKept = i;
  }
  return firstKept;
}

// Model replay keeps the report and an annotation, while tool payloads stay in the timeline.
export function replayedMessageContent({ role, content, toolCount }) {
  if (role !== 'assistant') return content;
  const text = String(content ?? '');
  return Number(toolCount) > 0
    ? text + `\n\n[系统标注：本条回复撰写时实际执行过 ${toolCount} 次工具调用（读取/编辑等），调用与结果未随历史回放。]`
    : text;
}

export const ROUND_NOTE =
  '【系统便签】历史文件快照仅供定位。使用文件作为依据前核对当前原文，edit_file 的 search 取自当前读取结果。' +
  '读取、修改及编译须有本轮证据。答复先解决用户的问题，核查现稿时直接说明论文内容和判断依据。';
