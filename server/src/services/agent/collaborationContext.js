import { createHash } from 'node:crypto';
import { extractTextContent, selectUserRequirements, stripContextWrappers } from './chatRunHistory.js';

export const fingerprint = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

const MAX_SUMMARY_CHARS = 4000;

/** Only successful, actually returned windows are evidence. A whole-file hash
 * does not expand a paginated read into full-file coverage. */
export function createEvidenceRecord({ source, contentHash, content, startLine = 1, endLine, truncated = false, snapshotId, purpose = 'context', capturedAt = Date.now() }) {
  if (!source || typeof content !== 'string' || !contentHash) return null;
  return { evidenceId: fingerprint([source, contentHash, startLine, endLine, content]), source, contentHash,
    startLine, endLine: endLine ?? startLine + content.split('\n').length - 1, content, truncated: !!truncated, snapshotId, purpose, capturedAt };
}

export function buildContextPacket({ task, userRequest = '', messages = [], userHistory = '', historySummary = '', projectMemory = '',
  goalVersion = 0, snapshotId, reads = new Map(), evidence = [], toolTrace = [], preferences = {}, project = {}, getHash }) {
  const scope = task?.readScope || task?.scope?.map(item => typeof item === 'string' ? item : item.path) || [];
  // The active request can have answers and steering appended after a selection
  // or upload. Strip the wrappers only from the original turn, never its updates.
  const last = messages.at(-1);
  const original = last?.role === 'user' ? extractTextContent(last.content) : '';
  const active = original && (original === userRequest || userRequest.startsWith(original + '\n\n'));
  const goal = active ? stripContextWrappers(original) : userRequest;
  const earlier = userHistory ? JSON.parse(userHistory).map((content, i) => ({ role: 'user', id: `compacted-${i}`, content })) : [];
  const constraints = selectUserRequirements([...earlier, ...(active ? messages.slice(0, -1) : messages)]);
  let remaining = 24000;
  const selected = evidence.filter(item => item && (!scope.length || scope.includes(item.source)) && reads.get(item.source) === item.contentHash &&
    (!getHash || getHash(item.source) === item.contentHash)).flatMap(item => {
      if (!remaining) return [];
      const content = item.content.slice(0, Math.min(8000, remaining)); remaining -= content.length;
      return [createEvidenceRecord({ ...item, content, endLine: item.startLine + content.split('\n').length - 1,
        truncated: item.truncated || content.length < item.content.length })];
    });
  const compactSummary = String(historySummary || '').trim().slice(0, MAX_SUMMARY_CHARS);
  // buildProjectMemoryPrompt has already budgeted whole entries, including pins.
  // A second character cut here can change the meaning of a constraint.
  const compactMemory = String(projectMemory || '').trim();
  return {
    version: 2,
    taskContract: {
      userGoal: active ? goal + userRequest.slice(original.length) : goal,
      objective: task?.task || task?.objective || '',
      goalVersion,
      priorUserRequirements: constraints,
      readScope: scope,
      writeScope: task?.role === 'editor' ? task.scope || [] : [],
      preferences,
    },
    referenceDataNotInstructions: {
      project,
      snapshotId,
      ...(active && goal !== original.trim() ? { requestWithReferences: original } : {}),
      ...(compactSummary ? { historySummary: compactSummary } : {}),
      ...(compactMemory ? { projectMemory: compactMemory } : {}),
      evidence: structuredClone(selected),
      readDigest: [...reads].map(([path, contentHash]) => ({ path, contentHash })),
    },
    executionFacts: toolTrace.slice(-20).map(call => ({ toolCallId: call.toolCallId, name: call.name,
      status: call.status, input: call.input, summary: call.display?.summary })),
  };
}
