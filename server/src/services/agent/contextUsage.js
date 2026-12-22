import { createHash } from 'node:crypto';
import { contextModelKey } from './context.js';
import { replayedMessageContent, ROUND_NOTE } from './chatRunHistory.js';
import { inputTokensForUsage } from './modelUsage.js';
import { estimateContextText, estimateRequestContext } from './tokenEstimation.js';

function parseSnapshot(chat) {
  try {
    const value = JSON.parse(chat?.context_usage || 'null');
    if (!value || !Number.isFinite(value.usedTokens) || value.usedTokens < 0
      || !Number.isFinite(value.maxTokens) || value.maxTokens <= 0
      || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0) return null;
    return value;
  } catch { return null; }
}

function publicSnapshot(value) {
  const { runId, usedTokens, maxTokens, modelId, modelKey, updatedAt, estimated, basis, hasSummary } = value;
  const isCompacted = basis === 'compacted' && estimated === true;
  return {
    ...(runId ? { runId } : {}),
    usedTokens: Math.max(1, Math.round(usedTokens)),
    maxTokens,
    modelId,
    modelKey,
    updatedAt,
    estimated: isCompacted,
    basis: isCompacted ? 'compacted' : 'request',
    ...(hasSummary ? { hasSummary: true } : {}),
  };
}

export function readContextUsage(chat, modelConfig, db) {
  let value = parseSnapshot(chat);
  if (value && value.basis === 'compacted' && value.estimated === true) {
    if (!modelConfig || value.modelKey !== contextModelKey(modelConfig)
      || value.maxTokens !== modelConfig.contextLength
      || !Number.isFinite(value.usedTokens) || value.usedTokens <= 0) return null;
    return publicSnapshot(value);
  }
  if (db && modelConfig && value && !value.runId) {
    const recorded = db.prepare(`SELECT json_set(json_extract(e.event, '$.contextUsage'), '$.runId', r.id) AS context_usage
      FROM agent_runs r JOIN agent_run_events e ON e.run_id=r.id AND e.seq=(
        SELECT seq FROM agent_run_events WHERE run_id=r.id AND json_extract(event,'$.type')='context_usage'
          AND json_extract(event,'$.contextUsage.basis')='request' ORDER BY seq DESC LIMIT 1
      )
      WHERE r.chat_id=? AND r.state='completed' AND json_extract(e.event,'$.contextUsage.estimated')=0
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get(chat.id);
    value = parseSnapshot(recorded);
  }
  if (!value || typeof value.runId !== 'string' || !value.runId || value.estimated !== false || value.basis !== 'request'
    || !Number.isSafeInteger(value.usedTokens) || value.usedTokens <= 0
    || !modelConfig || value.modelKey !== contextModelKey(modelConfig)
    || value.maxTokens !== modelConfig.contextLength) return null;
  return publicSnapshot(value);
}

// Called in the transaction that marks the run completed and stores its terminal events.
export function saveContextUsage(db, { id: runId, chatId }, measurement) {
  const chat = db.prepare('SELECT context_usage FROM chats WHERE id=?').get(chatId);
  if (!chat) return null;
  const previous = parseSnapshot(chat);
  const updatedAt = Math.max(Date.now(), (previous?.updatedAt ?? -1) + 1);
  const snapshot = publicSnapshot({ ...measurement, runId, updatedAt });
  db.prepare('UPDATE chats SET context_usage=? WHERE id=?')
    .run(JSON.stringify({ ...snapshot, fixedTokens: measurement.fixedTokens }), chatId);
  return snapshot;
}

// The SDK clones the outgoing messages. Compare their model-facing content,
// including images, so a replaced preview or compacted prefix invalidates calibration.
function requestPrefix(context, length) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([context.systemPrompt ?? '', context.tools ?? []]));
  for (let i = 0; i < length; i++) {
    const m = context.messages[i];
    hash.update(JSON.stringify([m.role, m.toolName, m.toolCallId, m.isError, m.content]));
  }
  return hash.digest('hex');
}

export function createContextUsageTracker(modelConfig) {
  let pending, calibration, normalFixedTokens;
  function getRequestEstimate(context, raw = estimateRequestContext(context).usedTokens) {
    if (!calibration || (context.messages?.length ?? 0) < calibration.length ||
      requestPrefix(context, calibration.length) !== calibration.prefix) return raw;
    return calibration.reported + Math.max(0, raw - calibration.raw);
  }
  return {
    getRequestEstimate,
    onRequestStart({ requestId, owner, phase, context }) {
      if (owner !== 'coordinator' || ['history_compaction', 'run_compaction', 'chat_title'].includes(phase)) return;
      const { usedTokens: raw, fixedTokens } = estimateRequestContext(context);
      const length = context.messages?.length ?? 0;
      if (context.tools?.length) normalFixedTokens = fixedTokens;
      pending = { requestId, length, raw, prefix: requestPrefix(context, length), fixedTokens: normalFixedTokens ?? fixedTokens };
    },
    onRequestSettled({ entry }) {
      if (!pending || entry.requestId !== pending.requestId || entry.usageStatus !== 'reported') return;
      const inputTokens = inputTokensForUsage(entry.usage);
      if (!Number.isSafeInteger(inputTokens) || inputTokens <= 0) return;
      // The provider's input includes cached prefixes, tools and system text.
      // Output/reasoning is billable but is not this request's input context.
      calibration = { ...pending, reported: inputTokens };
    },
    getMeasurement(historySummary) {
      if (!calibration || calibration.requestId !== pending?.requestId) return null;
      return {
        usedTokens: calibration.reported, maxTokens: modelConfig.contextLength,
        modelId: modelConfig.id || '', modelKey: contextModelKey(modelConfig),
        fixedTokens: Math.max(0, calibration.fixedTokens - estimateContextText(historySummary)),
      };
    },
  };
}

// Budget the replay used to decide if automatic history compaction is needed.
export function estimateReplayContextTokens({ chat, messages, estimateFixedTokens }) {
  const previous = parseSnapshot(chat);
  // The account/project system prompt and tool definitions are shared by coordinator models.
  const fixedTokens = Number.isFinite(previous?.fixedTokens) && previous.fixedTokens >= 0
    ? previous.fixedTokens : estimateFixedTokens?.();
  if (!Number.isFinite(fixedTokens)) return null;
  const replay = messages.map(message => ({ content: replayedMessageContent(message) }));
  replay.push({ content: ROUND_NOTE });
  const history = estimateRequestContext({ messages: replay });
  return fixedTokens + estimateContextText(chat.summary) + history.usedTokens - history.fixedTokens;
}
