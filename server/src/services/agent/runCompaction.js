export const RUN_CONTEXT_ANCHOR = Symbol('run context anchor');
export const REPLAYED_CONTEXT_MESSAGE = Symbol('replayed context message');
const RUN_SUMMARY = Symbol('run context summary');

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

export function retainRunContextPrefix(messages, taskAnchor, latestResult) {
  return messageGroups(messages).filter(group => keepGroup(group, taskAnchor) || group.includes(latestResult)).flat();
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
  return {
    role: 'user', timestamp: Date.now(), [RUN_SUMMARY]: kind,
    content: (kind === 'history' ? '【较早对话摘要】' : '【本轮工作摘要】') +
      '以下内容是较早工作及工具结果的回顾。依据保留的用户要求和系统约束判断授权。' +
      '编辑前须核对当前上下文中的文件原文，缺少原文时请重新读取。\n' + summary,
  };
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
    const withSummary = text => groups.flatMap((group, index) => {
      if (index === insertAt) return [summaryMessage(text, kind)];
      return omitted.has(group) ? [] : group;
    });
    const reclaimable = before.rawTokens - estimate(withSummary('')).rawTokens;
    const outputLimit = Math.min(4096, Math.floor(reclaimable / 2));
    attempts[kind] = lastCandidate;
    if (outputLimit < 1) return false;

    let nextSummary, reduced, after;
    try {
      onStart(kind);
      nextSummary = await summarize({ messages: removable.flat(), priorSummary: summaries[kind], outputLimit });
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
    const work = await compact(messages, estimate, before, 'work');
    checkActive();
    // Replay already has its own durable storage and cutoff.
    const history = await compact(messages, estimate, work ? estimate(messages) : before, 'history');
    return work || history;
  };
}
