import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, inflateSync } from 'node:zlib';

const poppler = spawnSync('pdftoppm', ['-v'], { windowsHide: true });
const render = { skip: poppler.error?.code === 'ENOENT' && 'pdftoppm is not installed' };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-pdf-preview-'));
const pdfPath = path.join(root, 'mixed pages.pdf');
const previousData = process.env.CORELATEX_DATA_DIR;
let previewOverview, renderSheet;

// Alternating portrait/landscape sheets get progressively lighter. Page 3
// has ink only at the top, and page 11 is blank. No fonts or TeX required.
function samplePdf() {
  const pages = Array.from({ length: 11 }, (_, i) => i + 1);
  const kids = pages.map(p => (2 * p + 1) + ' 0 R').join(' ');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [' + kids + '] /Count 11 >>'];
  for (const p of pages) {
    const [w, h] = p % 2 ? [100, 200] : [200, 100];
    const gray = (p * 0.08).toFixed(2);
    const paint = p === 11 ? '' : gray + ' g 0 ' + (p === 3 ? '160 100 40' : '0 ' + w + ' ' + h) + ' re f\n';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + w + ' ' + h +
      '] /Resources << >> /Contents ' + (2 * p + 2) + ' 0 R >>',
      '<< /Length ' + paint.length + ' >>\nstream\n' + paint + 'endstream');
  }
  let pdf = '%PDF-1.4\n', xref = '0000000000 65535 f \n';
  for (const [i, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const size = objects.length + 1;
  return pdf + 'xref\n0 ' + size + '\n' + xref + 'trailer\n<< /Size ' + size +
    ' /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n';
}

before(async () => {
  process.env.CORELATEX_DATA_DIR = path.join(root, 'data');
  ({ previewOverview, renderSheet } = await import('../src/services/agent/pdfOverview.js'));
  fs.writeFileSync(pdfPath, samplePdf(), 'ascii');
  fs.writeFileSync(path.join(root, 'agent-sheet-unrelated-01.pgm'), 'unrelated');
});

after(() => {
  if (previousData === undefined) delete process.env.CORELATEX_DATA_DIR;
  else process.env.CORELATEX_DATA_DIR = previousData;
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^corelatex-pdf-preview-/);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function checkCleanup() {
  const files = fs.readdirSync(root, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
  assert.deepEqual(files.sort(), ['agent-sheet-unrelated-01.pgm', path.basename(pdfPath)]);
  assert.equal(fs.readFileSync(pdfPath, 'ascii'), samplePdf());
}

test('compare column bottoms independently of full-width tables, folios and rules', async () => {
  const { inspectWhitespace, columnGapHint } = await import('../src/services/agent/pdfOverview.js');
  const w = 300, h = 400;
  function paper(left, right, single = false, splitFooter = false) {
    const pixels = Buffer.alloc(w * h, 255);
    const ink = (y, from, to) => pixels.fill(30, y * w + from, y * w + to);
    for (let y = 35; y < 125; y += 8) ink(y, 25, 275);
    for (let y = 130; y < 372; y += 8) {
      for (let dy = 0; dy < 3; dy++) {
        if (y <= left) ink(y + dy, 26, single ? 174 : 145);
        if (y <= right) ink(y + dy, 155, 274);
      }
    }
    if (splitFooter) {
      ink(367, 25, 145);
      ink(367, 155, 275);
    } else ink(373, 25, 275);
    ink(374, 26, 73);
    ink(374, 230, 274);
    ink(392, 130, 169);
    return inspectWhitespace(pixels, w, h, 11);
  }
  assert.deepEqual(paper(362, 322), { sparse: true, columnGap: { page: 11, side: 'right', percent: 10 } });
  assert.match(columnGapHint([paper(322, 362).columnGap]), /第 11 页左栏.*10%/);
  assert.deepEqual(paper(362, 322, false, true), paper(362, 322), 'split rules and raised footer text');
  assert.equal(paper(362, 362, false, true).sparse, false);
  assert.equal(paper(354, 362).sparse, false);
  assert.equal(paper(362, 322, true).columnGap, undefined, 'no central gutter');
  assert.equal(paper(282, 282).sparse, true, 'both columns ended early');
  assert.equal(columnGapHint([]), '');
});

function fixture(pagesPerSheet, totalPages = 11) {
  const pageImages = new Map();
  return { pdfPath, totalPages, firstPage: 1, pagesPerSheet, pageImages, remember: (key, image) => pageImages.set(key, image) };
}

// Read the actual unfiltered, 8-bit grayscale PNG, independently of its
// declared page range. Sample relative cell coordinates for any grid shape.
function readSheet({ imageBase64, columns, rows }) {
  const png = Buffer.from(imageBase64, 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([...png.subarray(24, 29)], [8, 0, 0, 0, 0]);
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const data = [];
  for (let pos = 8; pos < png.length;) {
    const end = pos + 8 + png.readUInt32BE(pos);
    assert.equal(crc32(png.subarray(pos + 4, end)), png.readUInt32BE(end));
    if (png.toString('ascii', pos + 4, pos + 8) === 'IDAT') data.push(png.subarray(pos + 8, end));
    pos = end + 4;
  }
  const scan = inflateSync(Buffer.concat(data)), stride = width + 1;
  assert.equal(scan.length, height * stride);
  for (let y = 0; y < height; y++) assert.equal(scan[y * stride], 0);
  return (page, x = 0.5, y = 0.5) => {
    const col = (page - 1) % columns, row = Math.floor((page - 1) / columns);
    return scan[Math.floor((row + y) * height / rows) * stride + 1 + Math.floor((col + x) * width / columns)];
  };
}

test('one overview preserves physical order, mixed aspect ratios and sparse page numbers', render, async () => {
  const { overview, images } = await previewOverview(fixture(16));
  assert.equal(overview.complete, true, overview.notice);
  assert.deepEqual(overview.sparsePages, [3, 11]);
  assert.equal(images.length, 1);
  const [sheet] = images;
  assert.equal(sheet.kind, 'overview');
  assert.equal(sheet.mediaType, 'image/png');
  assert.deepEqual([sheet.firstPage, sheet.lastPage], [1, 11]);
  assert.ok(sheet.columns > 0 && sheet.rows === Math.ceil(11 / sheet.columns));
  const pixel = readSheet(sheet);
  let previous = 0;
  for (let page = 1; page <= 10; page++) {
    const tone = pixel(page, 0.5, page === 3 ? 0.15 : 0.5);
    assert.ok(tone > previous && tone < 220, 'unexpected tile at page ' + page);
    previous = tone;
  }
  assert.equal(pixel(3), 255);
  assert.equal(pixel(11), 255);
  assert.ok(pixel(1, 0.15, 0.5) > pixel(1, 0.5, 0.15), 'portrait tile has side gutters');
  assert.ok(pixel(2, 0.15, 0.5) < pixel(2, 0.5, 0.15), 'landscape tile has top and bottom gutters');
  checkCleanup();
});

test('continue after three sheets, reusing only cached ranges and isolating their metadata', render, async () => {
  const options = fixture(3);
  const first = await previewOverview(options);
  assert.equal(first.renderedFromCache, false);
  assert.deepEqual(first.images.map(i => [i.firstPage, i.lastPage]), [[1, 3], [4, 6], [7, 9]]);
  assert.equal(first.overview.complete, false);
  assert.deepEqual(first.overview.sparsePages, [3]);
  assert.equal(first.overview.nextPage, 10);
  assert.match(first.overview.notice, /10.*11/);
  first.images[0].sparsePages.push(999);
  const repeat = await previewOverview(options);
  assert.equal(repeat.renderedFromCache, true);
  assert.deepEqual(repeat.images[0].sparsePages, [3]);
  assert.deepEqual(repeat.images.map(i => i.imageBase64), first.images.map(i => i.imageBase64));
  const rest = await previewOverview({ ...options, firstPage: first.overview.nextPage });
  assert.equal(rest.overview.nextPage, undefined);
  assert.deepEqual(rest.images.map(i => [i.firstPage, i.lastPage]), [[10, 11]]);
  assert.deepEqual(rest.overview.sparsePages, [11]);
  assert.equal(rest.overview.complete, false, 'the final batch alone cannot certify the whole document');
  const regrouped = await previewOverview({ ...options, pagesPerSheet: 6 });
  assert.equal(regrouped.renderedFromCache, false);
  assert.deepEqual(regrouped.images.map(i => [i.firstPage, i.lastPage]), [[1, 6], [7, 11]]);
  assert.equal(regrouped.overview.complete, true);
  assert.deepEqual(regrouped.overview.sparsePages, [3, 11]);
  checkCleanup();
});

test('the payload budget never counts a cached sheet that was left out of the response', async () => {
  const options = fixture(4, 8);
  const imageBase64 = 'A'.repeat(1200 * 1024);
  for (const firstPage of [1, 5]) {
    const lastPage = firstPage + 3;
    options.pageImages.set('overview:' + firstPage + '-' + lastPage, {
      firstPage, lastPage, sparsePages: [lastPage], imageBase64,
    });
  }
  const batch = await previewOverview(options);
  assert.equal(batch.renderedFromCache, true);
  assert.equal(batch.overview.complete, false);
  assert.equal(batch.overview.nextPage, 5);
  assert.deepEqual(batch.images.map(i => i.lastPage), [4]);
  assert.deepEqual(batch.overview.sparsePages, [4]);
  const rest = await previewOverview({ ...options, firstPage: batch.overview.nextPage });
  assert.deepEqual(rest.images.map(i => i.lastPage), [8]);
  assert.deepEqual(rest.overview.sparsePages, [8]);
});

test('a missing final page discards the incomplete sheet and cleans its partial output', render, async () => {
  const options = fixture(6, 12);
  const partial = await previewOverview(options);
  assert.equal(partial.overview.failed, true);
  assert.equal(partial.overview.complete, false);
  assert.match(partial.overview.notice, /7.*12/);
  assert.deepEqual([partial.overview.firstPage, partial.overview.lastPage], [1, 6]);
  assert.deepEqual(partial.images.map(i => [i.firstPage, i.lastPage]), [[1, 6]]);
  assert.equal(options.pageImages.size, 1);
  const failed = await previewOverview({ ...options, firstPage: 7 });
  assert.equal(failed.overview.failed, true);
  assert.equal(failed.overview.lastPage, undefined);
  assert.deepEqual(failed.images, []);
  assert.equal(options.pageImages.size, 1);
  checkCleanup();
});

test('invalid ranges and cancellation stop before rendering and leave no files', async () => {
  for (const [start, end] of [[0, 2], [2, 1], [1, 33], [1.5, 2], [1, Infinity]]) {
    await assert.rejects(renderSheet(pdfPath, start, end), /页码范围/);
  }
  const options = fixture(4);
  await assert.rejects(previewOverview({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(options.pageImages.size, 0);
  checkCleanup();
});
