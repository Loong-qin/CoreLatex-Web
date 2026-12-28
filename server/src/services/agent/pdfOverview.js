import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { crc32, deflate } from 'node:zlib';
import { promisify } from 'node:util';
import { runProcess } from '../process.js';

const compress = promisify(deflate);
const GAP = 12, LABEL = 24;
const MAX_SHEETS = 3;
const MAX_BASE64 = 2 * 1024 * 1024;

// Poppler can produce bounded, uncompressed grayscale tiles in one pass.
// Use the same isolated PDF directory and executable as single-page preview.
function readTile(file, side, page) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > side * side + 128) throw new Error('缩略图大小异常');
  const bytes = fs.readFileSync(file);
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\r?\n/.exec(bytes.toString('latin1', 0, 128));
  if (!header) throw new Error('缩略图格式异常');
  const width = Number(header[1]), height = Number(header[2]);
  const pixels = bytes.subarray(header[0].length);
  if (!width || !height || width > side || height > side || pixels.length !== width * height)
    throw new Error('缩略图尺寸或数据异常');

  // Ignore the outer margins and running heads/folios. This is a hint for
  // closer inspection, never a layout verdict or permission to edit prose.
  let gap = 0, longest = 0;
  const x0 = Math.floor(width * 0.06), y0 = Math.floor(height * 0.1);
  for (let y = y0; y < height - y0; y++) {
    let ink = 0;
    for (let x = x0; x < width - x0; x++) if (pixels[y * width + x] < 224) ink++;
    gap = ink < Math.max(2, width * 0.012) ? gap + 1 : 0;
    longest = Math.max(longest, gap);
  }
  return { page, width, height, pixels, sparse: longest >= height * 0.3 };
}

