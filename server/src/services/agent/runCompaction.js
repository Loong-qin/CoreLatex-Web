import { replayedMessageContent, selectUserHistory, userHistoryBudget } from './chatRunHistory.js';
import { estimateRequestContext } from './tokenEstimation.js';

export const RUN_CONTEXT_ANCHOR = Symbol('run context anchor');
export const REPLAYED_CONTEXT_MESSAGE = Symbol('replayed context message');
const RUN_SUMMARY = Symbol('run context summary');

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function replayAssistant(text, model = 'summary') {
  return { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions',
    provider: 'corelatex-history', model, usage: ZERO_USAGE, stopReason: 'stop' };
}

// Keep quotations separate from model-written summaries. A summary must
// never become part of the system prompt, nor be selected as a user goal.
export function historyPrelude({ historySummary, userHistory }) {
  if (!historySummary && !userHistory) return [];
  const intro = {
    role: 'user', [RUN_CONTEXT_ANCHOR]: 'history', [REPLAYED_CONTEXT_MESSAGE]: 'reference',
    content: '【较早对话，仅供接续】' + (userHistory
      ? '用户原话摘录按时间排列。仅延续仍适用的约定，以后续更正为准。\n' + userHistory
      : '下方是模型整理的历史摘要。'),
  };
  if (!historySummary) return [intro];
  return [intro, { role: 'assistant', [REPLAYED_CONTEXT_MESSAGE]: 'summary',
    content: '【历史对话摘要】\n' + historySummary }];
}

export function historyReplayTokens({ historySummary, userHistory, messages }) {
  const replay = historyPrelude({ historySummary, userHistory });
  for (const message of messages) replay.push({ content: replayedMessageContent(message) });
  const { usedTokens, fixedTokens } = estimateRequestContext({ messages: replay });
  return usedTokens - fixedTokens;
}

function replayEvidence(messages, maxTokens) {
  // Only include actual earlier user turns. Workflow notices and tool
  // results are not author instructions, even when sent with role=user.
  const rows = messages.filter(m => m[REPLAYED_CONTEXT_MESSAGE] === true && m.role === 'user' && !m[RUN_CONTEXT_ANCHOR]);
  return rows.length ? historyPrelude({ userHistory: selectUserHistory(rows, { maxTokens }) }) : [];
}

