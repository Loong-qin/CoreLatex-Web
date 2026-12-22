import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { HttpError } from '../util.js';
import { childPathBytes, utf8Name } from './rawPaths.js';

const RAW_PATH_COMMENT = 'CoreLatex raw path v1: ';
const BUFFER_DIRENTS = { encoding: 'buffer', withFileTypes: true };

// Internal relative names use a byte-for-byte Latin-1 representation so that
// Maps and Sets can compare names without decoding or losing their identity.
const asBytes = name => Buffer.from(name, 'latin1');

export function archiveParent(name) {
  const separator = name.lastIndexOf('/');
  return separator === -1 ? '' : name.slice(0, separator);
}

export function archiveFilesystemPath(root, name) {
  if (!name) return root;
  const bytes = asBytes(name);
  const decoded = utf8Name(bytes);
  if (typeof root === 'string' && decoded !== null) return path.join(root, decoded);
  return childPathBytes(root, bytes);
}

export function archivePathLabel(name) {
  return name.split('/').map(part => {
    const bytes = asBytes(part);
    const decoded = utf8Name(bytes);
    if (decoded !== null) return decoded.replaceAll('\\', '\\\\');
    return Array.from(bytes, byte => {
      if (byte === 92) return '\\\\';
      if (byte >= 32 && byte <= 126) return String.fromCharCode(byte);
      return '\\x' + byte.toString(16).padStart(2, '0');
    }).join('');
  }).join('/');
}

function* visibleEntries(root, parent, entries, excludeWorkspace) {
  for (const entry of entries) {
    const segment = entry.name.toString('latin1');
    if (segment.startsWith('.') || (excludeWorkspace && !parent && segment === '_workspace')) continue;
    let type;
    if (entry.isDirectory()) type = 'directory';
    else if (entry.isFile()) type = 'file';
    else if (entry.isSymbolicLink()) type = 'symlink';
    else continue;
    const name = parent ? `${parent}/${segment}` : segment;
    yield { name, source: archiveFilesystemPath(root, segment), type };
  }
}

export function* versionTreeEntries(root, parent = '') {
  for (const entry of visibleEntries(root, parent, fs.readdirSync(root, BUFFER_DIRENTS), false)) {
    if (entry.type === 'symlink') continue;
    yield entry;
    if (entry.type === 'directory') yield* versionTreeEntries(entry.source, entry.name);
  }
}

export async function readExportEntries(root, { includeWorkspace = false } = {}) {
  const files = [];
  const directories = [{ dir: root, parent: '' }];
  while (directories.length) {
    const { dir, parent } = directories.pop();
    const entries = await fs.promises.readdir(dir, BUFFER_DIRENTS);
    for (const entry of visibleEntries(dir, parent, entries, !includeWorkspace)) {
      const stat = await fs.promises.lstat(entry.source);
      const record = { ...entry, mode: stat.mode, date: stat.mtime };
      if (entry.type === 'directory') directories.push({ dir: entry.source, parent: entry.name });
      if (entry.type === 'symlink') {
        const target = await fs.promises.readlink(entry.source, { encoding: 'buffer' });
        const rawParent = Buffer.isBuffer(entry.source);
        const directory = path.dirname(rawParent ? entry.source.toString('latin1') : entry.source);
        const text = rawParent ? target.toString('latin1') : utf8Name(target);
        let relative = text === null ? null : path.relative(directory, path.resolve(directory, text));
        if (relative && rawParent) relative = utf8Name(asBytes(relative));
        if (relative) record.linkname = relative;
        else {
          // The ZIP writer needs a text link target. Preserve an unsupported
          // target's bytes as the entry contents without opening its target.
          record.type = 'file';
          record.contents = target;
        }
      }
      files.push(record);
    }
  }
  return files;
}

