import path from 'node:path';
import { createHash } from 'node:crypto';

const previewTypes = new Map(Object.entries({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.pdf': 'application/pdf',
  '.eps': 'application/postscript', '.ps': 'application/postscript',
  '.pbm': 'image/x-portable-bitmap', '.pgm': 'image/x-portable-graymap',
  '.ppm': 'image/x-portable-pixmap', '.pnm': 'image/x-portable-anymap',
  '.xbm': 'image/x-xbitmap', '.xpm': 'image/x-xpixmap',
  '.svgz': 'image/svg+xml', '.emf': 'image/emf', '.wmf': 'image/wmf',
}));

export function previewMimeType(filePath) {
  return previewTypes.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream';
}

export function isReviewAssetPath(filePath) {
  return previewTypes.has(path.extname(filePath).toLowerCase());
}

// SVGs can arrive via a text tool. Classification must not depend on which
// tool wrote the proposal, or confuse a zero-byte original with a missing one.
export function fileReviewKind({ path: filePath, before, after, encoding }) {
  if (after === null) return 'delete';
  if (encoding !== 'base64' && !isReviewAssetPath(filePath)) return null;
  return before == null ? 'add' : 'replace';
}

export function rowReviewKind(row) {
  return fileReviewKind({ path: row.file_path, before: row.before_content,
    after: row.after_content, encoding: row.content_encoding });
}

export function fileReviewFields(row) {
  const fileReview = rowReviewKind(row);
  if (!fileReview) return {};
  const binary = row.content_encoding === 'base64' || isReviewAssetPath(row.file_path);
  return {
    fileReview, binary, ...(fileReview === 'delete' && { deletion: true }),
    beforeBytes: Buffer.byteLength(row.before_content ?? '', row.content_encoding),
    afterBytes: Buffer.byteLength(row.after_content ?? '', row.content_encoding),
  };
}

// Bind the decision and both preview URLs to the same immutable pair. Neither
// side is loaded from the working tree or the mutable workspace at display time.
export function fileReviewHash(cs, row) {
  const hash = createHash('sha256').update(JSON.stringify([
    cs.project_id, cs.id, cs.proposal_revision, row.id, row.file_path, row.applied,
    row.content_encoding, row.before_content?.length ?? null, row.after_content?.length ?? null,
  ]));
  return hash.update(row.before_content ?? '').update(row.after_content ?? '').digest('hex');
}