function messageGroups(messages) {
  const groups = [];
  for (const message of messages) {
    const previous = groups.at(-1);
    if (message.role === 'toolResult' && previous?.[0].role === 'assistant') {
      previous.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

function keepGroup(group, taskAnchor) {
  return group.some(message => message === taskAnchor || message[RUN_CONTEXT_ANCHOR] || message[RUN_SUMMARY] ||
    (message.role === 'toolResult' && message.toolName === 'ask_user'));
}

// Providers can reject a request despite a lower local estimate. Cut only
// between whole exchanges. There may be a long sequence of tool batches
// after the last user message, with no user boundary to cut at.
export function retainContextForRetry(messages, taskAnchor) {
  const groups = messageGroups(messages);
  const latest = groups.findLastIndex(group => group.some(m => m.role === 'toolResult'));
  const boundary = Math.floor(groups.length / 2);
  const kept = [];
  const removed = [];
  for (const [index, group] of groups.entries()) {
    if (index >= boundary || index === latest || keepGroup(group, taskAnchor)) kept.push(...group);
    else removed.push(...group);
  }
  const before = kept.findIndex(m => m[RUN_CONTEXT_ANCHOR] !== 'history');
  kept.splice(before < 0 ? kept.length : before, 0, ...replayEvidence(removed));
  return kept;
}

export function condenseToolResult(message, head, tail) {
  if (message.role !== 'toolResult' || message.toolName === 'ask_user' || !Array.isArray(message.content)) return message;
  const text = message.content.filter(part => part?.type === 'text').map(part => part.text).join('\n');
  if (text.length <= head + tail + 60) return message;
  const start = text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '');
  const end = text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
  const shorter = `${start}\n…[工具结果已缩写:原文 ${text.length} 字符,中段省略;需要完整内容请重新调用工具]…\n${end}`;
  return { ...message, content: [{ type: 'text', text: shorter }, ...message.content.filter(part => part?.type !== 'text')] };
}

export function shortenOversizedToolResults(messages, hardInputBudget, usage, estimate) {
  const calibrationMargin = Math.max(0, usage.usedTokens - usage.rawTokens);
  let best = null, bestTokens = usage.usedTokens, bestRawTokens = usage.rawTokens;
  const tryCandidate = (shortened) => {
    const shortenedUsage = estimate(shortened);
    const tokens = Math.max(shortenedUsage.usedTokens, shortenedUsage.rawTokens + calibrationMargin);
    if (tokens < bestTokens && shortenedUsage.rawTokens < bestRawTokens) {
      best = shortened;
      bestTokens = tokens;
      bestRawTokens = shortenedUsage.rawTokens;
    }
    return tokens <= hardInputBudget;
  };

  // Stage 1: condense older tool results first so the latest tool batch (e.g. a
  // fresh full read_file) stays verbatim with its read permissions intact
  // whenever shrinking older results already fits inside hardInputBudget.
  let lastBatchStart = messages.length;
  const lastResultIdx = messages.findLastIndex(message => message?.role === 'toolResult');
  if (lastResultIdx >= 0) {
    let start = lastResultIdx;
    while (start > 0 && messages[start - 1]?.role === 'toolResult') start--;
    if (start > 0 && messages[start - 1]?.role === 'assistant') start--;
    lastBatchStart = start;
  }
  const hasOlderResults = lastBatchStart > 0 && messages.slice(0, lastBatchStart).some(message => message?.role === 'toolResult' && message.toolName !== 'ask_user');
  if (hasOlderResults) {
    for (const [head, tail] of [[4000, 1000], [400, 200]]) {
      const olderOnly = messages.map((message, index) => (index < lastBatchStart ? condenseToolResult(message, head, tail) : message));
      if (tryCandidate(olderOnly)) return best;
    }
  }

  // Stage 2: if the latest tool batch itself still pushes the request past
  // hardInputBudget, condense all tool results (including the latest batch).
  for (const [head, tail] of [[4000, 1000], [400, 200]]) {
    const shortened = messages.map(message => condenseToolResult(message, head, tail));
    if (tryCandidate(shortened)) break;
  }
  return best;
}

function summaryMessage(summary, kind) {
  const title = kind === 'history' ? '【较早对话摘要】' : '【本轮工作摘要】';
  return { ...replayAssistant(title + '\n' + summary), timestamp: Date.now(), [RUN_SUMMARY]: kind };
}

export function createRunContextCompactor({ inputBudget, summarize, checkActive, save, onStart, onCompacted, onFailure }) {
  const summaries = { work: '', history: '' };
  const attempts = { work: null, history: null };
  const failures = { work: 0, history: 0 };
  async function compact(messages, estimate, before, kind) {
    if (before.usedTokens < inputBudget || failures[kind] >= 3) return false;

    const groups = messageGroups(messages);
    // Keep the most recent complete tool batch and everything after it.
    const lastToolBatch = groups.findLastIndex(group => group.some(message => message.role === 'toolResult'));
    const recent = lastToolBatch >= 0 ? lastToolBatch : groups.length - 1;
    const replayed = kind === 'history';
    const removable = groups.slice(0, recent).filter(group => !keepGroup(group) &&
      Boolean(group[0][REPLAYED_CONTEXT_MESSAGE]) === replayed);
    const lastCandidate = removable.at(-1)?.at(-1);
    if (!lastCandidate || lastCandidate === attempts[kind]) return false;

    const omitted = new Set(removable);
    const priorPosition = groups.findIndex(group => group[0][RUN_SUMMARY] === kind);
    const insertAt = priorPosition >= 0 ? priorPosition : groups.indexOf(removable[0]);
    const source = removable.flat();
    const retained = replayed ? replayEvidence(source, userHistoryBudget(inputBudget)) : [];
    if (insertAt === 0 && !retained.length) {
      retained.push({ role: 'user', timestamp: 0, [RUN_CONTEXT_ANCHOR]: 'history', content: '【较早对话，仅供接续】' });
    }
    const withSummary = text => groups.flatMap((group, index) => {
      if (index === insertAt) return [...retained, summaryMessage(text, kind)];
      return omitted.has(group) ? [] : group;
    });
    const reclaimable = before.rawTokens - estimate(withSummary('')).rawTokens;
    const outputLimit = Math.min(4096, Math.floor(reclaimable / 2));
    attempts[kind] = lastCandidate;
    if (outputLimit < 1) return false;

    let nextSummary, reduced, after;
    try {
      onStart(kind);
      nextSummary = await summarize({ messages: source, priorSummary: summaries[kind], outputLimit });
      checkActive();
      if (!nextSummary?.trim()) throw new Error('工作上下文摘要为空');
      reduced = withSummary(nextSummary);
      after = estimate(reduced);
      if (after.rawTokens >= before.rawTokens || after.usedTokens >= before.usedTokens) {
        throw new Error('工作上下文摘要未能缩小请求');
      }
      if (!replayed) save(nextSummary);
    } catch (error) {
      checkActive();
      failures[kind]++;
      onFailure(error);
      return true;
    }

    summaries[kind] = nextSummary;
    failures[kind] = 0;
    // Pi continues to append future assistant and tool messages to this array.
    messages.length = 0;
    for (const message of reduced) messages.push(message);
    onCompacted(messages, kind, { beforeTokens: before.usedTokens, afterTokens: after.usedTokens });
    return true;
  }

  return async function compactBeforeRequest(messages, estimate, before) {
    checkActive();
    // Prefer compressing older replay over the live investigation. Preserve
    // the latest complete call/result batch and all author replies.
    const history = await compact(messages, estimate, before, 'history');
    checkActive();
    const work = await compact(messages, estimate, history ? estimate(messages) : before, 'work');
    return work || history;
  };
}
