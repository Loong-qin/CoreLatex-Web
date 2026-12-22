import { isUtf8 } from 'node:buffer';
import path from 'node:path';

const separator = Buffer.from(path.sep);

// The name comes from a directory entry. Keep its bytes all the way to fs.
export function childPathBytes(parent, name) {
  return Buffer.concat([Buffer.isBuffer(parent) ? parent : Buffer.from(parent), separator, name]);
}

// Only expose a directory name as a string when it addresses the same entry.
export function utf8Name(bytes) {
  return isUtf8(bytes) ? bytes.toString('utf8') : null;
}