// Fixed 3x5 digits keep physical PDF numbers outside the page, even when
// the author has suppressed or restarted numbering. No system fonts needed.
const DIGITS = ['75557', '26227', '71747', '71717', '55711', '74717', '74757', '71111', '75757', '75717'];
function label(scan, stride, center, top, page) {
  const digits = String(page);
  let left = center - Math.floor((digits.length * 12 - 3) / 2);
  for (const digit of digits) {
    for (let y = 0; y < 15; y++) {
      const bits = Number(DIGITS[digit][Math.floor(y / 3)]);
      for (let x = 0; x < 9; x++) {
        if (bits & (4 >> Math.floor(x / 3))) scan[(top + y) * stride + 1 + left + x] = 48;
      }
    }
    left += 12;
  }
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

async function assemble(tiles) {
  const w = Math.max(...tiles.map(t => t.width), 96), h = Math.max(...tiles.map(t => t.height));
  // Avoid a nearly empty last row (e.g. 16 portrait pages fit a 4×4 grid).
  let columns = 1, score = Infinity;
  for (let c = 1; c <= tiles.length; c++) {
    const r = Math.ceil(tiles.length / c);
    const aspect = c * (w + GAP) / (r * (h + LABEL + GAP));
    const cost = Math.abs(Math.log(aspect)) + 2 * (c * r / tiles.length - 1);
    if (cost < score) { score = cost; columns = c; }
  }
  const rows = Math.ceil(tiles.length / columns);
  const width = columns * (w + GAP) + GAP, height = rows * (h + LABEL + GAP) + GAP;
  const stride = width + 1; // PNG filter byte 0 precedes each scanline.
  const scan = Buffer.alloc(stride * height, 222);
  for (let y = 0; y < height; y++) scan[y * stride] = 0;
  for (const [i, tile] of tiles.entries()) {
    const left = GAP + (i % columns) * (w + GAP);
    const top = GAP + Math.floor(i / columns) * (h + LABEL + GAP);
    const x0 = left + Math.floor((w - tile.width) / 2);
    const y0 = top + Math.floor((h - tile.height) / 2);
    for (let y = 0; y < tile.height; y++) {
      const offset = (y0 + y) * stride + 1 + x0;
      // Quantize antialiased text to keep several sheets within the payload budget.
      for (let x = 0; x < tile.width; x++) scan[offset + x] = (tile.pixels[y * tile.width + x] >> 4) * 17;
    }
    label(scan, stride, left + Math.floor(w / 2), top + h + 6, tile.page);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // grayscale
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', await compress(scan)), pngChunk('IEND', Buffer.alloc(0))]);
  return { kind: 'overview', firstPage: tiles[0].page, lastPage: tiles.at(-1).page, columns, rows,
    sparsePages: tiles.filter(t => t.sparse).map(t => t.page), mediaType: 'image/png', imageBase64: png.toString('base64') };
}

export async function renderSheet(pdfPath, first, last, signal) {
  const dir = path.dirname(pdfPath);
  const name = 'agent-sheet-' + randomUUID();
  const count = last - first + 1;
  if (!Number.isSafeInteger(first) || first < 1 || !Number.isSafeInteger(last) || count < 1 || count > 32)
    throw new Error('拼图页码范围无效');
  const side = Math.min(560, Math.floor(1440 / Math.sqrt(count)));
  const outputs = () => fs.readdirSync(dir).filter(f => f.startsWith(name + '-') && f.endsWith('.pgm'));
  try {
    const render = await runProcess('pdftoppm', ['-gray', '-scale-to', String(side), '-f', String(first),
      '-l', String(last), pdfPath, path.join(dir, name)], { signal, sourceDir: dir, outputDir: dir, timeoutMs: 60_000 });
    if (render.exitCode !== 0) throw new Error(render.timedOut ? '渲染超时' : '渲染失败，退出码 ' + render.exitCode);
    const files = new Map(outputs().map(f => [Number(f.slice(name.length + 1, -4)), f]));
    const tiles = [];
    for (let page = first; page <= last; page++) {
      signal?.throwIfAborted();
      if (!files.has(page)) throw new Error('缺少第 ' + page + ' 页的缩略图');
      tiles.push(readTile(path.join(dir, files.get(page)), side, page));
    }
    return await assemble(tiles);
  } finally {
    for (const file of outputs()) fs.rmSync(path.join(dir, file), { force: true });
  }
}

export async function previewOverview({ pdfPath, totalPages, firstPage, pagesPerSheet, signal, pageImages, remember }) {
  const images = [];
  let renderedFromCache = true, bytes = 0, lastPage = firstPage - 1, failure = '';
  while (lastPage < totalPages && images.length < MAX_SHEETS) {
    signal?.throwIfAborted();
    const first = lastPage + 1, last = Math.min(totalPages, lastPage + pagesPerSheet);
    const key = 'overview:' + first + '-' + last;
    let image = pageImages.get(key);
    if (!image) {
      try {
        renderedFromCache = false;
        image = await renderSheet(pdfPath, first, last, signal);
        signal?.throwIfAborted();
        remember(key, image);
      } catch (error) {
        signal?.throwIfAborted();
        failure = '第 ' + first + '–' + last + ' 页拼图未生成（' + (error.code === 'ENOENT' ? '请检查 Poppler' : error.message) + '）。';
        break;
      }
    }
    if (bytes + image.imageBase64.length > MAX_BASE64) {
      if (!images.length) failure = '拼图超过单次图像上限，请减少每张拼图的页数后重试。';
      break;
    }
    bytes += image.imageBase64.length;
    images.push({ ...image, sparsePages: [...image.sparsePages] });
    lastPage = last;
  }
  const complete = firstPage === 1 && lastPage === totalPages;
  const nextPage = lastPage < totalPages && !failure ? lastPage + 1 : null;
  const notice = failure || (nextPage
    ? '第 ' + nextPage + '–' + totalPages + ' 页尚未包含在本次拼图中。'
    : firstPage > 1 ? '本次拼图从第 ' + firstPage + ' 页开始，前面的页面须另有核验依据。' : '');
  const overview = { ...(images.length ? { firstPage, lastPage } : {}), complete, sheets: images.length,
    sparsePages: images.flatMap(image => image.sparsePages), notice, ...(nextPage ? { nextPage } : {}), ...(failure ? { failed: true } : {}) };
  return { images, renderedFromCache, overview };
}
