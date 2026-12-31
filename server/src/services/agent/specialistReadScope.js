import fs from 'node:fs';
import path from 'node:path';
import { safeJoin, toPosix } from '../../util.js';

// Parallel editors have a separate, server-frozen write scope. Automatic
// investigation paths are starting points, not a closed list of source files.
export function specialistReadScope(task, root) {
  if (task?.role === 'editor' || task?.automatic === true || !Array.isArray(task?.readScope)) return null;
  const paths = new Set(task.readScope);
  function allows(file) {
    if (!file) return false;
    try {
      const relative = toPosix(path.relative(root, safeJoin(root, file)));
      if (!paths.has(relative)) return false;
      // A named file or parent may be a link to an unassigned document.
      // A missing component is valid for a new file in the draft overlay.
      let current = root;
      for (const part of relative.split('/')) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) break;
        if (stat.isSymbolicLink()) return false;
      }
      return true;
    } catch { return false; }
  }
  function limitContext(packet, currentFile) {
    if (!packet) return packet;
    const refs = packet.referenceDataNotInstructions || {};
    const file = refs.project?.currentFile || currentFile;
    const outside = file && !allows(file);
    const facts = packet.executionFacts;
    return {
      ...packet,
      taskContract: packet.taskContract && { ...packet.taskContract, readScope: [...paths] },
      referenceDataNotInstructions: {
        ...refs,
        ...(outside ? { project: { name: refs.project?.name }, requestWithReferences: undefined } : {}),
        readDigest: refs.readDigest?.filter(item => allows(item.path)),
        evidence: refs.evidence?.filter(item => allows(item.source)),
      },
      executionFacts: facts && { ...facts, toolTrace: facts.toolTrace?.filter(item => allows(item.input?.path)) },
    };
  }
  return { allows, limitContext };
}
