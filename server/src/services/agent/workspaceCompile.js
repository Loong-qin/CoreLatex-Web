import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const SOURCE_MAX_BYTES = 10 * 1024 * 1024;
const PDF_HEADER = Buffer.from('%PDF-');
const READ_ONLY = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

function workspaceTexPath(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || /[:\x00-\x1f\x7f]/.test(value)) return null;
  const normalized = value.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(part => part && part !== '.');
  if (normalized.startsWith('/') || normalized.endsWith('/') || parts.includes('..')) return null;
  if (parts[0] === '_workspace') parts.shift();
  return /\.tex$/i.test(parts.at(-1) || '') ? ['_workspace', ...parts].join('/') : null;
}

function readWorkspaceSource(projectDir, relative) {
  if (!fs.lstatSync(projectDir).isDirectory()) throw new Error('项目路径必须是实际目录');
  const root = fs.realpathSync(projectDir);
  const parts = relative.split('/');
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    if (!fs.lstatSync(current).isDirectory()) throw new Error('工作区路径必须由实际目录组成');
  }
  const source = path.join(current, parts.at(-1));
  const expected = fs.lstatSync(source);
  if (!expected.isFile()) throw new Error('工作区源文件必须是普通文件');
  if (path.relative(source, fs.realpathSync(source)) !== '') {
    throw new Error('工作区源文件解析到了其他位置');
  }
  const fd = fs.openSync(source, READ_ONLY);
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size > SOURCE_MAX_BYTES) {
      throw new Error('工作区源文件不可用或超过 10 MB');
    }
    const bytes = Buffer.allocUnsafe(actual.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const length = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!length) break;
      offset += length;
    }
    if (offset !== actual.size) throw new Error('工作区源文件读取期间发生变化');
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

export function workspaceSourceMatches(projectDir, relative, sourceHash) {
  if (typeof relative !== 'string' || workspaceTexPath(relative) !== relative ||
      typeof sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(sourceHash)) return false;
  try {
    return createHash('sha256').update(readWorkspaceSource(projectDir, relative)).digest('hex') === sourceHash;
  } catch {
    return false;
  }
}

function hasPdfHeader(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const fd = fs.openSync(file, READ_ONLY);
    try {
      const header = Buffer.alloc(PDF_HEADER.length);
      return fs.fstatSync(fd).isFile() && fs.readSync(fd, header) === header.length && header.equals(PDF_HEADER);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// Use the same queued, quota-accounted preview compiler as projects. The
// isolated preview is reset on each invocation and remains owned by the queue
// while the callback checks its output. Only the frozen main file is attested.
export async function compileWorkspaceTex(value, ctx, { previewCompile, flush, timeoutMs }) {
  const relative = workspaceTexPath(value);
  const failure = (status, code, error, attempted = false) => ({
    ...(relative ? { path: relative } : {}), error,
    workspaceCompileEvidence: { status, attempted, path: relative, code },
  });
  if (!relative) return failure('blocked', 'WORKSPACE_TEX_PATH', 'workspaceTex 必须是工作区内的相对 .tex 文件路径');

  ctx.signal?.throwIfAborted();
  let source;
  try {
    flush();
    source = readWorkspaceSource(ctx.projectDir, relative);
  } catch {
    return failure('blocked', 'WORKSPACE_TEX_INPUT', `无法读取工作区源文件 ${relative}，请选择工作区内可读的普通 .tex 文件`);
  }
  const sourceHash = createHash('sha256').update(source).digest('hex');

  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  let result, pdfVerified = false, sourceUnchanged = false;
  try {
    result = await previewCompile({
      project: { ...ctx.project, main_file: relative }, user: ctx.user, signal,
      fromMainDirectory: true,
      staged: [{ path: relative, after: source.toString('base64'), encoding: 'base64' }],
      afterCompile(compiled) {
        if (compiled.ok !== true) return;
        pdfVerified = hasPdfHeader(compiled.pdfPath);
        try {
          flush();
          sourceUnchanged = workspaceSourceMatches(ctx.projectDir, relative, sourceHash);
        } catch { /* A missing or unreadable source cannot support verification. */ }
      },
    });
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (timeout.aborted) return failure('failed', 'WORKSPACE_COMPILE_TIMEOUT', `工作区文件 ${relative} 编译超时`);
    const blocked = error.code === 'COMPILE_QUOTA_EXHAUSTED' || [403, 503].includes(error.status);
    return failure(blocked ? 'blocked' : 'unavailable', error.code || 'WORKSPACE_COMPILER_UNAVAILABLE',
      `无法编译工作区文件 ${relative}。${error.message}`);
  }
  ctx.signal?.throwIfAborted();
  if (timeout.aborted) return failure('failed', 'WORKSPACE_COMPILE_TIMEOUT', `工作区文件 ${relative} 编译超时`, true);
  if (result.compileEvidence?.status === 'unavailable') {
    return failure('unavailable', 'WORKSPACE_COMPILER_UNAVAILABLE',
      `无法编译工作区文件 ${relative}。${result.compileEvidence.message || '编译器无法启动'}`);
  }
  if (result.ok !== true) {
    const detail = (result.errors || []).slice(0, 3).map(error => error.message).join('\n').slice(0, 1500);
    return failure('failed', 'WORKSPACE_COMPILE_FAILED', `工作区文件 ${relative} 编译失败${detail ? '\n' + detail : ''}`, true);
  }
  if (!pdfVerified) return failure('failed', 'WORKSPACE_PDF_INVALID', `工作区文件 ${relative} 未生成有效的 PDF 文件头`, true);
  if (!sourceUnchanged) return failure('failed', 'WORKSPACE_TEX_CHANGED', `核验时工作区源文件 ${relative} 的版本已改变，请重新编译`, true);

  return {
    path: relative,
    text: `${relative} 已通过工作区编译，隔离预览生成的 PDF 文件头通过校验。`,
    workspaceCompileEvidence: { status: 'succeeded', attempted: true, path: relative, code: 'WORKSPACE_COMPILE_SUCCEEDED', sourceHash },
  };
}