function zipComponent(name) {
  const decoded = utf8Name(asBytes(name));
  if (decoded === null || /[<>:"\\|?*\x00-\x1f]|[ .]$/.test(decoded) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(decoded)) return null;
  return decoded;
}

// ZIP's string codec changes some native names. Keep their siblings' ordinary
// names and write portable aliases, with the exact original bytes in comments.
function encodeZipNames(entries) {
  const archiveNames = new Map([['', '']]);
  const siblingsByParent = new Map();
  const siblingsIn = parent => {
    if (!siblingsByParent.has(parent)) siblingsByParent.set(parent, new Set());
    return siblingsByParent.get(parent);
  };
  for (const { name } of entries) {
    const parent = archiveParent(name);
    const native = name.slice(parent.length ? parent.length + 1 : 0);
    const component = zipComponent(native);
    if (component !== null) siblingsIn(parent).add(component.toLowerCase());
  }
  let nextAlias = 0;
  return entries.map(entry => {
    const parent = archiveParent(entry.name);
    const native = entry.name.slice(parent.length ? parent.length + 1 : 0);
    let component = zipComponent(native);
    if (component === null) {
      const suffix = path.posix.extname(native);
      const extension = /^\.[a-z0-9]{1,12}$/i.test(suffix) ? suffix : '';
      const siblings = siblingsIn(parent);
      do { component = 'corelatex-raw-name-' + (++nextAlias) + extension; } while (siblings.has(component.toLowerCase()));
      siblings.add(component.toLowerCase());
    }
    const prefix = archiveNames.get(parent);
    const zipName = prefix ? `${prefix}/${component}` : component;
    if (entry.type === 'directory') archiveNames.set(entry.name, zipName);
    const bytes = asBytes(entry.name);
    const comment = zipName === utf8Name(bytes) ? '' : RAW_PATH_COMMENT + bytes.toString('base64url');
    return { ...entry, zipName, comment };
  });
}

export async function writeProjectZip(entries, output) {
  const records = encodeZipNames(entries);
  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('warning', error => archive.destroy(error));
  const transferred = pipeline(archive, output);
  const stopped = new AbortController();
  const append = async () => {
    for (const record of records) {
      const { zipName, comment, contents, type, mode, date, linkname, source } = record;
      const stream = type === 'file' && contents === undefined ? fs.createReadStream(source, {
        flags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      }) : null;
      try {
        stream?.once('error', error => archive.destroy(error));
        const written = once(archive, 'entry', { signal: stopped.signal });
        archive.append(stream ?? contents ?? Buffer.alloc(0), { name: zipName, comment, type, mode, date, linkname });
        await written;
      } finally { stream?.destroy(); }
    }
    await archive.finalize();
  };
  try {
    await Promise.all([transferred, append()]);
  } catch (error) {
    archive.destroy(error);
    throw error;
  } finally { stopped.abort(); }
}

function invalidPath(entry) {
  return new HttpError(400, `ZIP 包含非法路径: ${entry.path}`);
}

export function decodeZipEntries(zip, { allowHidden = true } = {}) {
  return zip.files.flatMap(entry => {
    const comment = entry.comment?.toString() || '';
    const mapped = comment.startsWith(RAW_PATH_COMMENT);
    const archiveName = (entry.pathBuffer ?? Buffer.from(entry.path)).toString('latin1').replaceAll('\\', '/');
    if (archiveName.startsWith('/') || /^[a-z]:/i.test(archiveName) || archiveName.includes('\0') ||
        archiveName.split('/').includes('..')) throw invalidPath(entry);
    let parts = archiveName.split('/').filter(part => part && part !== '.');
    if (!mapped && !parts.length && entry.type === 'Directory') return [];
    if (mapped) {
      const encoded = comment.slice(RAW_PATH_COMMENT.length);
      const bytes = Buffer.from(encoded, 'base64url');
      if (!encoded || bytes.toString('base64url') !== encoded) throw invalidPath(entry);
      parts = bytes.toString('latin1').split('/');
      if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) throw invalidPath(entry);
    }
    if (!parts.length || (!allowHidden && parts.some(part => part.startsWith('.'))) ||
        (process.platform === 'win32' && parts.some(part => zipComponent(part) === null))) throw invalidPath(entry);
    if (entry.type !== 'File' && entry.type !== 'Directory') throw new HttpError(400, `ZIP 包含不支持的条目: ${entry.path}`);
    return [{ entry, name: parts.join('/'), mapped }];
  });
}

export function validateZipTree(entries) {
  const comparable = process.platform === 'win32'
    ? name => utf8Name(asBytes(name)).toLowerCase()
    : name => name;
  const files = new Set();
  const directories = new Set();
  const conflict = name => new HttpError(400, `ZIP 包含冲突路径: ${archivePathLabel(name)}`);
  for (const { entry, name } of entries) {
    const key = comparable(name);
    if (entry.type === 'File') {
      if (files.has(key) || directories.has(key)) throw conflict(name);
      files.add(key);
    } else {
      if (files.has(key)) throw conflict(name);
      directories.add(key);
    }
    for (let parent = archiveParent(name); parent; parent = archiveParent(parent)) {
      const key = comparable(parent);
      if (files.has(key)) throw conflict(name);
      directories.add(key);
    }
  }
}
